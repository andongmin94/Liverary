import * as DateTime from "effect/DateTime";
import {
  type ChatAttachment,
  isOrchestrationV2RunLive as isLiveRun,
  latestProviderTurnForAttempt,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  parseGoalCommand,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@liverary/contracts";
import { expandAssistantCitationsForProvider } from "@liverary/shared/assistantCitations";
import { isSlashCommand } from "@liverary/shared/composerTrigger";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  CommandPolicyV2,
  goalCommandStopsActiveRun,
  isActiveRun,
  isNativeMaintenanceCommand,
  providerSwitchWaitsForTurn,
  providerTurnCapabilities,
  resolveMessageDispatch,
  resolveMessageDispatchIntent,
  unattendedSteerAllowed,
} from "./CommandPolicy.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
  narrowToCeiling,
  type RuntimeModeCeiling,
} from "./DispatchModeLimit.ts";
import { isLaunchCompletion, isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import {
  mapDispatchError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
} from "./OrchestratorErrors.ts";
import { type ProjectionStoreV2Error, ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { delegatedCompletionWakeDetail } from "./delegatedCompletion.ts";
import type { MessageCommand } from "./messageDispatchRecords.ts";
import { readMessageSourcePlan } from "./messageThreadUpdates.ts";
import { outputRequestProblem } from "./runOutput.ts";

export type SteeringCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
>;
type SteerInput = Pick<OrchestrationV2ConversationMessage, "text" | "attachments" | "context">;
type DeliveryMode = MessageCommand["dispatchMode"];
type DelegatedCompletion = OrchestrationV2ConversationMessage["delegatedCompletion"];
const QUEUED_TURN_STEER_WINDOW_MS = 5 * 60_000;
type GoalCommand = NonNullable<ReturnType<typeof parseGoalCommand>>;

// A message no provider turn can accept is refused before it is stored, so its sender can shorten it.
export const ensureWithinTurnInputLimit = Effect.fn("Orchestrator.ensureWithinTurnInputLimit")(
  function* (
    command:
      | SteeringCommand
      | Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
    text: string,
  ) {
    const length = expandAssistantCitationsForProvider(text).length;
    if (length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
      return yield* new OrchestratorCommandRejectedError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Message exceeds ${PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString("en-US")} characters after expanding quotes (it has ${length.toLocaleString("en-US")}). Shorten it and try again.`,
      });
    }
  },
);

export const ensureSteeringMessage = Effect.fn("Orchestrator.ensureSteeringMessage")(function* (
  command: SteeringCommand,
  message: SteerInput,
) {
  yield* ensureWithinTurnInputLimit(command, message.text);
  if (isNativeMaintenanceCommand(message)) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause:
        message.text.trim().toLowerCase() === "/compact"
          ? "Context compaction must run as a separate turn. Queue it or wait for the active turn to finish."
          : "Signing out must run as a separate turn. Queue it or wait for the active turn to finish.",
    });
  }
  if (parseGoalCommand(message) !== null) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause:
        "Goal commands must run as a separate turn. Queue it or wait for the active turn to finish.",
    });
  }
});

const validateDeliverySource = Effect.fn("Orchestrator.validateDeliverySource")(function* (
  command: MessageCommand,
  projection: OrchestrationV2ThreadProjection,
  dispatchMode: DeliveryMode,
) {
  if (
    command.notification !== undefined &&
    (command.createdBy !== "agent" ||
      (command.creationSource !== "server" && command.creationSource !== "provider") ||
      (dispatchMode.type !== "queue_after_active" &&
        !(
          command.restartContinuationOfRunId !== undefined &&
          dispatchMode.type === "start_immediately"
        )))
  ) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Notifications must be server- or provider-created queued messages.",
    });
  }
  const requestedCompletion = command.delegatedCompletion;
  if (requestedCompletion === undefined) return undefined;
  if (
    command.createdBy !== "agent" ||
    command.creationSource !== "server" ||
    dispatchMode.type !== "queue_after_active"
  ) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Delegated completion delivery must be a server-created queued message.",
    });
  }
  const parentRun = projection.runs.find(
    (candidate) => candidate.id === requestedCompletion.parentRunId,
  );
  const delivery = parentRun?.delegatedCompletion?.delivery;
  if (
    parentRun?.delegatedCompletion?.disposition !== "open" ||
    delivery === null ||
    delivery === undefined ||
    delivery.generation !== requestedCompletion.generation ||
    delivery.messageId !== command.messageId ||
    (projection.messages.some((candidate) => candidate.id === command.messageId) &&
      command.steerFollowUpOfRunId === undefined &&
      !isUndeliveredMailboxSteer(projection, command.messageId))
  ) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Delegated completion delivery is no longer dispatchable.",
    });
  }
  return {
    parentRunId: requestedCompletion.parentRunId,
    generation: delivery.generation,
    taskIds: delivery.taskIds,
  };
});

function hasFinishedTarget(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
  target: OrchestrationV2Run,
  restarting: boolean,
) {
  if (target.status === "completed" || (restarting && !isActiveRun(target))) return true;
  if (target.status !== "running" && target.status !== "waiting") return false;
  const turn = latestProviderTurnForAttempt(
    projection.providerTurns.filter((candidate) => candidate.nodeId === target.rootNodeId),
    target.activeAttemptId,
  );
  return (
    turn !== undefined &&
    (turn.status === "completed" ||
      (restarting && turn.status !== "pending" && turn.status !== "running"))
  );
}

export const makeMessageDelivery = Effect.fn("Orchestrator.makeMessageDelivery")(function* (
  runtimeModeCeiling: RuntimeModeCeiling | undefined,
  lostWorkOwner: (
    source: OrchestrationV2Run,
    providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  ) => Effect.Effect<OrchestrationV2Run, ProjectionStoreV2Error>,
) {
  const projectionStore = yield* ProjectionStoreV2;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const providerSessions = yield* ProviderSessionManagerV2;
  const commandPolicy = yield* CommandPolicyV2;

  /** Late tool calls and restart continuations must not outlive Stop. */
  const stopReachedRun = (
    command: OrchestrationV2ServerCommand,
    threadId: ThreadId,
    runId: RunId,
  ) => projectionStore.hasRunInterruptRequest(threadId, runId).pipe(mapDispatchError(command));

  /** The driver when this provider runs `/goal` natively, else undefined. */
  const goalDriverFor = Effect.fn("Orchestrator.goalDriverFor")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    providerInstanceId: ProviderInstanceId,
  ) {
    const adapter = yield* providerAdapters.get(providerInstanceId).pipe(mapDispatchError(command));
    const { driver } = adapter;
    if (driver === "antigravity") {
      const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      return capabilities.turns.supportsNativeGoals === true ? driver : undefined;
    }
    return driver === "codex" || driver === "claudeAgent" ? driver : undefined;
  });

  /** Unsupported goal controls can become new objectives in native providers. */
  const ensureGoalCommandSupported = Effect.fn("Orchestrator.ensureGoalCommandSupported")(
    function* (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      message: { readonly text: string; readonly attachments: ReadonlyArray<ChatAttachment> },
      providerInstanceId: ProviderInstanceId,
    ) {
      const goalCommand = parseGoalCommand(message);
      if (goalCommand === null || goalCommand.type === "set") return;
      const driver = yield* goalDriverFor(command, providerInstanceId);
      if (driver === "antigravity") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause:
            "Antigravity accepts /goal followed by an objective. Interrupt the running turn, then ask Antigravity to stop the current goal.",
        });
      }
      if (goalCommand.type !== "pause" && goalCommand.type !== "resume") return;
      if (driver !== "claudeAgent") return;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Claude goals cannot be paused or resumed. Send /goal clear to remove the goal.",
      });
    },
  );

  const nativeGoalFor = Effect.fn("Orchestrator.nativeGoalFor")(function* (
    command: SteeringCommand,
    message: SteerInput,
    instanceId: ProviderInstanceId,
  ) {
    const parsed = parseGoalCommand(message);
    if (parsed === null || (yield* goalDriverFor(command, instanceId)) === undefined) return null;
    return parsed;
  });

  const shouldStopForGoal = Effect.fn("Orchestrator.shouldStopForGoal")(function* (
    command: SteeringCommand,
    projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "messages">,
    target: OrchestrationV2Run,
    goalCommand: GoalCommand,
  ) {
    if (!isLiveRun(target)) return false;
    const goal = projection.providerThreads.find(
      (candidate) => candidate.id === target.providerThreadId,
    )?.goal;
    if (!goalCommandStopsActiveRun(goalCommand, goal?.status ?? null)) return false;
    const message = projection.messages.find((candidate) => candidate.id === target.userMessageId);
    if (message !== undefined && isNativeMaintenanceCommand(message)) return false;
    return !(yield* stopReachedRun(command, command.threadId, target.id));
  });

  // A parked steer is delivered later by the server, without the caller's limit, into a turn
  // whose modes are not recorded yet. Only a caller allowed any turn may park or rewrite one.
  const limitForbidsParkedSteer = Effect.gen(function* () {
    const limit = narrowToCeiling(yield* DispatchModeLimit, runtimeModeCeiling);
    return (
      limit !== undefined &&
      exceededDispatchModeLimit(limit, {
        runtimeMode: "full-access",
        interactionMode: "default",
      }) !== undefined
    );
  });

  const planParkedSteer = Effect.fn("Orchestrator.planParkedSteer")(function* (
    command: SteeringCommand,
    projection: Pick<OrchestrationV2ThreadProjection, "providerTurns">,
    target: OrchestrationV2Run | undefined,
    message: SteerInput,
  ) {
    if (!target) return undefined;
    const waitingForTurn =
      target.status === "preparing" ||
      target.status === "starting" ||
      (target.status === "running" &&
        !projection.providerTurns.some(
          (turn) => turn.runAttemptId === target.activeAttemptId && turn.status === "running",
        ));
    if (!waitingForTurn || (yield* stopReachedRun(command, command.threadId, target.id)))
      return undefined;
    if (yield* limitForbidsParkedSteer) {
      if (command.type === "message.dispatch") return { steerWhenReadyRunId: undefined };
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The current turn is not running yet. Try again once it is.",
      });
    }
    yield* ensureSteeringMessage(command, message);
    const adapter = yield* providerAdapters
      .get(target.providerInstanceId)
      .pipe(mapDispatchError(command));
    const capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
    yield* commandPolicy
      .decideSteeringExecution({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: target.providerInstanceId,
        capabilities,
      })
      .pipe(mapDispatchError(command));
    return { steerWhenReadyRunId: target.id };
  });

  const resolveTargetMode = Effect.fn("Orchestrator.resolveTargetMode")(function* (
    command: MessageCommand,
    projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
    mode: DeliveryMode,
  ) {
    if (mode.type !== "steer_active" && mode.type !== "restart_active") return mode;
    const target = projection.runs.find((run) => run.id === mode.targetRunId);
    // A completed target must not swallow the submission while the client still shows it running.
    if (target && hasFinishedTarget(projection, target, mode.type === "restart_active")) {
      return { type: "start_immediately" } as const;
    }
    if (command.deliveryIntent !== "auto") {
      // An explicit steer still fails if Stop has reached the turn. A restart retains its start.
      if (
        mode.type === "restart_active" &&
        (yield* stopReachedRun(command, command.threadId, mode.targetRunId))
      ) {
        return { type: "start_immediately" } as const;
      }
      return mode;
    }
    if (yield* stopReachedRun(command, command.threadId, mode.targetRunId)) {
      return { type: "queue_after_active" } as const;
    }
    // An agent's automatic send must not overtake its own earlier message still queued
    // (e.g. behind /compact), or the agent receives them out of send order. A message it
    // explicitly queued as a later turn is no such barrier until it has waited too long:
    // then no agent's auto send steers, so steady steers cannot keep the active run alive.
    if (command.createdBy === "agent") {
      const pendingRuns = projection.runs.filter(
        (run) => run.status === "queued" && run.queueHeld !== true,
      );
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const queuedRuns = pendingRuns.filter((run) => run.explicitQueue !== true);
      if (
        pendingRuns.some(
          (run) =>
            run.steerWhenReadyRunId === undefined &&
            now - DateTime.toEpochMillis(run.requestedAt) >= QUEUED_TURN_STEER_WINDOW_MS,
        )
      ) {
        return { type: "queue_after_active" } as const;
      } else if (queuedRuns.length > 0) {
        const queuedMessages = yield* projectionStore
          .getMessagesById(
            command.threadId,
            queuedRuns.map((run) => run.userMessageId),
          )
          .pipe(mapDispatchError(command));
        if (
          [...queuedMessages.values()].some((message) => {
            if (message.createdBy !== "agent") return false;
            if (command.linkedSender !== undefined) {
              return (
                message.linkedSender?.environmentId === command.linkedSender.environmentId &&
                message.linkedSender.threadId === command.linkedSender.threadId
              );
            }
            return (
              message.linkedSender === undefined &&
              message.senderThreadId === command.senderThreadId
            );
          })
        ) {
          return { type: "queue_after_active" } as const;
        }
      }
    }
    return mode;
  });

  const backgroundSteerTarget = Effect.fn("Orchestrator.backgroundSteerTarget")(function* (
    command: MessageCommand,
    projection: Pick<
      OrchestrationV2ThreadProjection,
      | "runs"
      | "messages"
      | "providerThreads"
      | "providerTurns"
      | "subagents"
      | "providerSessions"
      | "runtimeRequests"
    >,
    delegatedCompletion: DelegatedCompletion,
  ) {
    // A declined steer must get its own turn. Retrying it as a steer loses the follow-up.
    if (command.steerFollowUpOfRunId !== undefined || isSlashCommand(command)) return undefined;
    // Deliver background results to a running goal under the thread lock so it
    // can act on them before it ends. Never interrupt or restart a turn for one.
    const launchNotice = isLaunchCompletion(command);
    const noticeKind = command.notification?.source.kind;
    const goalNotice =
      command.creationSource === "server" &&
      (noticeKind === "command" ||
        (command.notification?.source.kind === "monitor" &&
          command.notification.source.pullRequest !== undefined));
    const shouldWake =
      delegatedCompletion === undefined
        ? noticeKind === "delegated_task" || launchNotice || goalNotice
        : delegatedCompletion.taskIds.every(
            (id) =>
              projection.subagents.find((task) => task.id === id)?.completionWake === "always",
          );
    if (!shouldWake) return undefined;
    const active = projection.runs.find((run) => run.status === "running");
    if (
      !active ||
      (launchNotice &&
        !unattendedSteerAllowed(
          projection,
          active.id,
          active.modelSelection,
          command.attachments.length > 0,
        ))
    )
      return undefined;
    const thread = projection.providerThreads.find((row) => row.id === active.providerThreadId);
    if (!thread?.providerSessionId || (goalNotice && thread.goal?.status !== "active"))
      return undefined;
    if (
      !projection.providerTurns.some(
        (turn) => turn.runAttemptId === active.activeAttemptId && turn.status === "running",
      )
    )
      return undefined;
    const message = projection.messages.find((candidate) => candidate.id === active.userMessageId);
    if (message && isNativeMaintenanceCommand(message)) return undefined;
    const session = yield* providerSessions
      .get(thread.providerSessionId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return undefined;
    const turns = session.value.providerSession.capabilities.turns;
    if (launchNotice && !session.value.reportsSteerAcceptance) return undefined;
    if (!turns.supportsActiveSteering || turns.activeSteeringInterruptsTools === true)
      return undefined;
    return (yield* stopReachedRun(command, command.threadId, active.id)) ? undefined : active.id;
  });

  const resolveProviderDelivery = Effect.fn("Orchestrator.resolveProviderDelivery")(function* (
    command: MessageCommand,
    projection: OrchestrationV2ThreadProjection,
    mode: DeliveryMode,
  ) {
    if (mode.type !== "steer_active" && mode.type !== "restart_active") return undefined;
    const target = projection.runs.find((run) => run.id === mode.targetRunId);
    if (target === undefined) return undefined;
    if (mode.type === "steer_active") {
      if (
        !command.modelSelection ||
        !isActiveRun(target) ||
        target.providerInstanceId === command.modelSelection.instanceId ||
        (yield* stopReachedRun(command, command.threadId, target.id))
      )
        return undefined;
      // Before the provider session starts, the adapter's capabilities stand in for its own.
      const turns =
        providerTurnCapabilities(projection, target) ??
        (yield* providerAdapters.get(target.providerInstanceId).pipe(
          Effect.flatMap((adapter) => adapter.getCapabilities()),
          mapDispatchError(command),
        )).turns;
      // A provider switch needs its own turn if this provider cannot restart one.
      return providerSwitchWaitsForTurn(turns) ? { stop: undefined } : undefined;
    }
    if (target.status !== "running" || isNativeMaintenanceCommand(command)) return undefined;
    // Without native restart support, interrupt first and put its replacement ahead of a held queue.
    const turns = providerTurnCapabilities(projection, target);
    if (
      !turns?.supportsInterrupt ||
      !turns.supportsQueuedMessages ||
      turns.supportsSteeringByInterruptRestart
    )
      return undefined;
    const message = projection.messages.find((candidate) => candidate.id === target.userMessageId);
    if (
      (message && isNativeMaintenanceCommand(message)) ||
      (yield* stopReachedRun(command, command.threadId, target.id))
    )
      return undefined;
    return {
      stop: {
        runId: target.id,
        reason: "Stopped to send a new message",
        skipsHeldQueue: true as const,
      },
    };
  });

  const resolveMessageDelivery = Effect.fn("Orchestrator.resolveMessageDelivery")(function* (
    command: MessageCommand,
    projection: OrchestrationV2ThreadProjection,
    modelSelection: ModelSelection,
  ) {
    const goalCommand = yield* nativeGoalFor(command, command, modelSelection.instanceId);
    const requestedMode =
      goalCommand === null
        ? resolveMessageDispatch(projection, command)
        : resolveMessageDispatchIntent(projection, command.dispatchMode, command.deliveryIntent);
    let dispatchMode = yield* resolveTargetMode(command, projection, requestedMode);
    // A scheduled steer-or-start send never stops, restarts or skips the turn it would join.
    // Decided under the thread lock, so a request or model switch since the scheduler's read counts.
    const unattended = command.scheduledTaskId !== undefined && command.deliveryIntent === "auto";
    if (
      unattended &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") &&
      !unattendedSteerAllowed(
        projection,
        dispatchMode.targetRunId,
        modelSelection,
        command.attachments.length > 0,
      )
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    // A result is asked of one whole turn, so a send that declares one never joins a running turn.
    // A run that continues one cut short still owes that run's result.
    const taskSourceRunId =
      command.restartContinuationOfRunId ??
      (command.delegatedCompletion === undefined ? command.steerFollowUpOfRunId : undefined);
    const taskSourceRun = projection.runs.find((run) =>
      taskSourceRunId === undefined
        ? command.senderThreadId === command.threadId && isActiveRun(run)
        : run.id === taskSourceRunId,
    );
    const taskOwnerRun =
      command.restartContinuationOfRunId === undefined || taskSourceRun === undefined
        ? taskSourceRun
        : yield* lostWorkOwner(taskSourceRun, projection.providerTurns).pipe(
            mapDispatchError(command),
          );
    const continuedTaskId = taskOwnerRun?.delegatedTaskId;
    const continuedRunId =
      command.usageLimitContinuationOfRunId ?? command.manualContinuationOfRunId;
    const continuedRun =
      command.restartContinuationOfRunId !== undefined
        ? taskOwnerRun
        : continuedRunId === undefined
          ? undefined
          : projection.runs.find((run) => run.id === continuedRunId);
    const outputSchema = command.outputSchema ?? continuedRun?.outputSchema;
    const schemaProblem =
      command.outputSchema === undefined
        ? null
        : outputRequestProblem(command.outputSchema, command);
    if (schemaProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: schemaProblem,
      });
    }
    const needsOwnTurn = command.freshContext === true || outputSchema !== undefined;
    if (
      needsOwnTurn &&
      (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active")
    ) {
      dispatchMode = { type: "queue_after_active" };
    }
    let queuedRunStop:
      | { readonly runId: RunId; readonly reason: string; readonly skipsHeldQueue?: true }
      | undefined;
    if (goalCommand !== null) {
      // A goal command never joins a running turn. One that starts or ends goal
      // work stops the run and goes first in the queue; the rest wait. A send
      // that asked to be queued (no delivery intent) only queues, and a run
      // that is only finishing or running background work is never stopped.
      const resolvedMode = dispatchMode;
      const target =
        resolvedMode.type === "steer_active" || resolvedMode.type === "restart_active"
          ? projection.runs.find((run) => run.id === resolvedMode.targetRunId)
          : resolvedMode.type === "queue_after_active" && command.deliveryIntent !== undefined
            ? projection.runs.findLast(isLiveRun)
            : undefined;
      if (target !== undefined) {
        if (!unattended && (yield* shouldStopForGoal(command, projection, target, goalCommand))) {
          queuedRunStop = { runId: target.id, reason: "Stopped to apply /goal" };
        }
        dispatchMode = { type: "queue_after_active" };
      }
    }
    const delegatedCompletion = yield* validateDeliverySource(command, projection, dispatchMode);
    const queue = yield* resolveProviderDelivery(command, projection, dispatchMode);
    if (queue) {
      queuedRunStop = queue.stop;
      dispatchMode = { type: "queue_after_active" };
    }
    if (
      !needsOwnTurn &&
      (delegatedCompletion !== undefined || command.notification !== undefined)
    ) {
      const targetRunId = yield* backgroundSteerTarget(command, projection, delegatedCompletion);
      if (targetRunId !== undefined) dispatchMode = { type: "steer_active", targetRunId };
    }
    const notification =
      command.manualContinuationOfRunId === undefined
        ? command.notification
        : {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "Resumed thread",
          };
    const dispatchText =
      command.manualContinuationOfRunId !== undefined
        ? ""
        : delegatedCompletion === undefined
          ? command.text
          : delegatedCompletionWakeDetail(delegatedCompletion.taskIds, projection.subagents);
    const sourcePlan =
      command.sourcePlanRef === undefined
        ? null
        : yield* readMessageSourcePlan(projectionStore, command, projection.thread);
    let steerWhenReadyRunId: RunId | undefined;
    if (dispatchMode.type === "steer_active") {
      const targetRunId = dispatchMode.targetRunId;
      const target = projection.runs.find((run) => run.id === targetRunId);
      const parked = yield* planParkedSteer(command, projection, target, command);
      if (parked) {
        steerWhenReadyRunId = parked.steerWhenReadyRunId;
        dispatchMode = { type: "queue_after_active" };
      }
    }
    return {
      dispatchMode,
      queuedRunStop,
      steerWhenReadyRunId,
      delegatedCompletion,
      notification,
      dispatchText,
      continuedTaskId,
      outputSchema,
      sourcePlan,
    };
  });

  return {
    ensureGoalCommandSupported,
    limitForbidsParkedSteer,
    nativeGoalFor,
    planParkedSteer,
    resolveMessageDelivery,
    shouldStopForGoal,
    stopReachedRun,
    lostWorkOwner,
  };
});

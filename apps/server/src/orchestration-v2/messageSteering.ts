import type { ProjectionRecordFilter } from "./ProjectionStore.ts";
import { isLaunchCompletion } from "./NotificationMailbox.ts";
import { parseGoalCommand } from "@liverary/contracts";
import { unattendedSteerAllowed } from "./CommandPolicy.ts";
import {
  isCompactionCommandMessage,
  isOrchestrationV2RunLive as isLiveRun,
  OrchestrationV2Command,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ModelSwitch,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  liveQuestionRequestIds,
  ProviderInstanceId,
} from "@liverary/contracts";
import { modelSelectionsEqual } from "@liverary/shared/model";
import { type makeMessageDelivery } from "./messageDelivery.ts";
import { makeSteeringPlan, type SteeringInput } from "./steeringPlan.ts";
import {
  handoffTurnItem,
  userMessageContent,
  userTurnItemFields,
} from "./messageDispatchRecords.ts";
import { modelSwitchSince } from "./modelSwitch.ts";
import { isSlashCommand } from "@liverary/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { notificationTurnItem } from "@liverary/provider-core/server/notification";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { type makeCommandRecords } from "./commandRecords.ts";
import { type makeDelegatedCompletionDelivery } from "./DelegatedCompletionDelivery.ts";
import { turnStartedModes, type makeRequestCleanup } from "./runtimeRequestCommands.ts";
import { type makeRunStopCommands } from "./runStopCommands.ts";
import { type makeDispatchModeGuards } from "./dispatchModeGuards.ts";
import { findQueuedRun, queuedRunGroups, queuedRunModelSelection } from "./QueuedRunOrder.ts";
import {
  OrchestratorDispatchError,
  OrchestratorSteerBlockedByQuestionError,
} from "./OrchestratorErrors.ts";
import { type makeMessageProjection } from "./messageProjection.ts";
import { type makeMessageContext } from "./messageContext.ts";

export const makeMessageSteering = Effect.fn("Orchestrator.makeMessageSteering")(function* (
  {
    loadProjectionForCommand,
    nextTurnItemOrdinal,
    emit,
    emitQueuedRunCancellation,
  }: Pick<
    Effect.Success<typeof makeCommandRecords>,
    "loadProjectionForCommand" | "nextTurnItemOrdinal" | "emit" | "emitQueuedRunCancellation"
  >,
  {
    ensureGoalCommandSupported,
    nativeGoalFor,
    planParkedSteer,
    shouldStopForGoal,
    stopReachedRun,
  }: Pick<
    Effect.Success<ReturnType<typeof makeMessageDelivery>>,
    | "ensureGoalCommandSupported"
    | "nativeGoalFor"
    | "planParkedSteer"
    | "shouldStopForGoal"
    | "stopReachedRun"
  >,
  {
    readHandoffItems,
    readProviderThreadsRetiredByCompaction,
    providerSessionIdFor,
  }: Pick<
    Effect.Success<typeof makeMessageContext>,
    "readHandoffItems" | "readProviderThreadsRetiredByCompaction" | "providerSessionIdFor"
  >,
  {
    notificationTasks,
    refuseAboveDispatchModeLimit,
    acceptDelegatedCompletionDelivery,
    dismissPendingSecretRequests,
    stopRunForQueuedCommand,
  }: {
    readonly notificationTasks: Effect.Success<
      ReturnType<typeof makeMessageProjection>
    >["notificationTasks"];
    readonly refuseAboveDispatchModeLimit: ReturnType<
      typeof makeDispatchModeGuards
    >["refuseAboveDispatchModeLimit"];
    readonly acceptDelegatedCompletionDelivery: Effect.Success<
      ReturnType<typeof makeDelegatedCompletionDelivery>
    >["acceptDelegatedCompletionDelivery"];
    readonly dismissPendingSecretRequests: Effect.Success<
      ReturnType<typeof makeRequestCleanup>
    >["dismissPendingSecretRequests"];
    readonly stopRunForQueuedCommand: Effect.Success<
      ReturnType<typeof makeRunStopCommands>
    >["stopRunForQueuedCommand"];
  },
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const planSteering = yield* makeSteeringPlan({
    readHandoffItems,
    readProviderThreadsRetiredByCompaction,
    providerSessionIdFor,
    stopReachedRun,
  });

  const dispatchSteerIntoRun = Effect.fn("Orchestrator.dispatchSteerIntoRun")(function* (
    input: SteeringInput & {
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
    },
  ) {
    const {
      targetRun,
      rootNodeId,
      providerThread,
      providerSessionId,
      providerTurn,
      session,
      now,
      restart,
    } = yield* planSteering(input);
    const emitEvent = emit(input.events, input.command);
    const appendSteeringMessage = Effect.fn("Orchestrator.appendSteeringMessage")(
      function* (messageInput: {
        readonly runId: OrchestrationV2Run["id"];
        readonly nodeId: OrchestrationV2ExecutionNode["id"];
        readonly providerTurnId: typeof providerTurn.id | null;
        readonly providerThreadId: OrchestrationV2ProviderThread["id"];
        readonly providerInstanceId: ProviderInstanceId;
        readonly modelSwitch?: OrchestrationV2ModelSwitch | undefined;
        readonly ordinal?: number;
      }) {
        const message: OrchestrationV2ConversationMessage = {
          ...input.message,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          createdAt: now,
          updatedAt: now,
        };
        const awaitingReceipt =
          messageInput.providerTurnId !== null &&
          session.reportsSteerAcceptance &&
          message.delegatedCompletion === undefined &&
          (message.notification === undefined || isLaunchCompletion(message));
        const turnItem: OrchestrationV2TurnItem = {
          ...userTurnItemFields(
            message,
            idAllocator.derive.userTurnItem({ messageId: message.id }),
            messageInput.runId,
            messageInput.nodeId,
            messageInput.ordinal ?? (yield* nextTurnItemOrdinal(input.projection)),
          ),
          providerThreadId: messageInput.providerThreadId,
          providerTurnId: messageInput.providerTurnId,
          status: awaitingReceipt ? "pending" : "completed",
          startedAt: now,
          completedAt: awaitingReceipt ? null : now,
          updatedAt: now,
          inputIntent:
            input.command.type === "queued-message.promote-to-steer"
              ? "promoted_queued_to_steer"
              : "steer",
          ...(messageInput.modelSwitch === undefined
            ? {}
            : { modelSwitch: messageInput.modelSwitch }),
        };
        const context = {
          threadId: message.threadId,
          runId: messageInput.runId,
          nodeId: messageInput.nodeId,
          providerInstanceId: messageInput.providerInstanceId,
          occurredAt: now,
        };
        yield* emitEvent({ ...context, type: "message.updated", payload: message });
        yield* emitEvent({
          ...context,
          type: "turn-item.updated",
          payload: notificationTurnItem(
            turnItem,
            message,
            yield* notificationTasks(input.command.threadId, message, input.projection.subagents),
          ),
        });
      },
    );
    if (restart === null) {
      yield* refuseAboveDispatchModeLimit(
        input.command,
        input.command.threadId,
        turnStartedModes(input.projection.attempts, targetRun),
      );
      // An agent's steer never reaches a live question the turn waits on; queued promotions still steer.
      if (input.command.type === "message.dispatch" && input.command.creationSource === "mcp") {
        const requestIds = liveQuestionRequestIds({
          runtimeRequests: input.projection.runtimeRequests,
          providerTurns: [providerTurn],
        });
        if (requestIds.length > 0) {
          return yield* new OrchestratorSteerBlockedByQuestionError({
            commandId: input.command.commandId,
            threadId: input.command.threadId,
            requestIds,
          });
        }
      }
      const instanceChanged =
        input.projection.thread.providerInstanceId !== input.modelSelection.instanceId;
      // Only a user's steer carries the picker's selection; the adapter applies it to the live turn.
      const steerCarriesSelection =
        input.message.delegatedCompletion === undefined && input.message.notification === undefined;
      if (
        steerCarriesSelection &&
        (instanceChanged ||
          !modelSelectionsEqual(input.projection.thread.modelSelection, input.modelSelection))
      ) {
        yield* emitEvent({
          type: instanceChanged ? "thread.provider-switched" : "thread.model-selection-updated",
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...input.projection.thread,
            providerInstanceId: input.modelSelection.instanceId,
            modelSelection: input.modelSelection,
            updatedAt: now,
          },
        });
      }
      // User steers unblock a waiting `request_secret` call; background wakes and scheduled runs leave the card open.
      if (
        steerCarriesSelection &&
        input.message.createdBy === "user" &&
        input.message.scheduledTaskId === undefined
      ) {
        yield* dismissPendingSecretRequests({
          command: input.command,
          events: input.events,
          run: targetRun,
          now,
        });
      }
      yield* appendSteeringMessage({
        runId: targetRun.id,
        nodeId: rootNodeId,
        providerTurnId: providerTurn.id,
        providerThreadId: providerThread.id,
        providerInstanceId: targetRun.providerInstanceId,
      });
      yield* Ref.update(input.effects, (existing) => [
        ...existing,
        {
          id: `effect:${input.command.commandId}:provider-turn.steer:${providerTurn.id}`,
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          request: {
            type: "provider-turn.steer",
            providerSessionId,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: input.message.id,
            ...(steerCarriesSelection ? { modelSelection: input.modelSelection } : {}),
            steerFollowUpAfterRunOrdinal: Math.max(
              0,
              ...input.projection.runs.map((run) => run.ordinal),
            ),
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
      return;
    }

    const {
      interruptedAttemptId,
      nextRootNodeId,
      restartProviderThread,
      restartHandoff,
      restartSessionTransition,
    } = restart;
    for (const event of restart.events) yield* emitEvent(event);
    // The restart replaces the run's input, so the wake it was running can no longer be
    // settled at its terminal. Its provider turn was running, so the wake already landed.
    yield* acceptDelegatedCompletionDelivery({
      command: input.command,
      events: input.events,
      projection: input.projection,
      messageId: targetRun.userMessageId,
      now,
    });
    const steeringOrdinal = yield* nextTurnItemOrdinal(input.projection);
    if (restartHandoff !== null) {
      const covered = restartHandoff.coveredRunOrdinals;
      const coveredRuns = input.projection.runs.filter(
        (run) => run.ordinal >= covered.from && run.ordinal <= covered.to,
      );
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        nodeId: nextRootNodeId,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: handoffTurnItem(idAllocator.derive, restartHandoff, {
          nodeId: nextRootNodeId,
          ordinal: steeringOrdinal,
          title: "Provider handoff",
          coveredRuns,
          modelSelection: input.modelSelection,
        }),
      });
    }
    yield* dismissPendingSecretRequests({
      command: input.command,
      events: input.events,
      run: targetRun,
      now,
    });
    yield* appendSteeringMessage({
      runId: targetRun.id,
      nodeId: nextRootNodeId,
      providerTurnId: null,
      providerThreadId: restartProviderThread.id,
      providerInstanceId: input.modelSelection.instanceId,
      // Measured on the pre-restart projection, so the rewritten run is not its own baseline.
      ...(restartHandoff === null ? modelSwitchSince(input.projection, input.modelSelection) : {}),
      ordinal: restartHandoff === null ? steeringOrdinal : steeringOrdinal + 1,
    });
    yield* Ref.update(input.effects, (existing) => [
      ...existing,
      {
        id: `effect:${input.command.commandId}:provider-turn.restart:${providerTurn.id}`,
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        request: {
          type: "provider-turn.restart",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          interruptedAttemptId,
          runId: targetRun.id,
          ...(restartSessionTransition === null
            ? {}
            : { sessionTransition: restartSessionTransition }),
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
  });

  const dispatchQueuedMessagePromoteToSteer = Effect.fn(
    "Orchestrator.dispatchQueuedMessagePromoteToSteer",
  )(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-message.promote-to-steer" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const loadRecords = (recentCommandRuns?: ProjectionRecordFilter["recentCommandRuns"]) =>
      loadProjectionForCommand(
        command,
        [
          "runs",
          "nodes",
          "attempts",
          "messages",
          "providerThreads",
          "providerTurns",
          "providerSessions",
          "turnItems",
          "runtimeRequests",
          "subagents",
        ],
        {
          // User messages measure a restart's model switch. Steering reads root and live nodes only.
          turnItemTypes: ["user_message"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          runtimeRequestStatuses: ["pending"],
          omitSettledSubagents: true,
          ...(recentCommandRuns === undefined ? {} : { recentCommandRuns }),
        },
      );
    const projection = yield* loadRecords({
      keepRunIds: [command.queuedRunId, command.targetRunId],
      omitOlderCompletedRuns: "dispatch",
    });
    if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is not active.`,
      });
    }
    const selected = findQueuedRun(projection, command.queuedRunId);
    if (selected === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.queuedRunId} is not queued.`,
      });
    }
    const { queuedRun, queuedMessage } = selected;
    const queuedRootNode =
      queuedRun.rootNodeId === null
        ? undefined
        : projection.nodes.find((candidate) => candidate.id === queuedRun.rootNodeId);
    const queuedAttempt =
      queuedRun.activeAttemptId === null
        ? undefined
        : projection.attempts.find((candidate) => candidate.id === queuedRun.activeAttemptId);
    if (
      queuedRootNode === undefined ||
      queuedAttempt === undefined ||
      queuedMessage === undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} is missing message or execution state.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be promoted to Steer.",
      });
    }

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    // A scheduled delivery steers on the thread's current pick, so /goal must suit that provider.
    const modelSelection = queuedRunModelSelection(projection, queuedRun);
    const goalCommand = yield* nativeGoalFor(command, queuedMessage, modelSelection.instanceId);
    const target = projection.runs.find((run) => run.id === command.targetRunId);
    const targetMessage = projection.messages.find(
      (message) => message.id === target?.userMessageId,
    );
    const unattendedRefusal = new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "The current turn can't take this message as is, so it stays queued.",
    });
    // Unlike Send now, a scheduled task's promotion never skips, stops, reorders or restarts.
    if (
      command.unattended === true &&
      (parseGoalCommand(queuedMessage) !== null ||
        isSlashCommand(queuedMessage) ||
        !unattendedSteerAllowed(
          projection,
          command.targetRunId,
          modelSelection,
          queuedMessage.attachments.length > 0,
        ))
    ) {
      return yield* unattendedRefusal;
    }
    // A compacting turn cannot take steering input, so steering skips the compaction instead.
    if (
      target !== undefined &&
      targetMessage !== undefined &&
      isCompactionCommandMessage(targetMessage)
    ) {
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      const stops =
        isLiveRun(target) && !(yield* stopReachedRun(command, command.threadId, target.id));
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Skipped compaction to send a queued message",
        now,
      });
    }
    // Skipping compaction starts the message as its own turn; steering would join the current one.
    if (queuedRun.freshContext === true) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that starts a fresh session can't steer the current turn.",
      });
    }
    // Steering joins a turn that was not asked for this message's result, so it would be lost.
    if (queuedRun.outputSchema !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A message that asks for a result can't steer the current turn.",
      });
    }
    // A steered command replaces the turn's task, so promoting one only moves it first.
    const isCommand = goalCommand !== null || isSlashCommand(queuedMessage);
    // The agent would decline this steer and queue it again, so it runs next like a command.
    const needsOwnTurn =
      !isCommand && target !== undefined && isLiveRun(target)
        ? yield* providerAdapters.get(target.providerInstanceId).pipe(
            Effect.flatMap(
              (adapter) =>
                (target.providerThreadId === null
                  ? undefined
                  : adapter.needsOwnTurn?.({
                      text: queuedMessage.text,
                      providerThreadId: target.providerThreadId,
                    })) ?? Effect.succeed(false),
            ),
            Effect.orElseSucceed(() => false),
          )
        : false;
    if (isCommand || needsOwnTurn) {
      if (command.unattended === true) return yield* unattendedRefusal;
      if (goalCommand !== null) {
        yield* ensureGoalCommandSupported(command, queuedMessage, modelSelection.instanceId);
      }
      const stops =
        goalCommand !== null &&
        target !== undefined &&
        (yield* shouldStopForGoal(command, projection, target, goalCommand));
      const alreadyFirst = queuedRunGroups(projection).messages[0]?.id === queuedRun.id;
      if (!stops && alreadyFirst) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: isCommand
            ? "Commands can't be sent into a running turn; it will run next."
            : "Skills can't join a running turn; this message will run when the turn ends.",
        });
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, queuePosition: 1 },
      });
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection,
        queuedRunId: queuedRun.id,
        targetRunId: stops ? target.id : undefined,
        reason: "Stopped to apply /goal",
        now,
      });
    }
    const parked = yield* planParkedSteer(command, projection, target, queuedMessage);
    if (parked?.steerWhenReadyRunId !== undefined) {
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: queuedRun.id,
        nodeId: queuedRootNode.id,
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, steerWhenReadyRunId: parked.steerWhenReadyRunId },
      });
      return;
    }
    yield* emitQueuedRunCancellation({ command, events, projection, run: queuedRun, now });

    yield* dispatchSteerIntoRun({
      command,
      events,
      effects,
      // A model change can require the entire conversation for a provider handoff.
      projection:
        target !== undefined && !modelSelectionsEqual(target.modelSelection, modelSelection)
          ? yield* loadRecords()
          : projection,
      modelSelection,
      targetRunId: command.targetRunId,
      message: userMessageContent(queuedMessage),
      forceRestart: false,
    });
  });

  return { dispatchSteerIntoRun, dispatchQueuedMessagePromoteToSteer };
});

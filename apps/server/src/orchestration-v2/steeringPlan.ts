import type {
  ModelSelection,
  OrchestrationV2ContextTransfer,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@liverary/contracts";
import { IdAllocatorV2 } from "@liverary/provider-core/server/IdAllocator";
import { isSlashCommand } from "@liverary/shared/composerTrigger";
import { modelSelectionsEqual } from "@liverary/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { CommandPolicyV2, isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import { ContextHandoffServiceV2 } from "./ContextHandoffService.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import {
  mapDispatchError,
  mapProviderAdapterError,
  OrchestratorDispatchError,
} from "./OrchestratorErrors.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import {
  ensureSteeringMessage,
  type makeMessageDelivery,
  type SteeringCommand,
} from "./messageDelivery.ts";
import {
  pendingProviderThread,
  pendingRunAttempt,
  type userMessageContent,
} from "./messageDispatchRecords.ts";
import {
  contextSourcePointForRun,
  type makeProviderHandoff,
  providerThreadForRun,
  rootProviderThreadsForProvider,
} from "./providerHandoff.ts";

export interface SteeringInput {
  readonly command: SteeringCommand;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    | "runs"
    | "messages"
    | "providerSessions"
    | "providerThreads"
    | "providerTurns"
    | "runtimeRequests"
    | "subagents"
    | "attempts"
    | "nodes"
    | "thread"
    | "turnItems"
  >;
  readonly modelSelection: ModelSelection;
  readonly targetRunId: OrchestrationV2Run["id"];
  readonly message: ReturnType<typeof userMessageContent>;
  readonly forceRestart: boolean;
}

type SteeringDependencies = Pick<
  ReturnType<typeof makeProviderHandoff>,
  "readHandoffItems" | "readProviderThreadsRetiredByCompaction" | "providerSessionIdFor"
> &
  Pick<Effect.Success<ReturnType<typeof makeMessageDelivery>>, "stopReachedRun">;

export const makeSteeringPlan = Effect.fn("Orchestrator.makeSteeringPlan")(function* ({
  stopReachedRun,
  readHandoffItems,
  readProviderThreadsRetiredByCompaction,
  providerSessionIdFor,
}: SteeringDependencies) {
  const providerSessions = yield* ProviderSessionManagerV2;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const commandPolicy = yield* CommandPolicyV2;
  const providerSwitchService = yield* ProviderSwitchServiceV2;
  const idAllocator = yield* IdAllocatorV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const runtimePolicy = yield* RuntimePolicyV2;
  const checkpointService = yield* CheckpointServiceV2;

  const readTarget = Effect.fn("Orchestrator.readSteeringTarget")(function* (input: SteeringInput) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause,
      });
    const targetRun = input.projection.runs.find((candidate) => candidate.id === input.targetRunId);
    if (targetRun === undefined) {
      return yield* reject(`Target run ${input.targetRunId} was not found.`);
    }
    yield* ensureSteeringMessage(input.command, input.message);
    // An explicit restart already gives up the turn, so only steering holds commands back.
    if (!input.forceRestart && isSlashCommand(input.message)) {
      return yield* reject(
        "Commands must run as a separate turn. Queue it or wait for the active turn to finish.",
      );
    }
    const targetMessage = input.projection.messages.find(
      (message) => message.id === targetRun.userMessageId,
    );
    if (targetMessage !== undefined && isNativeMaintenanceCommand(targetMessage)) {
      return yield* reject(
        targetMessage.text.trim().toLowerCase() === "/compact"
          ? "Wait for context compaction to finish before steering the thread."
          : "Wait for sign-out to finish before steering the thread.",
      );
    }
    const rootNodeId = targetRun.rootNodeId;
    if (rootNodeId === null) {
      return yield* reject(`Target run ${targetRun.id} has no root node.`);
    }
    if (targetRun.status !== "running") {
      return yield* reject(
        `Target run ${targetRun.id} is ${targetRun.status} and cannot be steered.`,
      );
    }
    // The run reads as running until its provider stops, but a steer accepted
    // after Stop never reaches the agent.
    if (yield* stopReachedRun(input.command, input.command.threadId, targetRun.id)) {
      return yield* reject(`Target run ${targetRun.id} is stopping and cannot be steered.`);
    }
    const providerThread = providerThreadForRun(input.projection, targetRun);
    if (providerThread === undefined || providerThread.providerSessionId === null) {
      return yield* reject(
        `Provider thread ${targetRun.providerThreadId} has no active provider session for steering.`,
      );
    }
    const providerSessionId = providerThread.providerSessionId;
    const providerTurn = input.projection.providerTurns.find(
      (candidate) =>
        candidate.runAttemptId === targetRun.activeAttemptId && candidate.status === "running",
    );
    if (providerTurn === undefined) {
      return yield* reject(`No running provider turn found for active run ${targetRun.id}.`);
    }
    const sessionOption = yield* providerSessions
      .get(providerSessionId)
      .pipe(mapDispatchError(input.command));
    if (Option.isNone(sessionOption)) {
      return yield* reject(`Provider session ${providerThread.providerSessionId} is not active.`);
    }

    const session = sessionOption.value;
    const now = yield* DateTime.now;
    return { targetRun, rootNodeId, providerThread, providerSessionId, providerTurn, session, now };
  });

  type Target = Effect.Success<ReturnType<typeof readTarget>>;

  const selectExecution = Effect.fn("Orchestrator.selectSteeringExecution")(function* (
    input: SteeringInput,
    { targetRun, session }: Target,
  ) {
    const selectionChanged = !modelSelectionsEqual(targetRun.modelSelection, input.modelSelection);
    const providerInstanceChanged =
      targetRun.providerInstanceId !== input.modelSelection.instanceId;
    const selectionTransition =
      selectionChanged && !providerInstanceChanged
        ? yield* providerAdapters.get(targetRun.providerInstanceId).pipe(
            Effect.flatMap((adapter) =>
              adapter.planSelectionTransition({
                current: targetRun.modelSelection,
                target: input.modelSelection,
                sessionCapabilities: session.providerSession.capabilities,
              }),
            ),
            mapProviderAdapterError(input.command.commandId, targetRun.providerInstanceId),
          )
        : null;
    if (selectionTransition?.type === "reject") {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: selectionTransition.reason,
      });
    }
    // A selection the provider applies on its next turn joins the running
    // turn as a steer and waits for the next turn. Restarting the turn for it
    // would end the turn's native subagents, which a steer must never do.
    const selectionMustApplyNow =
      selectionChanged &&
      (providerInstanceChanged || selectionTransition?.type !== "apply_on_next_turn");
    const attachmentsNeedRestart =
      input.message.attachments.length > 0 &&
      session.providerSession.capabilities.turns.activeSteeringAcceptsAttachments === false;
    const steeringPolicy = yield* mapDispatchError(input.command)(
      commandPolicy.decideSteeringExecution({
        commandId: input.command.commandId,
        threadId: input.command.threadId,
        providerInstanceId: targetRun.providerInstanceId,
        capabilities: session.providerSession.capabilities,
        forceRestart: input.forceRestart || selectionMustApplyNow || attachmentsNeedRestart,
      }),
    );

    return { selectionChanged, providerInstanceChanged, selectionTransition, steeringPolicy };
  });

  type Selection = Effect.Success<ReturnType<typeof selectExecution>>;

  const restartThread = Effect.fn("Orchestrator.prepareSteeringThread")(function* (
    input: SteeringInput,
    { targetRun, providerThread, now }: Target,
    { providerInstanceChanged, selectionTransition }: Selection,
    attemptOrdinal: number,
  ) {
    const canResumeAcrossInstances =
      providerInstanceChanged &&
      providerThread.nativeThreadRef !== null &&
      (yield* providerSwitchService
        .plan({
          projection: {
            ...input.projection,
            thread: { ...input.projection.thread, modelSelection: targetRun.modelSelection },
          },
          targetModelSelection: input.modelSelection,
        })
        .pipe(mapDispatchError(input.command))).transition.type === "restart_and_resume";
    const requiresProviderThreadHandoff =
      (providerInstanceChanged && !canResumeAcrossInstances) ||
      selectionTransition?.type === "create_with_handoff";
    const requiresProviderSessionRestart =
      canResumeAcrossInstances || selectionTransition?.type === "restart_session";
    if (requiresProviderThreadHandoff) {
      const mapAdapterError = mapProviderAdapterError(
        input.command.commandId,
        input.modelSelection.instanceId,
      );
      const targetAdapter = yield* providerAdapters
        .get(input.modelSelection.instanceId)
        .pipe(mapAdapterError);
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(mapAdapterError);
      yield* mapDispatchError(input.command)(
        commandPolicy.ensureContextHandoff({
          commandId: input.command.commandId,
          threadId: input.command.threadId,
          providerInstanceId: input.modelSelection.instanceId,
          capabilities: targetCapabilities,
          strategy: "full_thread_summary",
        }),
      );
      const existingTargetProviderThread = rootProviderThreadsForProvider(
        input.projection,
        input.modelSelection.instanceId,
        yield* readProviderThreadsRetiredByCompaction(input.projection),
      ).find((candidate) => candidate.id !== providerThread.id);
      const targetProviderSessionId =
        existingTargetProviderThread?.providerSessionId ??
        (yield* mapDispatchError(input.command)(
          providerSessionIdFor({
            capabilities: targetCapabilities,
            providerInstanceId: input.modelSelection.instanceId,
            threadId: input.command.threadId,
          }),
        ));
      const targetProviderThreadBase: OrchestrationV2ProviderThread =
        existingTargetProviderThread === undefined
          ? pendingProviderThread(idAllocator.derive, {
              driver: targetAdapter.driver,
              nativeThreadId: `pending:${targetRun.id}:attempt:${attemptOrdinal}`,
              threadId: input.command.threadId,
              providerInstanceId: input.modelSelection.instanceId,
              providerSessionId: targetProviderSessionId,
              ordinal: targetRun.ordinal,
              now,
            })
          : {
              ...existingTargetProviderThread,
              providerSessionId: targetProviderSessionId,
              lastRunOrdinal: targetRun.ordinal,
              updatedAt: now,
            };
      const transferId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.contextTransfer({
          sourceThreadId: input.command.threadId,
          targetThreadId: input.command.threadId,
          type: "provider_handoff",
        }),
      );
      const contextBoundary = contextBoundaryOrdinal(input.projection);
      const restartHandoff = yield* contextHandoffService
        .prepareProviderHandoff({
          threadId: input.command.threadId,
          targetRunId: targetRun.id,
          transferId,
          fromProviderThreadIds: [providerThread.id],
          toProviderThreadId: targetProviderThreadBase.id,
          fromProviderInstanceId: targetRun.providerInstanceId,
          toProviderInstanceId: input.modelSelection.instanceId,
          coveredRunOrdinals: { from: Math.max(1, contextBoundary), to: targetRun.ordinal },
          strategy: "full_thread_summary",
          items: yield* readHandoffItems(
            input.command.threadId,
            contextBoundary === 0
              ? undefined
              : input.projection.runs
                  .filter((run) => run.ordinal >= contextBoundary)
                  .map((run) => run.id),
          ),
          runs: input.projection.runs,
          createdAt: now,
        })
        .pipe(mapDispatchError(input.command));
      const restartProviderThread = {
        ...targetProviderThreadBase,
        handoffIds: Array.from(
          new Set([...targetProviderThreadBase.handoffIds, restartHandoff.id]),
        ),
      };
      const restartTransfer: OrchestrationV2ContextTransfer = {
        id: transferId,
        type: "provider_handoff",
        sourceThreadId: input.command.threadId,
        targetThreadId: input.command.threadId,
        sourcePoint: contextSourcePointForRun(input.projection, targetRun),
        basePoint: null,
        sourceProviderInstanceId: targetRun.providerInstanceId,
        targetProviderInstanceId: input.modelSelection.instanceId,
        targetRunId: targetRun.id,
        status: "consumed",
        resolution: {
          strategy: "portable_context",
          contextHandoffId: restartHandoff.id,
        },
        createdBy: input.message.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      return {
        thread: restartProviderThread,
        transition: { type: "detach" } as const,
        handoff: restartHandoff,
        transfer: restartTransfer,
      };
    }
    if (requiresProviderSessionRestart) {
      const nextProviderSessionId = yield* mapDispatchError(input.command)(
        idAllocator.allocate.providerSession({
          providerInstanceId: input.modelSelection.instanceId,
          threadId: input.command.threadId,
        }),
      );
      const restartProviderThread: OrchestrationV2ProviderThread = {
        ...providerThread,
        providerInstanceId: input.modelSelection.instanceId,
        providerSessionId: nextProviderSessionId,
        status: "not_loaded",
        updatedAt: now,
      };
      return {
        thread: restartProviderThread,
        transition: {
          type: "replace",
          replacementProviderSessionId: nextProviderSessionId,
          // The replacement owns the projection before the previous session detaches.
          ...(canResumeAcrossInstances ? { handoffProviderThread: providerThread } : {}),
        } as const,
        handoff: null,
        transfer: null,
      };
    }
    return { thread: providerThread, transition: null, handoff: null, transfer: null };
  });

  const prepareRestart = Effect.fn("Orchestrator.prepareSteeringRestart")(function* (
    input: SteeringInput,
    target: Target,
    selection: Selection,
  ) {
    const { targetRun, rootNodeId, session, now } = target;
    const interruptedAttemptId = targetRun.activeAttemptId;
    if (interruptedAttemptId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: input.command.commandId,
        commandType: input.command.type,
        cause: `Active run ${targetRun.id} has no attempt to interrupt.`,
      });
    }
    const currentAttempt = input.projection.attempts.find(
      (candidate) => candidate.id === targetRun.activeAttemptId,
    );
    const currentRootNode = input.projection.nodes.find((candidate) => candidate.id === rootNodeId);
    const attemptOrdinal =
      Math.max(
        0,
        ...input.projection.attempts
          .filter((candidate) => candidate.runId === targetRun.id)
          .map((candidate) => candidate.attemptOrdinal),
      ) + 1;
    const nextAttemptId = idAllocator.derive.runAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    const nextRootNodeId = idAllocator.derive.rootNodeAttempt({
      runId: targetRun.id,
      attemptOrdinal,
    });
    const {
      thread: restartProviderThread,
      transition,
      handoff: restartHandoff,
      transfer: restartTransfer,
    } = yield* restartThread(input, target, selection, attemptOrdinal);
    const checkpointCwd = yield* runtimePolicy
      .resolve({
        includeWorkspace: false,
        thread: input.projection.thread,
        modelSelection: input.modelSelection,
      })
      .pipe(
        Effect.map((policy) => policy.cwd),
        mapDispatchError(input.command),
      );
    const checkpointScope = yield* checkpointService
      .prepareRootRunScope({
        threadId: input.command.threadId,
        runId: targetRun.id,
        rootNodeId: nextRootNodeId,
        providerThreadId: restartProviderThread.id,
        cwd: checkpointCwd ?? input.projection.thread.worktreePath ?? session.providerSession.cwd,
        createdAt: now,
      })
      .pipe(mapDispatchError(input.command));
    const restartedRun = {
      ...targetRun,
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: input.modelSelection,
      providerThreadId: restartProviderThread.id,
      rootNodeId: nextRootNodeId,
      activeAttemptId: nextAttemptId,
      userMessageId: input.message.id,
      status: "starting",
      contextHandoffId: restartHandoff?.id ?? targetRun.contextHandoffId,
    } satisfies OrchestrationV2Run;

    const events: Array<UnallocatedDomainEvent> = [];
    const previous = {
      threadId: input.command.threadId,
      runId: targetRun.id,
      nodeId: rootNodeId,
      providerInstanceId: targetRun.providerInstanceId,
      occurredAt: now,
    };
    if (currentAttempt)
      events.push({
        ...previous,
        type: "run-attempt.updated",
        payload: { ...currentAttempt, status: "superseded", completedAt: now },
      });
    if (currentRootNode)
      events.push({
        ...previous,
        type: "node.updated",
        payload: { ...currentRootNode, status: "interrupted", completedAt: now },
      });
    if (selection.selectionChanged) {
      events.push({
        type: selection.providerInstanceChanged
          ? "thread.provider-switched"
          : "thread.model-selection-updated",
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
    if (transition !== null) {
      events.push({
        type: "provider-thread.updated",
        threadId: input.command.threadId,
        driver: restartProviderThread.driver,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartProviderThread,
      });
    }
    if (restartHandoff !== null) {
      events.push({
        type: "context-handoff.updated",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartHandoff,
      });
    }
    if (restartTransfer !== null) {
      events.push({
        type: "context-transfer.created",
        threadId: input.command.threadId,
        runId: targetRun.id,
        providerInstanceId: input.modelSelection.instanceId,
        occurredAt: now,
        payload: restartTransfer,
      });
    }
    const start = pendingRunAttempt(restartedRun, {
      reason: "steering_restart",
      attemptOrdinal,
      checkpointScope,
      now,
    });
    events.push({ ...start.context, type: "run.updated", payload: restartedRun }, ...start.events);
    return {
      events,
      interruptedAttemptId,
      nextRootNodeId,
      restartProviderThread,
      restartHandoff,
      restartSessionTransition: transition,
    };
  });

  return Effect.fn("Orchestrator.planSteering")(function* (input: SteeringInput) {
    const target = yield* readTarget(input);
    const selection = yield* selectExecution(input, target);
    const restart =
      selection.steeringPolicy === "active_steering"
        ? null
        : yield* prepareRestart(input, target, selection);
    return { ...target, restart };
  });
});

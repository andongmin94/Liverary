import type { DelegatedChildControls } from "./delegatedTaskRecords.ts";
import { isUnreadSteer } from "./NotificationMailbox.ts";
import { continuationStartRetryDelayMs, carriesAwaitedWorkOf } from "./RestartBackgroundNote.ts";
import { QUEUED_TURN_START_GRACE_MS } from "./threadMutationGuards.ts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  runRanAfter,
} from "@liverary/shared/orchestrationV2ThreadError";
import {
  CommandId,
  isOrchestrationV2RunLive as isLiveRun,
  isOrchestrationV2WorkActive,
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import { type makeMessageDelivery } from "./messageDelivery.ts";
import { endPullRequestWatch } from "./threadPullRequestState.ts";
import { deliveryRecords } from "./delegatedCompletion.ts";
import {
  boundChildTasks,
  delegatedTaskFilter,
  type makeDelegatedTaskReader,
} from "./delegatedTaskRecords.ts";
import {
  derivePendingBackgroundWork,
  pendingBackgroundTurnItems,
} from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import { CommandPolicyV2, isActiveRun } from "./CommandPolicy.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { applyToProjection, emptyProjection, ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import { type makeDelegatedTaskCommands } from "./delegatedTaskCommands.ts";
import { type makeRunSettlement, nativeSubagentRef } from "./runSettlement.ts";
import {
  makeInterruptRequestTurnItem,
  interruptBeforeStartEvents,
  backgroundTurnsToInterrupt,
  providerInterruptEffect,
} from "./runInterruptResult.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { queuedRunGroups, queuePositionEvents } from "./QueuedRunOrder.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  isOrchestratorProjectionError,
  mapDispatchError,
  mapProviderAdapterError,
} from "./OrchestratorErrors.ts";
import type { makeRequestCleanup } from "./runtimeRequestCommands.ts";
import type { makeQueuedRunCommands } from "./queuedRunCommands.ts";

export type RunInterruptCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "run.interrupt" }
> & {
  readonly allowAlreadySettled?: true;
};

export function delegatedTasksStopEffect(command: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly reason?: string | undefined;
}): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:delegated-tasks.stop`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "delegated-tasks.stop",
      ...(command.reason === undefined ? {} : { reason: command.reason }),
    },
  };
}

/** Stop ended this task, so its result is not delivered to the parent agent. */
function cancelledAppOwnedTask(
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
): OrchestrationV2Subagent {
  return {
    ...task,
    status: "cancelled",
    completedAt: now,
    updatedAt: now,
    completionDelivery: { state: "disposed", observedByRunId: null },
  };
}

export const isPendingRestartContinuation = (effect: EffectOutbox.OrchestrationEffectV2) =>
  effect.status === "pending" || effect.status === "running";
export const makeRunStopCommands = Effect.fn("Orchestrator.makeRunStopCommands")(function* (
  {
    loadProjectionForCommand,
    nextTurnItemOrdinal,
    emit,
  }: Pick<
    Effect.Success<typeof makeCommandRecords>,
    "loadProjectionForCommand" | "nextTurnItemOrdinal" | "emit"
  >,
  {
    endNativeSubagentTrees,
    settleBackgroundWork,
    settleInterruptedRun,
  }: Pick<
    Effect.Success<ReturnType<typeof makeRunSettlement>>,
    "endNativeSubagentTrees" | "settleBackgroundWork" | "settleInterruptedRun"
  >,
  {
    closePendingLinkRequests,
    dismissPendingSecretRequests,
  }: Effect.Success<ReturnType<typeof makeRequestCleanup>>,
  {
    dispatchQueuedRunCancel,
    readQueuedMessages,
  }: Pick<
    Effect.Success<ReturnType<typeof makeQueuedRunCommands>>,
    "dispatchQueuedRunCancel" | "readQueuedMessages"
  >,
  {
    stopReachedRun,
    readIdleOrphans,
    disposeDelegatedCompletionCohort,
  }: {
    readonly stopReachedRun: Effect.Success<
      ReturnType<typeof makeMessageDelivery>
    >["stopReachedRun"];
    readonly readIdleOrphans: ReturnType<typeof makeDelegatedTaskReader>["readIdleOrphans"];
    readonly disposeDelegatedCompletionCohort: Effect.Success<
      ReturnType<typeof makeDelegatedTaskCommands>
    >["disposeDelegatedCompletionCohort"];
  },
) {
  const commandPolicy = yield* CommandPolicyV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const providerSessions = yield* ProviderSessionManagerV2;

  const getRestartContinuation = (run: OrchestrationV2Run) =>
    effectOutbox.get(`effect:restart-continuation:${run.id}`);

  const awaitsRestartContinuation = (run: OrchestrationV2Run) =>
    getRestartContinuation(run).pipe(Effect.map(Option.exists(isPendingRestartContinuation)));

  const readContinuationStartRetry = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "providerTurns", "turnItems"],
      { turnItemTypes: ["error"], turnItemRunIds: [runId] },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return;
    const delayMs = continuationStartRetryDelayMs(run, projection);
    if (delayMs !== undefined) return { run, delayMs };
  });
  const restartBlocksAutoSettlement = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const continuation = yield* getRestartContinuation(run);
    if (Option.isSome(continuation)) return isPendingRestartContinuation(continuation.value);
    // A failed start and its retry are committed separately. Give the failure reaction
    // the same grace as queued work, without keeping an abandoned failure open forever.
    return (
      run.status === "failed" &&
      run.restartContinuationOfRunId !== undefined &&
      run.completedAt !== null &&
      Math.abs(
        DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(run.completedAt),
      ) < QUEUED_TURN_START_GRACE_MS &&
      !(yield* projectionStore.hasRunInterruptRequest(run.threadId, run.id)) &&
      (yield* readContinuationStartRetry(run.threadId, run.id)) !== undefined
    );
  });

  const childAwaitsFollowUp = (
    child: Pick<DelegatedChildControls, "turnItems" | "runs">,
    runs: ReadonlyArray<OrchestrationV2Run>,
    resultRun: OrchestrationV2Run,
    settledContinuationOf?: RunId,
  ) => {
    // A background task can settle before the terminal reaction has queued an unread steer.
    // The same snapshot must show either the pending steer or its follow-up run.
    if (child.turnItems.some((item) => item.runId === resultRun.id && isUnreadSteer(item))) {
      return Effect.succeed(true);
    }
    const runIds = new Set(runs.map((run) => run.id));
    return Effect.forEach(
      child.runs.filter(
        (run) =>
          run.id !== settledContinuationOf &&
          (runIds.has(run.id)
            ? run.id === resultRun.id || runRanAfter(run, resultRun)
            : carriesAwaitedWorkOf(run, (id) => runIds.has(id))),
      ),
      awaitsRestartContinuation,
    ).pipe(Effect.map((pending) => pending.includes(true)));
  };

  const markStoppedRun = Effect.fnUntraced(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly thread: OrchestrationV2AppThread;
    readonly run: OrchestrationV2Run;
    readonly now: DateTime.Utc;
    readonly cleanup?: true;
  }) {
    const { command, events, thread, run, now } = input;
    if (run.rootNodeId === null || run.providerThreadId === null) return;
    const pendingItems = (yield* Ref.get(events)).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    if (
      pendingItems.some((item) => item.runId === run.id && item.type === "run_interrupt_request") ||
      (yield* stopReachedRun(command, thread.id, run.id))
    ) {
      return;
    }
    yield* emit(
      events,
      command,
    )({
      type: "turn-item.updated",
      threadId: thread.id,
      runId: run.id,
      nodeId: run.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      ...(input.cleanup === undefined ? {} : { cleanup: input.cleanup }),
      occurredAt: now,
      payload: makeInterruptRequestTurnItem({
        stoppedBy: command.stoppedBy,
        idAllocator,
        run,
        nodeId: run.rootNodeId,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        ordinal: yield* nextTurnItemOrdinal({ thread, turnItems: pendingItems }),
        reason: command.reason,
        now,
      }),
    });
  });

  const disposeStoppedCompletionCohort = Effect.fn("Orchestrator.disposeStoppedCompletionCohort")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
      readonly parentRunId: RunId;
      readonly now: DateTime.Utc;
      readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
      readonly retryDelayMs?: number;
    }) {
      const { projection, parentRunId, command, events } = input;
      const parentRun =
        projection.runs.find((run) => run.id === parentRunId) ??
        (yield* projectionStore
          .getRun(command.threadId, parentRunId)
          .pipe(mapDispatchError(command)));
      if (
        parentRun === undefined ||
        (parentRun.delegatedCompletion === undefined &&
          !projection.subagents.some(
            (task) => task.origin === "app_owned" && task.runId === parentRunId,
          ))
      ) {
        return;
      }
      const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
        subagentRunIds: [parentRunId],
        omitSettledSubagents: true,
      });
      // Stop can clear an existing delivery or cancel its wake. It never reserves a new one.
      const delivery = parentRun.delegatedCompletion?.delivery;
      const messages =
        delivery == null
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: [delivery.messageId],
              messageRoles: ["user"],
            })).messages;
      const { run: wake } = deliveryRecords({ runs: projection.runs, messages }, delivery);
      const cancellation =
        wake?.status === "queued"
          ? yield* loadProjectionForCommand(command, ["nodes", "attempts"], {
              nodeIds: wake.rootNodeId === null ? [] : [wake.rootNodeId],
              attemptIds: wake.activeAttemptId === null ? [] : [wake.activeAttemptId],
            })
          : { nodes: [], attempts: [] };
      const base: OrchestrationV2ThreadProjection = {
        ...emptyProjection({
          payload: projection.thread,
          occurredAt: projection.thread.updatedAt,
        }),
        ...cancellation,
        runs: wake === undefined || wake.id === parentRunId ? [parentRun] : [parentRun, wake],
        subagents,
        messages,
      };
      const pending = (yield* Ref.get(events)).filter(
        (event) => event.threadId === command.threadId,
      );
      yield* disposeDelegatedCompletionCohort({
        ...input,
        projection: pending.reduce(applyToProjection, base),
        disposition: "stopped",
      });
    },
  );

  const holdStoppedThread = Effect.fn("Orchestrator.holdStoppedThread")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "subagents">;
    readonly cohortRunIds: ReadonlyArray<RunId>;
    readonly now: DateTime.Utc;
  }) {
    const emitEvent = emit(input.events, input.command);
    const { runs, subagents } = input.projection;
    let { thread } = input.projection;
    let recovery = thread.limitRecovery;
    const latest = latestExecutedRun(runs);
    if (latest?.status === "failed") {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["error"],
          turnItemRunIds: [latest.id],
        })
        .pipe(mapDispatchError(input.command));
      const failure = latestRootProviderFailure(latest, turnItems);
      if (
        failure?.class === "usage_limit" &&
        failure.resetAt != null &&
        Number.isFinite(Date.parse(failure.resetAt)) &&
        (recovery?.runId !== latest.id || recovery.resetAt !== failure.resetAt)
      ) {
        recovery = {
          runId: latest.id,
          resetAt: failure.resetAt,
          autoResume: false,
          snooze: false,
        };
      }
    }
    if (recovery && (recovery !== thread.limitRecovery || recovery.autoResume)) {
      thread = {
        ...thread,
        limitRecovery: {
          ...recovery,
          autoResume: false,
          requestId: input.command.commandId,
        },
        updatedAt: input.now,
      };
      yield* emitEvent({
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: input.now,
        payload: thread,
      });
    }
    const queuedRuns = runs.filter((run) => run.status === "queued");
    const queuedMessages = yield* readQueuedMessages(thread.id, queuedRuns);
    const bufferedMessageIds = new Set(
      queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
    );
    for (const run of runs) {
      // A resumed queue can have a lower ordinal than a pending continuation source.
      // Stop must reach those sources even when interrupting the resumed run succeeds.
      if (
        (run.status === "cancelled" ||
          (run.status === "failed" && run.restartContinuationOfRunId !== undefined)) &&
        (yield* awaitsRestartContinuation(run).pipe(mapDispatchError(input.command)))
      ) {
        yield* markStoppedRun({ ...input, thread, run });
      }
      if (run.status !== "queued") continue;
      if (bufferedMessageIds.has(run.userMessageId)) {
        yield* dispatchQueuedRunCancel(
          {
            type: "queued-run.cancel",
            commandId: input.command.commandId,
            threadId: thread.id,
            runId: run.id,
          },
          input.events,
        );
        continue;
      }
      if (run.queueHeld === true) continue;
      yield* emitEvent({
        type: "run.updated",
        threadId: thread.id,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: input.now,
        payload: { ...run, queueHeld: true },
      });
    }
    const pullRequests = thread.pullRequests ?? [];
    if (pullRequests.some((link) => link.watch !== undefined)) {
      const stoppedAt = DateTime.formatIso(input.now);
      yield* emitEvent({
        type: "thread.pull-request-synced",
        threadId: thread.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: input.now,
        payload: {
          ...thread,
          pullRequests: pullRequests.map((link) =>
            link.watch === undefined
              ? link
              : endPullRequestWatch({ ...link, watch: { ...link.watch, stoppedAt } }),
          ),
        },
      });
    }
    const cohortRunIds = new Set(input.cohortRunIds);
    for (const run of runs) {
      if (run.delegatedCompletion?.delivery != null) cohortRunIds.add(run.id);
    }
    for (const task of subagents) {
      const delivery = task.completionDelivery?.state;
      if (
        task.origin === "app_owned" &&
        task.runId !== null &&
        delivery !== "acknowledged" &&
        delivery !== "delivered" &&
        delivery !== "disposed"
      ) {
        cohortRunIds.add(task.runId);
      }
    }
    // Each disposal reads the events the ones before it wrote.
    for (const parentRunId of cohortRunIds) {
      yield* disposeStoppedCompletionCohort({
        command: input.command,
        events: input.events,
        projection: input.projection,
        parentRunId,
        now: input.now,
      });
    }
    yield* closePendingLinkRequests({ ...input, threadId: thread.id });
  });

  const dispatchSubagentStop = Effect.fn("Orchestrator.dispatchSubagentStop")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "subagent.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const {
      subagents: [subagent],
    } = yield* loadProjectionForCommand(command, ["subagents"], {
      subagentIds: [command.subagentId],
    });
    // User Stop cancels app-owned tasks with no bound child run unless they are the child's
    // original task, regardless of other child work. Bound runs keep their settlement path
    // because results may still arrive; the client's next child stop interrupts the run.
    // Rewrite ended tasks so clients with stale copies see them end.
    if (
      subagent?.origin === "app_owned" &&
      subagent.childThreadId !== null &&
      subagent.runId === command.runId
    ) {
      const childThreadId = subagent.childThreadId;
      const active = isOrchestrationV2WorkActive(subagent.status);
      if (active) {
        const child = yield* projectionStore
          .getThreadRecords(childThreadId, ["runs"], { runDelegatedTaskIds: [subagent.id] })
          .pipe(
            Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
            ),
          );
        if (child !== null && boundChildTasks(child).has(subagent.id)) return;
      }
      const records = yield* loadProjectionForCommand(
        command,
        ["nodes", "turnItems"],
        delegatedTaskFilter(subagent.id),
      );
      const now = yield* DateTime.now;
      return yield* writeAppOwnedTask({
        command,
        events,
        task: active ? cancelledAppOwnedTask(subagent, now) : subagent,
        nodes: records.nodes,
        turnItems: records.turnItems,
        now,
      });
    }
    if (
      subagent === undefined ||
      subagent.runId !== command.runId ||
      subagent.origin !== "provider_native" ||
      subagent.driver !== "claudeAgent" ||
      subagent.nativeTaskRef?.strength !== "strong" ||
      subagent.nativeTaskRef.nativeId === null
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent cannot be stopped on this run.",
      });
    }
    if (!["pending", "running", "waiting"].includes(subagent.status)) return;
    const {
      runs: [run],
    } = yield* loadProjectionForCommand(command, ["runs"], {
      runIds: [command.runId],
    });
    const ownerIds = run?.providerThreadId == null ? [] : [run.providerThreadId];
    const {
      providerThreads: [providerThread],
      providerTurns: [providerTurn],
    } = yield* loadProjectionForCommand(command, ["providerThreads", "providerTurns"], {
      providerThreadIds: ownerIds,
      providerTurnThreadIds: ownerIds,
      latestProviderTurnOnly: true,
    });
    if (
      providerThread?.providerSessionId == null ||
      providerTurn === undefined ||
      providerThread.driver !== subagent.driver ||
      providerThread.providerInstanceId !== subagent.providerInstanceId
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The requested native subagent has no owning provider session.",
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    const nativeTaskId = subagent.nativeTaskRef.nativeId;
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "subagent.updated",
      threadId: command.threadId,
      runId: command.runId,
      nodeId: subagent.id,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
      payload: { ...subagent, updatedAt: now },
    });
    yield* Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${command.commandId}:subagent.stop:${subagent.id}`,
        commandId: command.commandId,
        threadId: command.threadId,
        request: {
          type: "provider-turn.interrupt",
          providerSessionId,
          providerThreadId: providerThread.id,
          providerTurnId: providerTurn.id,
          subagent: { id: subagent.id, nativeTaskId },
        },
      } satisfies PendingOrchestrationEffectV2,
    ]);
    return;
  });

  const dispatchRunInterrupt = Effect.fn("Orchestrator.dispatchRunInterrupt")(function* (
    command: RunInterruptCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
      turnItemTypes: [
        "command_execution",
        "dynamic_tool",
        "subagent",
        "assistant_message",
        "reasoning",
      ],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const records = yield* loadProjectionForCommand(
      command,
      ["runs", "providerThreads", "attempts", "subagents", "runtimeRequests"],
      {
        // Still-open work can belong to an earlier run than the one Stop targets.
        stopRunIds: [
          command.runId,
          ...turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
        ],
        runtimeRequestStatuses: ["pending"],
      },
    );
    const projection = { ...records, turnItems };
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    const {
      nodes: [rootNode],
    } = yield* loadProjectionForCommand(command, ["nodes"], {
      nodeIds: run?.rootNodeId == null ? [] : [run.rootNodeId],
    });
    const providerThread =
      run?.providerThreadId === null
        ? undefined
        : projection.providerThreads.find((candidate) => candidate.id === run?.providerThreadId);
    if (run === undefined || rootNode === undefined || providerThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const { providerTurns } = yield* loadProjectionForCommand(command, ["providerTurns"], {
      providerTurnAttemptIds: [
        ...(run.activeAttemptId === null ? [] : [run.activeAttemptId]),
        ...projection.attempts
          .filter((attempt) => attempt.runId === run.id)
          .map((attempt) => attempt.id),
      ],
    });
    const hasBackgroundWork =
      run?.id === projection.runs.findLast((candidate) => candidate.status !== "queued")?.id &&
      derivePendingBackgroundWork({
        latestRun: run,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0;
    // A failed start has no provider turn. Background work still belongs
    // to the provider thread, so Stop reaches its latest accepted turn.
    const providerTurn =
      providerTurns.findLast(
        (candidate) =>
          candidate.runAttemptId === run.activeAttemptId &&
          (run.status === "running" || candidate.status === "running" || hasBackgroundWork),
      ) ??
      (hasBackgroundWork
        ? (yield* loadProjectionForCommand(command, ["providerTurns"], {
            providerTurnThreadIds: [providerThread.id],
            latestProviderTurnOnly: true,
          })).providerTurns[0]
        : undefined);
    const now = yield* DateTime.now;
    const {
      messages: [completionMessage],
    } = yield* loadProjectionForCommand(command, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const completionCohortRunId = completionMessage?.delegatedCompletion?.parentRunId ?? run.id;
    const stopRemainingWork = () =>
      (command.holdQueue === true
        ? holdStoppedThread({
            command,
            events,
            projection,
            cohortRunIds: [completionCohortRunId],
            now,
          })
        : Effect.gen(function* () {
            // Transfer shared replies before determining which waits remain on the parent.
            for (const parentRunId of new Set([run.id, completionCohortRunId])) {
              yield* disposeStoppedCompletionCohort({
                command,
                events,
                projection,
                parentRunId,
                now,
                ...(parentRunId !== run.id && completionMessage?.delegatedCompletion !== undefined
                  ? { interruptedWakeTaskIds: completionMessage.delegatedCompletion.taskIds }
                  : {}),
              });
            }
          })
      ).pipe(
        Effect.andThen(
          dismissPendingSecretRequests({
            command,
            events,
            run,
            now,
          }),
        ),
      );

    const emitEvent = emit(events, command);
    const interruptRequestItem = makeInterruptRequestTurnItem({
      stoppedBy: command.stoppedBy,
      idAllocator,
      run,
      nodeId: rootNode.id,
      providerThreadId: providerThread.id,
      providerTurnId: providerTurn?.id ?? null,
      ordinal: yield* nextTurnItemOrdinal(projection),
      reason: command.reason,
      now,
    });

    const otherProviderInterrupts: Array<PendingOrchestrationEffectV2> = [];
    if (hasBackgroundWork || command.holdQueue === true) {
      const backgroundItems = pendingBackgroundTurnItems(projection);
      const { providerTurns: backgroundTurns } = yield* loadProjectionForCommand(
        command,
        ["providerTurns"],
        {
          providerTurnIds: backgroundItems.flatMap((item) =>
            item.providerTurnId === null ? [] : [item.providerTurnId],
          ),
        },
      );
      for (const { turn } of backgroundTurnsToInterrupt(
        projection.runs,
        backgroundItems,
        backgroundTurns,
        providerThread.id,
      )) {
        const owner = projection.providerThreads.find(
          (candidate) => candidate.id === turn.providerThreadId,
        );
        if (owner === undefined || owner.providerSessionId === null) continue;
        const ownerSession = yield* providerSessions
          .get(owner.providerSessionId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(ownerSession)) continue;
        otherProviderInterrupts.push(
          providerInterruptEffect(command, owner.providerSessionId, owner.id, turn.id),
        );
      }
    }

    if (
      providerTurn === undefined &&
      (run.status === "preparing" || run.status === "starting" || run.status === "running")
    ) {
      const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
      if (attempt === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Run ${command.runId} has no active attempt to interrupt.`,
        });
      }
      for (const event of interruptBeforeStartEvents({
        idAllocator,
        run,
        attempt,
        rootNode,
        providerThread,
        request: interruptRequestItem,
        turnItems: projection.turnItems,
        reason: command.reason,
        now,
      })) {
        yield* emitEvent(event);
      }
      // Stop cancels a pending restart, so it must end the turn that restart could not stop.
      const supersededTurn = providerTurns.findLast(
        (candidate) =>
          candidate.status === "running" &&
          projection.attempts.some(
            (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
          ),
      );
      const supersededOwner =
        supersededTurn === undefined
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === supersededTurn.providerThreadId,
            );
      if (
        supersededTurn !== undefined &&
        supersededOwner !== undefined &&
        supersededOwner.providerSessionId !== null &&
        Option.isSome(
          yield* providerSessions
            .get(supersededOwner.providerSessionId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        )
      ) {
        const interrupt = providerInterruptEffect(
          command,
          supersededOwner.providerSessionId,
          supersededOwner.id,
          supersededTurn.id,
        );
        if (!otherProviderInterrupts.some((effect) => effect.id === interrupt.id)) {
          otherProviderInterrupts.push(interrupt);
        }
      }
      yield* stopRemainingWork();
      const scopeId = rootNode.checkpointScopeId;
      yield* Ref.update(effects, (existing) => [
        ...existing,
        ...otherProviderInterrupts,
        ...(scopeId === null
          ? []
          : [
              {
                id: `effect:checkpoint.capture:${run.id}`,
                commandId: CommandId.make(`command:effect:checkpoint.capture:${run.id}`),
                threadId: command.threadId,
                request: { type: "checkpoint.capture", runId: run.id, scopeId },
              } satisfies PendingOrchestrationEffectV2,
            ]),
      ]);
      return {
        effectTypes: ["provider-turn.start", "provider-turn.restart"],
        reason: `Run ${run.id} was interrupted before its provider turn started.`,
      } satisfies EffectOutbox.UnsettledEffectCancellation;
    }

    if (providerTurn === undefined) {
      // Force stop picked this run before it settled; one that ended meanwhile has nothing to stop.
      if (
        command.allowAlreadySettled === true &&
        !hasBackgroundWork &&
        !isActiveRun(run) &&
        run.status !== "queued"
      ) {
        return;
      }
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not interruptible.`,
      });
    }
    const sessionOption =
      providerThread.providerSessionId === null
        ? Option.none()
        : yield* providerSessions
            .get(providerThread.providerSessionId)
            .pipe(mapProviderAdapterError(command.commandId, run.providerInstanceId));
    if (Option.isNone(sessionOption)) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId: run.id,
        nodeId: rootNode.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: interruptRequestItem,
      });
      yield* stopRemainingWork();
      const settlementRun = projection.attempts.find(
        (candidate) => candidate.id === providerTurn.runAttemptId,
      );
      let cancellation;
      if (settlementRun !== undefined) {
        const settlement = yield* loadProjectionForCommand(command, ["nodes", "messages"], {
          nodeRunId: settlementRun.runId,
          messageRunIds: [settlementRun.runId],
          omitSettledLeafNodes: true,
        });
        cancellation = yield* settleInterruptedRun({
          command,
          projection: { ...projection, nodes: settlement.nodes, messages: settlement.messages },
          providerTurn,
          events,
          effects,
          now,
        });
      }
      const { nodes } = yield* loadProjectionForCommand(command, ["nodes"], {
        nodeIds: turnItems.flatMap((item) => (item.type === "subagent" ? [item.subagentId] : [])),
      });
      yield* settleBackgroundWork({
        command,
        events,
        projection: { ...projection, nodes },
        stoppedProviderThreadId: providerThread.id,
        throughRunOrdinal: run.ordinal,
        keepDelegatedTasks: command.holdQueue !== true && command.allowAlreadySettled !== true,
        now,
      });
      yield* Ref.update(effects, (existing) => [...existing, ...otherProviderInterrupts]);
      return cancellation;
    }
    if (providerThread.providerSessionId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Provider thread ${providerThread.id} has no active provider session.`,
      });
    }
    const providerSessionId = providerThread.providerSessionId;
    yield* mapDispatchError(command)(
      commandPolicy.ensureInterrupt({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: run.providerInstanceId,
        capabilities: sessionOption.value.providerSession.capabilities,
      }),
    );

    yield* emitEvent({
      type: "turn-item.updated",
      threadId: command.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: interruptRequestItem,
    });
    yield* stopRemainingWork();
    yield* Ref.update(effects, (existing) => [
      ...existing,
      providerInterruptEffect(command, providerSessionId, providerThread.id, providerTurn.id),
      ...otherProviderInterrupts,
    ]);
    return undefined;
  });

  /** Writes a parent's app-owned task, and sets its node and turn items to the task's status. */
  const writeAppOwnedTask = Effect.fn("Orchestrator.writeAppOwnedTask")(function* (input: {
    readonly command: Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "run.interrupt" | "thread.stop" | "subagent.stop" }
    >;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly task: OrchestrationV2Subagent;
    readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly now: DateTime.Utc;
  }) {
    const { command, task, now } = input;
    // Only ever ends a task nothing is running, so none of this is thread activity.
    const emitEvent = emit(input.events, command);
    yield* emitEvent({
      type: "subagent.updated",
      threadId: command.threadId,
      nodeId: task.id,
      cleanup: true,
      occurredAt: now,
      payload: task,
    });
    const node = input.nodes.find((candidate) => candidate.id === task.id);
    if (node !== undefined)
      yield* emitEvent({
        type: "node.updated",
        threadId: command.threadId,
        nodeId: node.id,
        cleanup: true,
        occurredAt: now,
        payload: { ...node, status: task.status, completedAt: task.completedAt },
      });
    for (const item of input.turnItems) {
      if (item.type !== "subagent" || item.subagentId !== task.id) continue;
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        nodeId: task.id,
        cleanup: true,
        occurredAt: now,
        payload: { ...item, status: task.status, completedAt: task.completedAt, updatedAt: now },
      });
    }
  });

  const cancelIdleOrphans = Effect.fn("Orchestrator.cancelIdleOrphans")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "run.interrupt" | "thread.stop" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "subagents" | "turnItems">;
    }) {
      const { command, events, projection } = input;
      const orphans = yield* readIdleOrphans(
        command.threadId,
        projection.subagents,
        yield* Ref.get(events),
        awaitsRestartContinuation,
      );
      if (orphans.length === 0) return;
      // Stop can cancel an idle orphan without guessing which completed run owned its result.
      const { nodes } = yield* projectionStore.getThreadRecords(command.threadId, ["nodes"], {
        nodeIds: orphans.map((task) => task.id),
      });
      const now = yield* DateTime.now;
      for (const task of orphans) {
        yield* writeAppOwnedTask({
          command,
          events,
          task: cancelledAppOwnedTask(task, now),
          nodes,
          turnItems: projection.turnItems,
          now,
        });
      }
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isOrchestratorProjectionError(cause)
            ? cause
            : new OrchestratorProjectionError({ threadId: input.command.threadId, cause }),
        ),
      ),
  );

  /** Puts a queued command first and, given a target, stops the run in its way. */
  const stopRunForQueuedCommand = Effect.fn("Orchestrator.stopRunForQueuedCommand")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        { readonly type: "message.dispatch" | "queued-message.promote-to-steer" }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;
      readonly queuedRunId: RunId;
      readonly targetRunId: RunId | undefined;
      readonly reason: string;
      readonly now: DateTime.Utc;
    }) {
      const { command, events, effects, projection, now, targetRunId } = input;
      const others = queuedRunGroups(projection).messages.filter(
        (run) => run.id !== input.queuedRunId,
      );
      const emitEvent = emit(events, command);
      for (const event of queuePositionEvents(others, 2, now)) {
        yield* emitEvent(event);
      }
      if (targetRunId === undefined) return undefined;
      const stoppedBy =
        command.type !== "message.dispatch"
          ? undefined
          : (command.linkedSender ??
            (command.senderThreadId === undefined
              ? undefined
              : { threadId: command.senderThreadId }));
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: targetRunId,
            reason: input.reason,
            ...(stoppedBy === undefined ? {} : { stoppedBy }),
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      // The queued command then waits for the turn to end.
      if (Exit.isFailure(interrupted)) {
        yield* Effect.logWarning("queued command could not stop the running turn", {
          threadId: command.threadId,
          runId: targetRunId,
          cause: interrupted.cause,
        });
        return undefined;
      }
      const written = yield* Ref.get(interruptEvents);
      const enqueued = yield* Ref.get(interruptEffects);
      yield* Ref.update(events, (existing) => [...existing, ...written]);
      yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
      // Like Stop: a run stopped before its provider started also abandons that start.
      return interrupted.value;
    },
  );

  const dispatchThreadStop = Effect.fn("Orchestrator.dispatchThreadStop")(function* (
    command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const { turnItems } = yield* loadProjectionForCommand(command, ["turnItems"], {
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    });
    const records = yield* loadProjectionForCommand(
      command,
      ["runs", "providerThreads", "subagents"],
      {
        stopRunIds: turnItems.flatMap((item) => (item.runId === null ? [] : [item.runId])),
      },
    );
    const projection = { ...records, turnItems };
    if (projection.thread.deletedAt !== null) return undefined;
    // Queued after the interrupt, since a thread's effects run in order.
    const stopDelegatedTasks =
      command.stopDelegatedTasks === false ||
      !projection.subagents.some(
        (task) =>
          task.origin === "app_owned" &&
          (task.childThreadId !== null || task.remoteChild !== undefined),
      )
        ? Effect.void
        : Ref.update(effects, (existing) => [...existing, delegatedTasksStopEffect(command)]);
    const latestRun = projection.runs.findLast((run) => run.status !== "queued");
    const target =
      projection.runs.findLast(
        (run) =>
          run.status === "preparing" || run.status === "starting" || run.status === "running",
      ) ??
      (derivePendingBackgroundWork({
        latestRun,
        providerThreads: projection.providerThreads,
        turnItems: projection.turnItems,
        activeProviderThreadId: projection.thread.activeProviderThreadId,
        runs: projection.runs,
      }).length > 0
        ? latestRun
        : undefined);
    if (target !== undefined) {
      const interruptEvents = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
      const interruptEffects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
      const interrupted = yield* Effect.exit(
        dispatchRunInterrupt(
          {
            type: "run.interrupt",
            commandId: command.commandId,
            threadId: command.threadId,
            runId: target.id,
            holdQueue: true,
            ...(command.reason === undefined ? {} : { reason: command.reason }),
            ...(command.stoppedBy === undefined ? {} : { stoppedBy: command.stoppedBy }),
          },
          interruptEvents,
          interruptEffects,
        ),
      );
      // A failed interrupt may have written part of its events, so they are kept apart.
      if (Exit.isSuccess(interrupted)) {
        const written = yield* Ref.get(interruptEvents);
        const enqueued = yield* Ref.get(interruptEffects);
        yield* Ref.update(events, (existing) => [...existing, ...written]);
        yield* Ref.update(effects, (existing) => [...existing, ...enqueued]);
        yield* cancelIdleOrphans({ command, events, projection });
        yield* stopDelegatedTasks;
        return interrupted.value;
      }
      yield* Effect.logWarning("thread.stop could not interrupt the running turn", {
        threadId: command.threadId,
        runId: target.id,
        cause: interrupted.cause,
      });
    }
    const now = yield* DateTime.now;
    // Record that Stop reached the turn it could not interrupt and the thread's last executed
    // run, so a late tool call from their agent starts nothing.
    const executed = latestExecutedRun(projection.runs);
    const reached = new Map<RunId, OrchestrationV2Run>();
    if (target !== undefined) reached.set(target.id, target);
    if (executed !== null && !isLiveRun(executed)) reached.set(executed.id, executed);
    for (const run of reached.values()) {
      // The record still stops a late tool call, but a run that ended with nothing left to
      // continue loses no work to Stop, so the thread's activity time stays.
      const ended =
        run.id !== target?.id &&
        !(yield* awaitsRestartContinuation(run).pipe(mapDispatchError(command)));
      yield* markStoppedRun({
        command,
        events,
        thread: projection.thread,
        run,
        now,
        ...(ended ? { cleanup: true as const } : {}),
      });
    }
    // Record and item are written together, so an active record without a live item lost its end.
    const staleNative = (target === undefined ? projection.subagents : []).filter(
      (subagent) =>
        subagent.origin === "provider_native" &&
        subagent.runId !== null &&
        isOrchestrationV2WorkActive(subagent.status) &&
        !projection.turnItems.some(
          (item) => item.type === "subagent" && item.subagentId === subagent.id,
        ),
    );
    if (staleNative.length > 0) {
      const { nodes } = yield* projectionStore
        .getThreadRecords(command.threadId, ["nodes"], {
          nodeIds: staleNative.map((subagent) => subagent.id),
        })
        .pipe(mapDispatchError(command));
      const threadProjection = {
        nodes,
        subagents: projection.subagents,
        turnItems: projection.turnItems,
      };
      yield* endNativeSubagentTrees({
        command,
        events,
        dying: staleNative.map((subagent) => ({
          projection: threadProjection,
          subagent: nativeSubagentRef(subagent),
        })),
        childThreadIds: new Set(),
        now,
      });
    }
    yield* holdStoppedThread({ command, events, projection, cohortRunIds: [], now });
    yield* cancelIdleOrphans({ command, events, projection });
    yield* stopDelegatedTasks;
    return undefined;
  });

  return {
    dispatchRunInterrupt,
    dispatchSubagentStop,
    dispatchThreadStop,
    markStoppedRun,
    stopRunForQueuedCommand,
    cancelIdleOrphans,
    getRestartContinuation,
    awaitsRestartContinuation,
    childAwaitsFollowUp,
    restartBlocksAutoSettlement,
    readContinuationStartRetry,
  };
});

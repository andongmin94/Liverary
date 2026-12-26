import * as EffectOutbox from "./EffectOutbox.ts";
import * as Schedule from "effect/Schedule";
import type * as KeyedLock from "@liverary/shared/KeyedLock";
import {
  CommandId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isRuntimeModeAbove,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import { type makeMessageDelivery } from "./messageDelivery.ts";
import {
  readQueuedExecution,
  prepareQueuedExecution,
  queuedProviderThreadFor,
} from "./queuedRunExecution.ts";
import {
  handoffTurnItem,
  userTurnItemFields,
  wakeWorkStartedAt,
} from "./messageDispatchRecords.ts";
import { modelSwitchSince } from "./modelSwitch.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import { queuedPullRequestWatchWake } from "./pullRequestWatchDelivery.ts";
import {
  FRESH_CONTEXT_DETACH_REASON,
  SELECTION_DETACH_REASON,
  planSessionDetach,
} from "./providerSessionDetach.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import { ContextHandoffServiceV2 } from "./ContextHandoffService.ts";
import { notificationTurnItem } from "@liverary/provider-core/server/notification";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { type RuntimeModeCeiling } from "./DispatchModeLimit.ts";
import { ProjectionStoreV2, type ProjectionRecordFilter } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { makeProviderFailure } from "@liverary/provider-core/server/failure";
import { type makeCommandRecords } from "./commandRecords.ts";
import { instanceDisabledForProject } from "./queuedRunCommands.ts";
import {
  type QueueStartOptions,
  queueStartPolicy,
  usageLimitHoldsQueue,
  nextQueuedRun,
  queuedRunModelSelection,
} from "./QueuedRunOrder.ts";
import { holdQueuedRuns, queuedRunCancellationEvents } from "./queuedRunEvents.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./OrchestratorErrors.ts";
import { type makeMessageProjection } from "./messageProjection.ts";
import {
  type makeMessageContext,
  nextRunOrdinal,
  pendingForkTransferForThread,
  forkTransferSupersededEvent,
  appendContextHandoffId,
  dispatchProviderThread,
} from "./messageContext.ts";

export const makeQueuedRunStarter = Effect.fn("Orchestrator.makeQueuedRunStarter")(function* (
  {
    nextTurnItemOrdinal,
    emitQueuedRunCancellation,
    writeSystemEvents,
  }: Pick<
    Effect.Success<typeof makeCommandRecords>,
    "nextTurnItemOrdinal" | "emitQueuedRunCancellation" | "writeSystemEvents"
  >,
  {
    ensureGoalCommandSupported,
  }: Pick<Effect.Success<ReturnType<typeof makeMessageDelivery>>, "ensureGoalCommandSupported">,
  {
    readCommandProjection,
    notificationTasks,
    isStaleQuestionWake,
  }: Pick<
    Effect.Success<ReturnType<typeof makeMessageProjection>>,
    "readCommandProjection" | "notificationTasks" | "isStaleQuestionWake"
  >,
  {
    planTurnSessions,
    readProviderHistory,
    prepareProviderHandoff,
    providerSessionIdFor,
    readProviderThreadsRetiredByCompaction,
  }: Pick<
    Effect.Success<typeof makeMessageContext>,
    | "readProviderThreadsRetiredByCompaction"
    | "planTurnSessions"
    | "readProviderHistory"
    | "prepareProviderHandoff"
    | "providerSessionIdFor"
  >,
  runtimeModeCeiling: RuntimeModeCeiling | undefined,
  {
    rewindStarts,
    changesProviderThread,
    pendingRollback,
    threadReactions,
  }: {
    rewindStarts: Map<ThreadId, { runId: RunId; selected: boolean }>;
    changesProviderThread: (
      thread: OrchestrationV2ThreadProjection["thread"],
      next: OrchestrationV2ProviderThread,
    ) => boolean;
    pendingRollback: (
      thread: OrchestrationV2ThreadProjection["thread"],
    ) => Effect.Effect<{ id: string } | undefined, EffectOutbox.EffectOutboxError>;
    threadReactions: Effect.Success<ReturnType<typeof KeyedLock.makeRunner<ThreadId>>>;
  },
) {
  const checkpointService = yield* CheckpointServiceV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStoreV2;
  const providerAdapters = yield* ProviderAdapterRegistryV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimePolicy = yield* RuntimePolicyV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;

  const failQueuedRunStart = Effect.fn("Orchestrator.failQueuedRunStart")(function* (
    threadId: ThreadId,
    cause: unknown,
    queuedRunId?: RunId,
  ) {
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "nodes", "attempts", "providerThreads", "turnItems", "messages"],
      { turnItemTypes: ["user_message"], messageRoles: ["user"] },
    );
    const queuedRun =
      queuedRunId === undefined
        ? nextQueuedRun(projection)
        : projection.runs.find((run) => run.id === queuedRunId && run.status === "queued");
    if (queuedRun === undefined) return;
    // A steer that fell back to the queue keeps its user item, hidden while the
    // run is queued. Republish it before the failure so clients whose bounded
    // snapshot omitted it can show the prompt beside the error.
    const retainedUserItems = projection.turnItems.flatMap((item) =>
      item.type === "user_message" && item.runId === queuedRun.id ? [item] : [],
    );
    const now = yield* DateTime.now;
    const rootNode = projection.nodes.find((node) => node.id === queuedRun.rootNodeId);
    const attempt = projection.attempts.find((entry) => entry.id === queuedRun.activeAttemptId);
    const providerThread = projection.providerThreads.find(
      (entry) => entry.id === queuedRun.providerThreadId,
    );
    const handoffUnsupported =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "CommandPolicyCapabilityUnsupportedError";
    const failureCause =
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "OrchestratorDispatchError" &&
      "cause" in cause
        ? cause.cause
        : cause;
    const failure = makeProviderFailure({
      cause: failureCause,
      code: handoffUnsupported ? "context_handoff_unsupported" : "queued_start_failed",
      class: handoffUnsupported ? "validation_error" : "unknown",
    });
    yield* writeSystemEvents([
      ...retainedUserItems.map((item) => {
        const failedItem = {
          ...item,
          status: "failed" as const,
          completedAt: now,
          updatedAt: now,
        };
        const retainedMessage = projection.messages.find(
          (candidate) => candidate.id === item.messageId,
        );
        return {
          type: "turn-item.updated" as const,
          threadId,
          runId: queuedRun.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: queuedRun.providerInstanceId,
          occurredAt: now,
          payload:
            retainedMessage?.notification !== undefined
              ? notificationTurnItem(failedItem, retainedMessage, [])
              : failedItem,
        };
      }),
      ...(attempt !== undefined && rootNode !== undefined
        ? [
            {
              type: "run-attempt.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...attempt, status: "failed" as const, completedAt: now },
            },
          ]
        : []),
      ...(rootNode === undefined
        ? []
        : [
            {
              type: "node.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: { ...rootNode, status: "failed" as const, completedAt: now },
            },
          ]),
      ...(rootNode === undefined || providerThread === undefined
        ? []
        : [
            {
              type: "turn-item.updated" as const,
              threadId,
              runId: queuedRun.id,
              nodeId: rootNode.id,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: providerThread.driver,
                  nativeItemId: `queued-start-failure:${queuedRun.id}`,
                }),
                threadId,
                runId: queuedRun.id,
                nodeId: rootNode.id,
                providerThreadId: providerThread.id,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: yield* nextTurnItemOrdinal(projection),
                status: "failed" as const,
                title: "Queued provider could not start",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "error" as const,
                failure,
              },
            },
          ]),
      {
        type: "run.updated",
        threadId,
        runId: queuedRun.id,
        ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
        providerInstanceId: queuedRun.providerInstanceId,
        occurredAt: now,
        payload: { ...queuedRun, status: "failed", queuePosition: null, completedAt: now },
      },
    ]);
  });

  const cancelStaleQuestionWakes = Effect.fn("Orchestrator.cancelStaleQuestionWakes")(function* (
    projection: OrchestrationV2ThreadProjection,
  ) {
    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    for (const run of projection.runs) {
      if (run.status !== "queued") continue;
      const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
      if (
        message === undefined ||
        !(yield* isStaleQuestionWake(projection, message.id, message.notification).pipe(
          // A child thread read must not fail the parent's unrelated next queued run.
          Effect.catchTags({
            OrchestratorProjectionError: (cause) =>
              Effect.logWarning("Failed to check a queued task question wake", {
                runId: run.id,
                cause,
              }).pipe(Effect.as(false)),
          }),
        ))
      )
        continue;
      yield* emitQueuedRunCancellation({
        command: {
          type: "queued-run.cancel",
          commandId: CommandId.make(`command:system:stale-question:${run.id}`),
          threadId: projection.thread.id,
          runId: run.id,
        },
        events,
        projection,
        run,
        now: yield* DateTime.now,
      });
    }
    const cancellations = yield* Ref.get(events);
    if (cancellations.length === 0) return false;
    yield* writeSystemEvents(cancellations);
    return true;
  });

  const selectQueuedRun = Effect.fn("Orchestrator.selectQueuedRun")(function* (
    threadId: ThreadId,
    options?: QueueStartOptions,
  ) {
    if (!(yield* projectionStore.canStartQueuedRun(threadId))) return;
    const recentRuns: ProjectionRecordFilter["recentCommandRuns"] = {
      omitOlderCompletedRuns: true,
      keepRunIds: [options?.failedRunId, options?.endedRunId, options?.queuedRunId].flatMap(
        (runId) => (runId === undefined ? [] : [runId]),
      ),
    };
    let projection = yield* readCommandProjection(threadId, recentRuns);
    if (
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null ||
      // A thread waiting to move, moving or moved starts nothing more here.
      (projection.thread.handoff !== undefined && projection.thread.handoff.state !== "failed") ||
      projection.runs.some(isActiveRun)
    ) {
      return;
    }

    if (yield* cancelStaleQuestionWakes(projection)) {
      projection = yield* readCommandProjection(threadId, recentRuns);
    }
    const deferred = rewindStarts.get(threadId);
    if (
      deferred?.selected &&
      options?.queuedRunId === undefined &&
      projection.runs.some((run) => run.id === deferred.runId && run.status === "queued")
    ) {
      return;
    }
    let storedQueuedRun =
      options?.queuedRunId === undefined
        ? nextQueuedRun(projection)
        : projection.runs.find((run) => run.id === options.queuedRunId && run.status === "queued");
    const readQueuedMessage = (run: OrchestrationV2Run) =>
      projection.messages.find((message) => message.id === run.userMessageId);
    let queuedMessage: OrchestrationV2ConversationMessage | undefined;
    while (storedQueuedRun !== undefined) {
      queuedMessage = readQueuedMessage(storedQueuedRun);
      const wake = queuedPullRequestWatchWake(projection, queuedMessage);
      if (!wake) break;
      if (wake.action === "cancel") {
        yield* writeSystemEvents(
          queuedRunCancellationEvents(projection, storedQueuedRun, yield* DateTime.now),
        );
        projection = yield* readCommandProjection(threadId, recentRuns);
        storedQueuedRun = nextQueuedRun(projection);
        continue;
      }
      const now = yield* DateTime.now;
      yield* writeSystemEvents([
        {
          type: "message.updated",
          threadId,
          runId: storedQueuedRun.id,
          ...(storedQueuedRun.rootNodeId === null ? {} : { nodeId: storedQueuedRun.rootNodeId }),
          providerInstanceId: storedQueuedRun.providerInstanceId,
          occurredAt: now,
          payload: { ...wake.message, updatedAt: now },
        },
      ]);
      const runId = storedQueuedRun.id;
      projection = yield* readCommandProjection(threadId, recentRuns);
      storedQueuedRun = projection.runs.find((run) => run.id === runId);
      if (storedQueuedRun) queuedMessage = readQueuedMessage(storedQueuedRun);
      break;
    }
    if (storedQueuedRun === undefined) return;
    return { projection, storedQueuedRun, queuedMessage };
  });

  const startNextQueuedRunOnce = Effect.fn("Orchestrator.startNextQueuedRun")(
    function* (threadId: ThreadId, options?: QueueStartOptions) {
      const selected = yield* selectQueuedRun(threadId, options);
      if (selected === undefined) return;
      let { projection } = selected;
      const { storedQueuedRun } = selected;
      const modelSelection = queuedRunModelSelection(projection, storedQueuedRun);
      const queuedRun = {
        ...storedQueuedRun,
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
      };
      // A limited provider would fail and consume every waiting message.
      if (
        usageLimitHoldsQueue(
          projection,
          queuedRun.providerInstanceId,
          options?.userStarted === true ? undefined : yield* DateTime.now,
        )
      ) {
        return;
      }
      // Waits without a hold: lowering the thread's mode starts the queue again.
      if (isRuntimeModeAbove(projection.thread.runtimeMode, runtimeModeCeiling?.maxRuntimeMode)) {
        return;
      }
      const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
      const instanceDisabled = instanceDisabledForProject(
        settings,
        projection.thread.projectId,
        queuedRun.providerInstanceId,
      );
      const { endedRunId, hold } = queueStartPolicy(
        projection,
        queuedRun,
        instanceDisabled,
        options,
      );
      if (hold !== null) {
        const { events, wakeLeftUnheld } = holdQueuedRuns(projection, yield* DateTime.now, hold);
        yield* writeSystemEvents(events);
        return wakeLeftUnheld;
      }
      // Move queued ordinals after runs that started while they waited to preserve transcript and checkpoint order.
      // Started runs have prompts; cancelled queued messages do not.
      const newerRunIds = projection.runs
        .filter((run) => run.status !== "queued" && run.ordinal > queuedRun.ordinal)
        .map((run) => run.id);
      const startedAhead =
        newerRunIds.length > 0 &&
        (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message", "notification"],
          turnItemRunIds: newerRunIds,
        })).turnItems.length > 0;
      const ordinal = startedAhead ? nextRunOrdinal(projection) : queuedRun.ordinal;
      const execution = yield* readQueuedExecution(projection, queuedRun, selected.queuedMessage);
      const { commandId, queuedMessage, legacyQueuedTurnItem } = execution;
      const rootNodeId = execution.rootNode.id;
      // A scheduled delivery starts on the thread's current pick, so /goal must suit that provider.
      yield* ensureGoalCommandSupported(
        { commandId, type: "message.dispatch" },
        queuedMessage,
        queuedRun.providerInstanceId,
      );

      const now = yield* DateTime.now;
      const mapQueuedStartError = mapDispatchError({ commandId, type: "message.dispatch" });
      const targetAdapter = yield* providerAdapters
        .get(queuedRun.providerInstanceId)
        .pipe(mapQueuedStartError);
      const freshContext = queuedRun.freshContext === true;
      // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
      const supersededForkTransfer =
        freshContext && queuedMessage.scheduledTaskId === undefined
          ? pendingForkTransferForThread(projection)
          : undefined;
      const activeProviderThread = dispatchProviderThread(
        projection,
        {
          ...queuedMessage,
          manualContinuationOfRunId: queuedRun.manualContinuationOfRunId,
          usageLimitContinuationOfRunId: queuedRun.usageLimitContinuationOfRunId,
        },
        freshContext,
      );
      const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
      // Read at delivery: another instance may have compacted since this run reserved its session.
      const retiredByCompaction = yield* readProviderThreadsRetiredByCompaction(projection);
      // A switch hands over what ran since the target provider last saw this conversation.
      if (
        (activeProviderThread !== undefined &&
          activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId) ||
        projection.thread.modelSelection.instanceId !== queuedRun.providerInstanceId
      ) {
        projection = yield* readCommandProjection(threadId);
      }
      const { selectionChanged, switchPlan, sessionsToDetach, blockedSessionIds, resumeFrom } =
        yield* planTurnSessions({
          projection,
          activeProviderThread,
          modelSelection,
          freshContext,
          source: "queued",
        }).pipe(mapQueuedStartError);
      if (blockedSessionIds.length > 0) {
        yield* Effect.logInfo(
          "Holding the queue: the replaced provider session still runs background work",
          { threadId, runId: queuedRun.id, providerSessionIds: blockedSessionIds },
        );
        yield* writeSystemEvents(holdQueuedRuns(projection, now, "all").events);
        return;
      }
      // An account overlay resumes the same conversation, including its delivered handoffs.
      const queuedProviderThread =
        resumeFrom === undefined
          ? queuedProviderThreadFor({
              projection,
              retiredByCompaction,
              execution,
              activeProviderThread,
              contextBoundary,
              derive: idAllocator.derive,
              driver: targetAdapter.driver,
              now,
            })
          : { ...resumeFrom, providerInstanceId: queuedRun.providerInstanceId };
      const rollback = changesProviderThread(projection.thread, queuedProviderThread)
        ? yield* pendingRollback(projection.thread)
        : undefined;
      if (rollback !== undefined) {
        const start = { runId: queuedRun.id, selected: options?.queuedRunId !== undefined };
        // Wait outside the lock the rewind needs. Even if the wait fails, starting rechecks the outbox.
        yield* threadReactions.run(
          threadId,
          effectOutbox.awaitSettled(rollback.id).pipe(
            Effect.retry({ schedule: Schedule.exponential("100 millis"), times: 3 }),
            Effect.ignore({ log: "Warn" }),
            Effect.andThen((): Effect.Effect<void, unknown> =>
              threadDispatch.withLock(
                threadId,
                Effect.suspend(() => {
                  if (rewindStarts.get(threadId) !== start) return Effect.void;
                  rewindStarts.delete(threadId);
                  return startNextQueuedRun(threadId, options).pipe(Effect.asVoid);
                }),
              ),
            ),
            Effect.catch((cause) =>
              Effect.logWarning("Failed to resume queue after rewind", { threadId, cause }),
            ),
          ),
        );
        rewindStarts.set(threadId, start);
        return;
      }
      const targetCapabilities = yield* targetAdapter.getCapabilities().pipe(mapQueuedStartError);
      const history = yield* readProviderHistory(
        projection,
        queuedProviderThread,
        contextBoundary,
        freshContext,
      );
      const {
        handoff,
        coveredRuns,
        events: handoffEvents,
      } = yield* prepareProviderHandoff({
        projection,
        history,
        target: queuedProviderThread,
        commandId,
        runId: queuedRun.id,
        createdBy: queuedMessage.createdBy,
        now,
        capabilities: targetCapabilities,
        delivery: "queued",
        includeRuns:
          !freshContext &&
          resumeFrom === undefined &&
          ((activeProviderThread !== undefined &&
            activeProviderThread.providerInstanceId !== queuedRun.providerInstanceId) ||
            history.latestHandoffRun?.providerInstanceId !== queuedRun.providerInstanceId),
        inheritedFrom:
          !freshContext &&
          resumeFrom === undefined &&
          activeProviderThread?.providerInstanceId !== queuedRun.providerInstanceId &&
          pendingForkTransferForThread(projection) === undefined
            ? activeProviderThread
            : undefined,
      });
      const legacyImportRecoveryHandoff =
        !history.hasCompletedRun &&
        queuedProviderThread.nativeThreadRef === null &&
        history.legacyImportItems.length > 0
          ? yield* contextHandoffService
              .prepareLegacyImport({
                threadId,
                targetRunId: queuedRun.id,
                toProviderThreadId: queuedProviderThread.id,
                toProviderInstanceId: queuedRun.providerInstanceId,
                items: history.legacyImportItems,
                createdAt: now,
              })
              .pipe(mapQueuedStartError)
          : null;
      const activeHandoff = handoff ?? legacyImportRecoveryHandoff;
      const executionIdentityEvents = yield* prepareQueuedExecution({
        execution,
        thread: projection.thread,
        providerThreadId: queuedProviderThread.id,
        now,
        checkpointService,
        runtimePolicy,
      }).pipe(mapQueuedStartError);
      const providerSessionId =
        (resumeFrom === undefined &&
        queuedProviderThread.providerSessionId !== null &&
        !switchPlan?.releaseProviderSessionIds.includes(queuedProviderThread.providerSessionId)
          ? queuedProviderThread.providerSessionId
          : null) ??
        (yield* providerSessionIdFor({
          capabilities: targetCapabilities,
          providerInstanceId: queuedRun.providerInstanceId,
          threadId,
        }).pipe(mapQueuedStartError));
      const providerThread: OrchestrationV2ProviderThread = {
        ...queuedProviderThread,
        providerSessionId,
        status: queuedProviderThread.status === "error" ? "error" : "not_loaded",
        firstRunOrdinal: queuedProviderThread.firstRunOrdinal ?? ordinal,
        lastRunOrdinal: ordinal,
        handoffIds: appendContextHandoffId(
          appendContextHandoffId(queuedProviderThread.handoffIds, handoff?.id ?? null),
          legacyImportRecoveryHandoff?.id ?? null,
        ),
        updatedAt: now,
      };
      // Resume can clear the hold before the stopped run ends; its Stop marker still makes the drain explicit.
      const queueDelivery =
        endedRunId === undefined ||
        queuedRun.queueHeld === true ||
        (yield* projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: ["run_interrupt_request"],
            turnItemStatuses: ["completed"],
            turnItemRunIds: [endedRunId],
          })
          .pipe(
            Effect.map(({ turnItems }) => turnItems.length > 0),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          ))
          ? "explicit-queue"
          : "automatic-queue";
      const startingRun: OrchestrationV2Run = {
        ...queuedRun,
        providerThreadId: queuedProviderThread.id,
        ordinal,
        status: "starting",
        queuePosition: null,
        startedAt: null,
        contextHandoffId: activeHandoff?.id ?? null,
        ...wakeWorkStartedAt(
          projection,
          {
            createdBy: queuedMessage.createdBy,
            creationSource: queuedMessage.creationSource,
            senderThreadId: queuedMessage.senderThreadId,
            notification: queuedMessage.notification,
            delegatedCompletion: queuedMessage.delegatedCompletion,
            restartContinuationOfRunId: queuedRun.restartContinuationOfRunId,
          },
          queueDelivery,
        ),
      };
      const userTurnItem: OrchestrationV2TurnItem = {
        ...(legacyQueuedTurnItem ??
          userTurnItemFields(
            queuedMessage,
            idAllocator.derive.userTurnItem({ messageId: queuedMessage.id }),
            queuedRun.id,
            rootNodeId,
            ordinal * 100,
          )),
        ...(freshContext ? { freshContext: true } : {}),
        providerThreadId: queuedProviderThread.id,
        inputIntent: "queued_turn",
        status: "completed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        ...(activeHandoff === null ? modelSwitchSince(projection, queuedRun.modelSelection) : {}),
      };
      const divider =
        activeHandoff === null
          ? null
          : handoffTurnItem(idAllocator.derive, activeHandoff, {
              nodeId: rootNodeId,
              ordinal: ordinal * 100 - 1,
              title: handoff === null ? "Imported context" : "Provider handoff",
              coveredRuns,
              modelSelection: queuedRun.modelSelection,
            });
      const detachments = sessionsToDetach.map((session) =>
        planSessionDetach({
          command: { commandId, threadId },
          session,
          now,
          reason: freshContext ? FRESH_CONTEXT_DETACH_REASON : SELECTION_DETACH_REASON,
          disposition:
            resumeFrom === undefined ? undefined : { thread: resumeFrom, runId: queuedRun.id },
        }),
      );
      yield* writeSystemEvents(
        [
          ...(selectionChanged
            ? [
                {
                  type:
                    queuedRun.providerInstanceId === projection.thread.providerInstanceId
                      ? ("thread.model-selection-updated" as const)
                      : ("thread.provider-switched" as const),
                  threadId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: {
                    ...projection.thread,
                    providerInstanceId: queuedRun.providerInstanceId,
                    modelSelection: queuedRun.modelSelection,
                    updatedAt: now,
                  },
                },
              ]
            : []),
          ...handoffEvents,
          ...(legacyImportRecoveryHandoff === null
            ? []
            : [
                {
                  type: "context-handoff.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: legacyImportRecoveryHandoff,
                },
              ]),
          ...(supersededForkTransfer === undefined
            ? []
            : [
                forkTransferSupersededEvent(
                  supersededForkTransfer,
                  queuedRun.id,
                  queuedRun.providerInstanceId,
                  now,
                ),
              ]),
          ...(divider === null
            ? []
            : [
                {
                  type: "turn-item.updated" as const,
                  threadId,
                  runId: queuedRun.id,
                  nodeId: rootNodeId,
                  providerInstanceId: queuedRun.providerInstanceId,
                  occurredAt: now,
                  payload: divider,
                },
              ]),
          ...detachments.map(({ event }) => event),
          ...executionIdentityEvents,
          {
            type: "provider-thread.updated",
            threadId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: providerThread,
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: notificationTurnItem(
              userTurnItem,
              queuedMessage,
              yield* notificationTasks(threadId, queuedMessage, projection.subagents),
            ),
          },
          {
            type: "run.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: rootNodeId,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: startingRun,
          },
        ],
        [
          ...detachments.map(({ effect }) => effect),
          {
            // A restart can return this run to the queue after its previous start effect was cancelled.
            id: `effect:${commandId}:provider-turn.start:${queuedRun.id}:${yield* idAllocator.allocate.event({ threadId, commandId })}`,
            commandId,
            threadId,
            request: { type: "provider-turn.start", runId: queuedRun.id },
          },
        ],
      );
    },
    (effect, threadId, options?) =>
      effect.pipe(
        Effect.catch((cause) => failQueuedRunStart(threadId, cause, options?.queuedRunId)),
      ),
  );

  // A second pass starts the first run exempt from the provider failure hold.
  const startNextQueuedRun = (...args: Parameters<typeof startNextQueuedRunOnce>) =>
    startNextQueuedRunOnce(...args).pipe(
      Effect.flatMap((runLeftUnheld) =>
        runLeftUnheld === true ? startNextQueuedRunOnce(args[0]) : Effect.void,
      ),
    );

  const resumeQueuedRuns = Effect.gen(function* () {
    const threadIds = yield* projectionStore.getRecoveryThreadIds("queued-runs");
    let resumed = 0;
    for (const threadId of threadIds) {
      const resumedThread = yield* Effect.gen(function* () {
        if (!(yield* projectionStore.canStartQueuedRun(threadId))) return false;
        yield* threadDispatch.withLock(threadId, startNextQueuedRun(threadId));
        return true;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to resume queued V2 run after recovery", {
            threadId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );
      if (resumedThread) {
        resumed += 1;
      }
    }
    return resumed;
  }).pipe(
    Effect.mapError(
      (cause) =>
        new OrchestratorDispatchError({
          commandId: CommandId.make("command:system:resume-queued-runs"),
          commandType: "message.dispatch",
          cause,
        }),
    ),
  );

  return { startNextQueuedRun, resumeQueuedRuns };
});

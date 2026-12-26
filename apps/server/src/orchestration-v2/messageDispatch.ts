import { BACKGROUND_WORK_REFUSALS } from "./UserFacingErrors.ts";
import { extendQueuedApproval } from "./pullRequestWatch.ts";
import { expandAssistantCitationsForProvider } from "@liverary/shared/assistantCitations";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@liverary/contracts/chatAttachment";
import type { ThreadId } from "@liverary/contracts";
import { latestExecutedRun } from "@liverary/shared/orchestrationV2ThreadError";
import {
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RunId,
} from "@liverary/contracts";
import { modelSelectionsEqual } from "@liverary/shared/model";
import { ensureWithinTurnInputLimit, type makeMessageDelivery } from "./messageDelivery.ts";
import {
  handoffTurnItem,
  type MessageCommand,
  type DispatchMessage,
  type MessageDispatch,
  pendingProviderThread,
  initialMessageEvents,
  initialMessageRecords,
  userMessageContent,
  userTurnItemFields,
  wakeWorkStartedAt,
} from "./messageDispatchRecords.ts";
import { modelSwitchSince } from "./modelSwitch.ts";
import { contextBoundaryOrdinal } from "./contextBoundary.ts";
import { messageThreadUpdates } from "./messageThreadUpdates.ts";
import {
  FRESH_CONTEXT_DETACH_REASON,
  SELECTION_DETACH_REASON,
  planSessionDetach,
} from "./providerSessionDetach.ts";
import * as PreparedRun from "./preparedRun.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { worktreeSetupPending } from "./runReactions.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CommandPolicyV2, isActiveRun } from "./CommandPolicy.ts";
import { notificationTurnItem } from "@liverary/provider-core/server/notification";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { applyToProjection, ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { type makeCommandRecords } from "./commandRecords.ts";
import { type makeQueuedRunCommands } from "./queuedRunCommands.ts";
import { type makeRunStopCommands } from "./runStopCommands.ts";
import { rootProviderThreadsForProvider } from "./providerHandoff.ts";
import {
  queuedMessagePosition,
  followsCurrentConversation,
  queueTailModelSelection,
} from "./QueuedRunOrder.ts";
import { shiftQueueForSteer } from "./queuedRunEvents.ts";
import {
  OrchestratorDispatchError,
  mapDispatchError,
  mapProviderAdapterError,
} from "./OrchestratorErrors.ts";
import { type makeMessageProjection } from "./messageProjection.ts";
import { type makeMessageSteering } from "./messageSteering.ts";
import {
  type makeMessageContext,
  nextRunOrdinal,
  pendingForkTransferForThread,
  forkTransferSupersededEvent,
  pendingMergeBackTransfersForThread,
  latestContextTransfer,
  dispatchProviderThread,
  askingScheduledSession,
} from "./messageContext.ts";

export const makeMessageDispatch = Effect.fn("Orchestrator.makeMessageDispatch")(function* (
  {
    nextTurnItemOrdinal,
    emit,
  }: Pick<Effect.Success<typeof makeCommandRecords>, "nextTurnItemOrdinal" | "emit">,
  {
    ensureGoalCommandSupported,
    resolveMessageDelivery,
    stopReachedRun,
  }: Pick<
    Effect.Success<ReturnType<typeof makeMessageDelivery>>,
    "ensureGoalCommandSupported" | "resolveMessageDelivery" | "stopReachedRun"
  >,
  {
    readMessageProjection,
    notificationTasks,
    getProjectionWithPendingEvents,
  }: Pick<
    Effect.Success<ReturnType<typeof makeMessageProjection>>,
    "readMessageProjection" | "notificationTasks" | "getProjectionWithPendingEvents"
  >,
  {
    planTurnSessions,
    readProviderHistory,
    providerSessionIdFor,
    readProviderThreadsRetiredByCompaction,
    prepareMessageContext,
  }: Pick<
    Effect.Success<typeof makeMessageContext>,
    | "readProviderThreadsRetiredByCompaction"
    | "planTurnSessions"
    | "readProviderHistory"
    | "providerSessionIdFor"
    | "prepareMessageContext"
  >,
  {
    prepareMessageCheckpoint,
    enqueueTurnStart,
  }: Pick<
    Effect.Success<ReturnType<typeof makeQueuedRunCommands>>,
    "prepareMessageCheckpoint" | "enqueueTurnStart"
  >,
  {
    stopRunForQueuedCommand,
    dispatchSteerIntoRun,
    rewindStarts,
    changesProviderThread,
    ensureProviderCanChange,
  }: {
    rewindStarts: ReadonlyMap<ThreadId, { runId: RunId }>;
    changesProviderThread: (
      thread: OrchestrationV2ThreadProjection["thread"],
      next: OrchestrationV2ThreadProjection["providerThreads"][number],
    ) => boolean;
    ensureProviderCanChange: (
      command: MessageCommand,
      thread: OrchestrationV2ThreadProjection["thread"],
    ) => Effect.Effect<void, OrchestratorDispatchError>;
    readonly stopRunForQueuedCommand: Effect.Success<
      ReturnType<typeof makeRunStopCommands>
    >["stopRunForQueuedCommand"];
    readonly dispatchSteerIntoRun: Effect.Success<
      ReturnType<typeof makeMessageSteering>
    >["dispatchSteerIntoRun"];
  },
) {
  const commandPolicy = yield* CommandPolicyV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const providerAdapters = yield* ProviderAdapterRegistryV2;

  const dispatchQueuedMessage = Effect.fn("Orchestrator.dispatchQueuedMessage")(function* (
    dispatch: MessageDispatch,
    projection: OrchestrationV2ThreadProjection,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    queue: {
      readonly behind: OrchestrationV2Run;
      readonly skipCheckpoint: boolean;
      readonly held: boolean;
      readonly released: ReadonlyArray<OrchestrationV2Run>;
      readonly steerWhenReadyRunId: RunId | undefined;
      readonly stop: { readonly runId: RunId; readonly reason: string } | undefined;
    },
  ) {
    const { command, modelSelection, delegatedCompletion, notification } = dispatch;
    const { behind: queueBehindRun, steerWhenReadyRunId, stop: queuedRunStop } = queue;
    const freshContext = command.freshContext === true;
    const activeProviderThread = dispatchProviderThread(
      projection,
      { ...command, delegatedCompletion, askingProviderThreadId: dispatch.askingProviderThreadId },
      freshContext,
    );
    if (pendingMergeBackTransfersForThread(projection).length > 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has a pending merge-back transfer; queued merge-back consumption is not implemented yet.`,
      });
    }
    if (notification?.source.kind === "monitor" && notification.source.approvalBatch) {
      const combined = extendQueuedApproval(projection, notification.source);
      if (
        combined &&
        expandAssistantCitationsForProvider(combined.text).length <=
          PROVIDER_SEND_TURN_MAX_INPUT_CHARS
      ) {
        const now = yield* DateTime.now;
        yield* emit(
          events,
          command,
        )({
          type: "message.updated",
          threadId: command.threadId,
          ...(combined.runId !== null && { runId: combined.runId }),
          ...(combined.nodeId !== null && { nodeId: combined.nodeId }),
          occurredAt: now,
          payload: { ...combined, updatedAt: now },
        });
        return;
      }
    }
    const queueProviderThread =
      activeProviderThread ??
      projection.providerThreads.find(
        (candidate) => candidate.id === queueBehindRun.providerThreadId,
      );
    if (queueProviderThread === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Active run ${queueBehindRun.id} has no provider thread for queued dispatch.`,
      });
    }
    const now = yield* DateTime.now;
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const targetProviderThread = freshContext
      ? undefined
      : modelSelection.instanceId === queueProviderThread.providerInstanceId
        ? queueProviderThread
        : rootProviderThreadsForProvider(
            projection,
            modelSelection.instanceId,
            yield* readProviderThreadsRetiredByCompaction(projection),
          )[0];
    const queuedAdapter = yield* providerAdapters
      .get(modelSelection.instanceId)
      .pipe(mapDispatchError(command));
    const selectedProviderSession =
      targetProviderThread?.providerSessionId === null ||
      targetProviderThread?.providerSessionId === undefined
        ? undefined
        : projection.providerSessions.find(
            (candidate) => candidate.id === targetProviderThread.providerSessionId,
          );
    const queuedCapabilities =
      selectedProviderSession?.capabilities ??
      (yield* queuedAdapter.getCapabilities().pipe(mapDispatchError(command)));
    yield* mapDispatchError(command)(
      commandPolicy.ensureQueuedMessages({
        commandId: command.commandId,
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        capabilities: queuedCapabilities,
      }),
    );
    const queuedProviderThread =
      // Queue delivery can re-derive this reservation after an upgrade or downgrade.
      targetProviderThread ??
      pendingProviderThread(idAllocator.derive, {
        driver: queuedAdapter.driver,
        nativeThreadId: `pending:${runId}`,
        providerInstanceId: modelSelection.instanceId,
        threadId: command.threadId,
        now,
      });
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const checkpointScope = queue.skipCheckpoint
      ? null
      : yield* prepareMessageCheckpoint(command, projection.thread, modelSelection, {
          runId,
          rootNodeId,
          providerThreadId: queuedProviderThread.id,
          now,
          sessionCwd: selectedProviderSession?.cwd,
        });
    const { position, existingItem } = queuedMessagePosition(projection, command);
    const initial = initialMessageRecords({
      ...dispatch,
      runId,
      attemptId,
      rootNodeId,
      now,
      ordinal,
      providerThreadId: queuedProviderThread.id,
      checkpointScope,
      start: {
        status: "queued",
        ...(command.explicitQueue === true ? { explicitQueue: true as const } : {}),
        ...(steerWhenReadyRunId === undefined ? {} : { steerWhenReadyRunId }),
        ...(queue.held ? { queueHeld: true } : {}),
        queuePosition: queuedRunStop ? 1 : position,
        contextHandoffId: null,
        ...(freshContext ? { freshContext: true } : {}),
      },
    });
    const { run } = initial;
    const emitEvent = emit(events, command);
    if (targetProviderThread === undefined) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: queuedProviderThread,
      });
    }
    yield* emitEvent({
      type: "run.created",
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
      payload: run,
    });
    if (command.steerFollowUpAfterRunOrdinal !== undefined) {
      for (const event of shiftQueueForSteer(projection.runs, position, queue.released, now))
        yield* emitEvent(event);
    }
    if (initial.completedPlan) yield* emitEvent(initial.completedPlan);
    for (const event of initialMessageEvents(initial)) {
      yield* emitEvent(event);
    }
    if (existingItem) {
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: command.threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...existingItem,
          runId,
          nodeId: rootNodeId,
          providerThreadId: queuedProviderThread.id,
          providerTurnId: null,
          inputIntent: "queued_turn",
          status: "pending",
          startedAt: null,
          completedAt: null,
          updatedAt: now,
        },
      });
    }
    if (queuedRunStop !== undefined) {
      return yield* stopRunForQueuedCommand({
        command,
        events,
        effects,
        projection: yield* getProjectionWithPendingEvents(command.threadId, events),
        queuedRunId: runId,
        targetRunId: queuedRunStop.runId,
        reason: queuedRunStop.reason,
        now,
      });
    }
  });

  const dispatchNewMessage = Effect.fn("Orchestrator.dispatchNewMessage")(function* (
    dispatch: MessageDispatch,
    projection: OrchestrationV2ThreadProjection,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    dispatchMode: MessageCommand["dispatchMode"],
  ) {
    const { command, modelSelection, followsThreadSelection, delegatedCompletion } = dispatch;
    const freshContext = command.freshContext === true;
    const activeProviderThread = dispatchProviderThread(
      projection,
      { ...command, delegatedCompletion, askingProviderThreadId: dispatch.askingProviderThreadId },
      freshContext,
    );
    const pendingMergeBackTransfers = pendingMergeBackTransfersForThread(projection);
    // A scheduled fresh run is a side conversation, so it must not drop the fork's context.
    const supersedesForkTransfer = freshContext && command.scheduledTaskId === undefined;
    const pendingForkTransfer = supersedesForkTransfer
      ? undefined
      : pendingForkTransferForThread(projection);
    const pendingMergeBackSourceThreadIds = new Set(
      pendingMergeBackTransfers.map((transfer) => transfer.sourceThreadId),
    );
    if (pendingMergeBackSourceThreadIds.size > 1) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has pending merge-back transfers from multiple forks.`,
      });
    }
    const pendingMergeBackTransfer = latestContextTransfer(pendingMergeBackTransfers);
    const supersededMergeBackTransfers = pendingMergeBackTransfers.filter(
      (transfer) => transfer.id !== pendingMergeBackTransfer?.id,
    );
    const now = yield* DateTime.now;
    if (
      !modelSelectionsEqual(projection.thread.modelSelection, modelSelection) ||
      projection.thread.providerInstanceId !== modelSelection.instanceId
    ) {
      yield* emit(
        events,
        command,
      )({
        type:
          projection.thread.providerInstanceId === modelSelection.instanceId
            ? "thread.model-selection-updated"
            : "thread.provider-switched",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          updatedAt: now,
        },
      });
    }
    if (
      freshContext &&
      (pendingForkTransfer !== undefined || pendingMergeBackTransfer !== undefined)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          pendingMergeBackTransfer !== undefined
            ? "Send a message without /clear to apply the merged context first."
            : "A fresh session can't start while a fork or merge is still being applied.",
      });
    }
    const ordinal = nextRunOrdinal(projection);
    const runId = idAllocator.derive.run({ threadId: command.threadId, ordinal });
    const contextBoundary = freshContext ? ordinal : contextBoundaryOrdinal(projection);
    const { isProviderSwitch, sessionsToDetach, blockedSessionIds, resumeFrom } =
      yield* planTurnSessions({
        projection,
        activeProviderThread,
        modelSelection,
        freshContext,
        source: command.scheduledTaskId === undefined ? "direct" : "scheduled",
      }).pipe(mapDispatchError(command));
    if (blockedSessionIds.length > 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: freshContext
          ? BACKGROUND_WORK_REFUSALS.freshSession
          : BACKGROUND_WORK_REFUSALS.providerSwitch,
      });
    }
    const canResumeAcrossInstances = resumeFrom !== undefined;

    const targetProviderThread =
      isProviderSwitch && !canResumeAcrossInstances
        ? rootProviderThreadsForProvider(
            projection,
            modelSelection.instanceId,
            yield* readProviderThreadsRetiredByCompaction(projection),
          )[0]
        : activeProviderThread;
    const requiresFullProviderSwitchContext =
      isProviderSwitch && pendingMergeBackTransfer !== undefined;
    const history = yield* readProviderHistory(
      projection,
      requiresFullProviderSwitchContext ? undefined : targetProviderThread,
      contextBoundary,
      freshContext,
    );
    const needsHandoff =
      pendingForkTransfer !== undefined ||
      pendingMergeBackTransfer !== undefined ||
      history.nativeItems.length > 0 ||
      (isProviderSwitch && !freshContext);
    const previous = freshContext ? undefined : targetProviderThread;
    const mapAdapterError = mapProviderAdapterError(command.commandId, modelSelection.instanceId);
    const adapter = yield* providerAdapters.get(modelSelection.instanceId).pipe(mapAdapterError);
    let providerSessionId = canResumeAcrossInstances ? undefined : previous?.providerSessionId;
    let capabilities: OrchestrationV2ProviderCapabilities | undefined;
    if (providerSessionId == null) {
      capabilities = yield* adapter.getCapabilities().pipe(mapDispatchError(command));
      providerSessionId = yield* providerSessionIdFor({
        capabilities,
        providerInstanceId: modelSelection.instanceId,
        threadId: command.threadId,
      }).pipe(mapDispatchError(command));
    } else if (needsHandoff) {
      capabilities = yield* adapter.getCapabilities().pipe(mapAdapterError);
    }
    const providerThread =
      previous === undefined
        ? pendingProviderThread(idAllocator.derive, {
            driver: adapter.driver,
            nativeThreadId: `pending:${runId}`,
            threadId: command.threadId,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            ordinal,
            now,
          })
        : {
            ...previous,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            lastRunOrdinal: ordinal,
            updatedAt: now,
          };
    if (changesProviderThread(projection.thread, providerThread))
      yield* ensureProviderCanChange(command, projection.thread);
    const providerThreadId = providerThread.id;
    const context = yield* prepareMessageContext({
      command,
      projection,
      providerThread,
      runId,
      now,
      history,
      capabilities: needsHandoff ? capabilities : undefined,
      includeRuns: isProviderSwitch && !canResumeAcrossInstances,
      activeProviderThread,
      hasNativeHistory:
        activeProviderThread !== undefined && activeProviderThread.nativeThreadRef !== null,
      pendingFork: pendingForkTransfer,
      pendingMerge: pendingMergeBackTransfer,
      supersededMerges: supersededMergeBackTransfers,
    });
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const deferred = dispatchMode.type === "defer_start" ? dispatchMode : undefined;
    const checkpointScope = deferred
      ? null
      : yield* prepareMessageCheckpoint(command, projection.thread, modelSelection, {
          runId,
          rootNodeId,
          providerThreadId,
          now,
          sessionCwd: needsHandoff
            ? projection.providerSessions.find((session) => session.id === providerSessionId)?.cwd
            : undefined,
        });
    const initial = initialMessageRecords({
      ...dispatch,
      runId,
      attemptId,
      rootNodeId,
      now,
      ordinal,
      providerThreadId,
      checkpointScope,
      followsThreadSelection: !needsHandoff && followsThreadSelection,
      start: {
        status: deferred ? "preparing" : "starting",
        queuePosition: null,
        contextHandoffId: context.contextHandoffId,
        ...(deferred?.workspaceStrategy !== undefined
          ? { workspacePreparation: deferred.workspaceStrategy }
          : {}),
        ...wakeWorkStartedAt(projection, command),
        ...(freshContext ? { freshContext: true } : {}),
      },
    });
    const { run, message } = initial;
    const itemOrdinal = needsHandoff ? ordinal * 100 : yield* nextTurnItemOrdinal(projection);
    const turnItem: OrchestrationV2TurnItem = {
      ...userTurnItemFields(
        message,
        idAllocator.derive.userTurnItem({ messageId: command.messageId }),
        runId,
        rootNodeId,
        itemOrdinal,
      ),
      providerThreadId,
      status: "completed",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      inputIntent: "turn_start",
      ...(freshContext ? { freshContext: true } : {}),
      ...(run.contextHandoffId === null
        ? modelSwitchSince(projection, modelSelection, context.sourceSelection)
        : {}),
    };
    const divider =
      context.divider === null
        ? null
        : handoffTurnItem(idAllocator.derive, context.divider.handoff, {
            nodeId: rootNodeId,
            ordinal: itemOrdinal - 1,
            title: context.divider.title,
            coveredRuns: context.divider.coveredRuns,
            modelSelection,
          });
    const emitEvent = emit(events, command);
    for (const event of context.events) yield* emitEvent(event);
    const scope = {
      threadId: command.threadId,
      runId,
      nodeId: rootNodeId,
      providerInstanceId: modelSelection.instanceId,
      occurredAt: now,
    };
    yield* emitEvent({ ...scope, type: "run.created", payload: run });
    if (initial.completedPlan) yield* emitEvent(initial.completedPlan);
    const supersededFork = supersedesForkTransfer
      ? pendingForkTransferForThread(projection)
      : undefined;
    if (supersededFork) {
      yield* emitEvent(
        forkTransferSupersededEvent(supersededFork, runId, modelSelection.instanceId, now),
      );
    }
    for (const event of initialMessageEvents(initial, divider)) yield* emitEvent(event);
    yield* emitEvent({
      ...scope,
      type: "turn-item.updated",
      payload: notificationTurnItem(
        turnItem,
        message,
        yield* notificationTasks(command.threadId, message, projection.subagents),
      ),
    });
    if (deferred) {
      yield* emitEvent({
        ...scope,
        type: "turn-item.updated",
        payload: PreparedRun.preparationItem({
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: adapter.driver,
            nativeItemId: `workspace-preparation:${runId}`,
          }),
          threadId: command.threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          ordinal: itemOrdinal + 1,
          now,
        }),
      });
    }
    if (context.consumedFork) yield* emitEvent(context.consumedFork);

    const detachDetail = freshContext
      ? FRESH_CONTEXT_DETACH_REASON
      : canResumeAcrossInstances
        ? "Provider account changed; continuing the native thread."
        : SELECTION_DETACH_REASON;
    for (const session of sessionsToDetach) {
      if (freshContext && session.id === providerSessionId) continue;
      const { event, effect } = planSessionDetach({
        command,
        session,
        now,
        reason: detachDetail,
        disposition: resumeFrom === undefined ? undefined : { thread: resumeFrom, runId },
      });
      yield* emitEvent(event);
      yield* Ref.update(effects, (existing) => [...existing, effect]);
    }
    if (!deferred) yield* enqueueTurnStart(effects, command, runId);
  });

  const dispatchMessage: DispatchMessage = Effect.fn("Orchestrator.dispatchMessage")(function* (
    command: MessageCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    options?: {
      readonly preserveQueueHold: boolean;
      readonly askingProviderThreadId?: MessageDispatch["askingProviderThreadId"];
    },
  ) {
    yield* ensureWithinTurnInputLimit(command, command.text);
    let projection = yield* readMessageProjection(command, events);
    if (!projection) return;

    const updates = yield* messageThreadUpdates(projectionStore, command, projection);
    const emitEvent = emit(events, command);
    for (const event of updates.events)
      projection = applyToProjection(projection, yield* emitEvent(event));
    const { titleEffect } = updates;
    if (titleEffect) yield* Ref.update(effects, (pending) => [...pending, titleEffect]);

    let modelSelection = command.modelSelection ?? projection.thread.modelSelection;
    const askedOn =
      options?.askingProviderThreadId ??
      (command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.messages.find((message) => message.id === command.messageId)
            ?.askingProviderThreadId);
    const askingProviderThreadId = askingScheduledSession(projection, askedOn)?.id;
    const {
      dispatchMode: resolvedMode,
      queuedRunStop,
      steerWhenReadyRunId,
      delegatedCompletion,
      notification,
      dispatchText,
      outputSchema,
      sourcePlan,
    } = yield* resolveMessageDelivery(command, projection, modelSelection);
    const dispatchMode =
      resolvedMode.type === "steer_active" &&
      askingProviderThreadId !== undefined &&
      projection.runs.find((run) => run.id === resolvedMode.targetRunId)?.providerThreadId !==
        askingProviderThreadId
        ? { type: "queue_after_active" as const }
        : resolvedMode;
    if (dispatchMode.type === "steer_active" || dispatchMode.type === "restart_active") {
      yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
      yield* dispatchSteerIntoRun({
        command,
        events,
        effects,
        projection,
        modelSelection:
          delegatedCompletion === undefined && notification === undefined
            ? modelSelection
            : (projection.runs.find((run) => run.id === dispatchMode.targetRunId)?.modelSelection ??
              modelSelection),
        targetRunId: dispatchMode.targetRunId,
        message: userMessageContent({
          askingProviderThreadId,
          command,
          text: dispatchText,
          notification,
          delegatedCompletion,
        }),
        forceRestart: dispatchMode.type === "restart_active",
      });
      return;
    }

    const activeRun = projection.runs.find(isActiveRun);
    // Messages after failed or stopped worktree setup must wait for a worktree,
    // rather than start in the project checkout.
    const latestRun = latestExecutedRun(projection.runs);
    const worktreeMissingRun =
      activeRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (latestRun?.status === "failed" || latestRun?.status === "interrupted") &&
      latestRun.startedAt === null &&
      latestRun.workspacePreparation?.type === "worktree" &&
      projection.thread.worktreePath === null
        ? latestRun
        : undefined;
    // A launch without a message prepares its worktree with no run to queue behind; a message
    // now would start in the project checkout and lose its turn when the worktree is bound, or
    // start in the bound worktree before its blocking setup script finishes.
    if (
      activeRun === undefined &&
      worktreeMissingRun === undefined &&
      (dispatchMode.type === "queue_after_active" || dispatchMode.type === "start_immediately") &&
      (yield* worktreeSetupTracker.workspaceIsHeld(command.threadId))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} is still preparing its worktree. Send the message once its worktree is set up.`,
      });
    }
    // A steer whose run already ended still keeps its place in the queue.
    const steerFollowUpSource =
      command.steerFollowUpOfRunId === undefined
        ? undefined
        : projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
    const rewind = rewindStarts.get(command.threadId);
    const rewindRun =
      rewind === undefined || command.restartContinuationOfRunId !== undefined
        ? undefined
        : projection.runs.find((run) => run.id === rewind.runId && run.status === "queued");
    const queueBehindRun = activeRun ?? worktreeMissingRun ?? steerFollowUpSource ?? rewindRun;
    const incomingMessage = { ...command, delegatedCompletion };
    const followsQueue =
      queueBehindRun !== undefined &&
      command.modelSelection === undefined &&
      !followsCurrentConversation(incomingMessage) &&
      !isBufferedProviderNotification(incomingMessage);
    const followsThreadSelection =
      followsQueue ||
      (command.modelSelection === undefined && command.scheduledTaskId !== undefined);
    // A declined steer keeps the thread's pick. A command stopping a run precedes the queue.
    if (
      followsQueue &&
      queueBehindRun !== steerFollowUpSource &&
      steerWhenReadyRunId === undefined &&
      queuedRunStop === undefined
    ) {
      const tail = queueTailModelSelection(projection);
      // A queued run can name an instance removed from settings since; it fails when it starts.
      modelSelection = (yield* providerAdapters.list()).includes(tail.instanceId)
        ? tail
        : projection.thread.modelSelection;
    }
    yield* ensureGoalCommandSupported(command, command, modelSelection.instanceId);
    // Client messages resume held queues; server continuations and scheduled tasks do not.
    // Provider failure or usage limits re-hold the queue.
    const worktreeSetupUnresolved = worktreeSetupPending(projection);
    const sentByUserFromClient =
      command.steerFollowUpOfRunId === undefined &&
      command.createdBy === "user" &&
      (command.creationSource === "web" || command.creationSource === "mobile") &&
      command.scheduledTaskId === undefined;
    const heldRunsToRelease =
      sentByUserFromClient && !options?.preserveQueueHold && !worktreeSetupUnresolved
        ? projection.runs.filter((run) => run.status === "queued" && run.queueHeld === true)
        : [];
    if (heldRunsToRelease.length > 0) {
      const releasedAt = yield* DateTime.now;
      for (const held of heldRunsToRelease) {
        yield* emitEvent({
          type: "run.updated",
          threadId: command.threadId,
          runId: held.id,
          providerInstanceId: held.providerInstanceId,
          occurredAt: releasedAt,
          payload: { ...held, queueHeld: false },
        });
      }
    }
    // Ordinary steers follow their target. A delegated wake belongs to the task that
    // spawned the work, which delegatedTaskRuns traces through its delivery message.
    const taskSourceRunId =
      command.restartContinuationOfRunId ??
      (command.delegatedCompletion === undefined ? command.steerFollowUpOfRunId : undefined);
    const continuedTaskId = projection.runs.find((run) =>
      taskSourceRunId === undefined
        ? command.senderThreadId === command.threadId && isActiveRun(run)
        : run.id === taskSourceRunId,
    )?.delegatedTaskId;
    const dispatch = {
      askingProviderThreadId,
      command,
      modelSelection,
      text: dispatchText,
      notification,
      delegatedCompletion,
      continuedTaskId,
      outputSchema,
      sourcePlan,
      followsThreadSelection,
    };
    if (!queueBehindRun)
      return yield* dispatchNewMessage(dispatch, projection, events, effects, dispatchMode);

    const queueIsHeld = projection.runs.some(
      (candidate) => candidate.status === "queued" && candidate.queueHeld === true,
    );
    // Buffered wakes need a Liverary run for output the CLI already started producing.
    // Stop still holds wakes that arrive before the active run settles.
    const skipsInheritedHold =
      !worktreeSetupUnresolved &&
      activeRun !== undefined &&
      queueIsHeld &&
      ((sentByUserFromClient && options?.preserveQueueHold) ||
        (command.createdBy === "agent" && command.creationSource === "provider")) &&
      !(yield* stopReachedRun(command, command.threadId, activeRun.id));
    // A cancelled run may have read a steer, so only the user can release that follow-up.
    const held =
      worktreeMissingRun !== undefined ||
      steerFollowUpSource?.status === "cancelled" ||
      (heldRunsToRelease.length === 0 &&
        queueIsHeld &&
        !skipsInheritedHold &&
        queuedRunStop?.skipsHeldQueue !== true);
    return yield* dispatchQueuedMessage(dispatch, projection, events, effects, {
      behind: queueBehindRun,
      skipCheckpoint: queueBehindRun.status === "preparing" || worktreeMissingRun !== undefined,
      held,
      released: heldRunsToRelease,
      steerWhenReadyRunId,
      stop: queuedRunStop,
    });
  });

  return dispatchMessage;
});

import { type OrchestrationV2ProviderTurn } from "@liverary/contracts";
import * as Cause from "effect/Cause";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import type {
  OrchestrationV2ThreadLinkMetadata,
  OrchestrationV2SearchThreadInput,
  OrchestrationV2SearchThreadResult,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
} from "@liverary/contracts";

import {
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  type NodeId,
  ORCHESTRATION_V2_ACTIVE_RUN_STATUSES as ACTIVE_RUN_STATUSES,
  OrchestrationV2Command,
  type OrchestrationV2LimitRecoveryUpdate,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@liverary/contracts";
import * as KeyedLock from "@liverary/shared/KeyedLock";

import { makeMessageDelivery } from "./messageDelivery.ts";

import { refuseMovedThread } from "./threadMutationGuards.ts";
import { makeThreadMutationPlanner } from "./threadMutationPlan.ts";
export { threadHasUnfinishedWork } from "./threadMutationGuards.ts";

import { prepareAutomaticSettlement } from "./threadMutationGuards.ts";

import { planRequestCard } from "./requestCards.ts";

import { makeDelegatedTaskReader } from "./delegatedTaskRecords.ts";

import {
  commandThreadId,
  commandReceiptError,
  recordNoOp,
  rejectCommand,
} from "./dispatchReceipts.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { isUnreadSteer, makeRunReactions, makeRunCapture } from "./runReactions.ts";

import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as Stream from "effect/Stream";

import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";

import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { CommandPolicyV2, isActiveRun } from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import { ContextHandoffServiceV2 } from "./ContextHandoffService.ts";

import { latestRestartContinuation } from "./RestartBackgroundNote.ts";

import { EventSinkV2 } from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { withCommandMetrics } from "../observability/Metrics.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { DispatchModeLimit, type RuntimeModeCeiling } from "./DispatchModeLimit.ts";
import {
  ProjectionStoreV2,
  type ProjectionRecordField,
  type ProjectionTimelinePage,
  type ProjectionTimelinePageOptions,
  type ProjectionRecordFilter,
  type ProjectionRecords,
  type ProjectionCheckpointContext,
  type OlderSettledThreadsListing,
  type ActiveShellIndexEntry,
  type ActiveThreadListEntry,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";

import * as ProjectStore from "./ProjectStore.ts";
import { withoutGuestAttribution } from "./guestMessages.ts";
import { makeCommandRecords } from "./commandRecords.ts";
import { makeDelegatedCompletionDelivery } from "./DelegatedCompletionDelivery.ts";
import { makeChildThreadCommands } from "./childThreadCommands.ts";
import { makeQueuedRunCommands } from "./queuedRunCommands.ts";
import { makeRuntimeRequestCommands, makeRequestCleanup } from "./runtimeRequestCommands.ts";
import { makeMessageProjection } from "./messageProjection.ts";
import { makeMessageContext } from "./messageContext.ts";
import { makeMessageDispatch } from "./messageDispatch.ts";
import { makeMessageSteering } from "./messageSteering.ts";
import { makeQueuedRunStarter } from "./queuedRunStarter.ts";
import { makeThreadMutationCommands } from "./threadMutationCommands.ts";
import {
  makeRunStopCommands,
  type RunInterruptCommand,
  delegatedTasksStopEffect,
  isPendingRestartContinuation,
} from "./runStopCommands.ts";
import { makeDispatchModeGuards } from "./dispatchModeGuards.ts";
import { makeThreadLifecycleCommands } from "./threadLifecycleCommands.ts";
import { makeThreadForkCommands } from "./threadForkCommands.ts";
import { makeCheckpointRollbackCommands } from "./checkpointRollbackCommands.ts";
import { makeThreadHandoffCommands } from "./threadHandoffCommands.ts";
import { mayStartSubagentFollowup, makeSubagentFollowupRecorder } from "./subagentFollowup.ts";
import { isUnobservedAcknowledgement, makeDelegatedTaskCommands } from "./delegatedTaskCommands.ts";
import { makeDelegatedTaskLifecycle } from "./delegatedTaskLifecycle.ts";
import { makeDelegatedTaskRecovery } from "./delegatedTaskRecovery.ts";
import { makeRunSettlement } from "./runSettlement.ts";

import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";

import { RuntimePolicyV2 } from "./RuntimePolicy.ts";

import { ThreadForkServiceV2 } from "./ThreadForkService.ts";
import { makeThreadDeletion } from "./ThreadDeletion.ts";

import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorDispatchError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorV2Error,
  mapDispatchError,
} from "./OrchestratorErrors.ts";
export {
  OrchestratorSteerBlockedByQuestionError,
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadMovedError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorV2Error,
} from "./OrchestratorErrors.ts";

type DispatchCommand =
  | Exclude<OrchestrationV2ServerCommand, { readonly type: "run.interrupt" }>
  | RunInterruptCommand;

export interface OrchestratorV2DispatchResult {
  readonly sequence: number;
  readonly storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>;
  /** The command id was already accepted; callers can resume its existing result. */
  readonly replayed?: true;
}

export interface OrchestratorV2Shape {
  readonly resumeQueuedRuns: Effect.Effect<number, OrchestratorV2Error>;
  readonly recoverDelegatedTasks: Effect.Effect<void>;
  readonly recoverDelegatedTask: (
    threadId: ThreadId,
    options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
  ) => Effect.Effect<void, OrchestratorProjectionError>;
  /** Commits cancellation with the child's Stop after descendants accept stopping. */
  readonly cancelDelegatedTask: <E, R>(input: {
    readonly parentThreadId: ThreadId;
    readonly taskId: NodeId;
    readonly command: Extract<OrchestrationV2ServerCommand, { readonly type: "thread.stop" }>;
    readonly stopDescendants: (
      dispatch: OrchestratorV2Shape["dispatch"],
    ) => Effect.Effect<void, E, R>;
  }) => Effect.Effect<void, E | OrchestratorV2Error, R>;
  readonly delegatedTaskResultPending: (
    childThreadId: ThreadId,
    taskId?: NodeId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly interruptRunFollowingRestart: (
    command: Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }>,
  ) => Effect.Effect<
    { readonly run: OrchestrationV2Run; readonly dispatch?: OrchestratorV2DispatchResult },
    OrchestratorV2Error
  >;
  readonly restartContinuationPending: (run: OrchestrationV2Run) => Effect.Effect<boolean>;
  /** Declined continuations emit no thread event; this still wakes waiters. */
  readonly awaitRestartContinuation: (run: OrchestrationV2Run) => Effect.Effect<void>;
  readonly dispatch: (
    command: DispatchCommand,
  ) => Effect.Effect<OrchestratorV2DispatchResult, OrchestratorV2Error>;
  readonly autoArmLimitRecovery: (input: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly limitRecovery: OrchestrationV2LimitRecoveryUpdate;
  }) => Effect.Effect<void, OrchestratorV2Error>;
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, OrchestratorV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, OrchestratorV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, OrchestratorProjectionError>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    OrchestratorV2Error
  >;
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, OrchestratorV2Error>;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, OrchestratorV2Error>;
  readonly getWorkspaceMoveBlocker: (
    records: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  ) => Effect.Effect<"unfinished-work" | "checkpoint-capture" | null, OrchestratorProjectionError>;
  readonly hasUnsettledCheckpointCapture: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly hasUnreadSteer: (
    threadId: ThreadId,
    messageId: MessageId,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Wait for all in-flight steers, or one message and the checkpoint blocking its requeue. */
  readonly awaitActiveSteerDelivery: (
    threadId: ThreadId,
    delivery?: { readonly messageId: MessageId; readonly runId: RunId },
  ) => Effect.Effect<void>;
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, OrchestratorV2Error>;
  readonly findAppOwnedTaskThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, OrchestratorV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, OrchestratorV2Error>;
  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    OrchestratorV2Error
  >;
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: Parameters<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>[1],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getThreadSnapshotWindow"]>>,
    OrchestratorV2Error
  >;
  readonly getPullRequestSnapshot: (
    options: Parameters<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>[0],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getPullRequestSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
    options?: Parameters<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>[1],
  ) => Effect.Effect<
    Effect.Success<ReturnType<ProjectionStoreV2["Service"]["getAgentAwarenessSnapshot"]>>,
    OrchestratorV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    OrchestratorV2Error
  >;
  readonly countThreads: () => Effect.Effect<number, OrchestratorV2Error>;
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    OrchestratorV2Error
  >;
  readonly listActiveThreads: (
    projectId?: ProjectId,
    liveCandidatesOnly?: boolean,
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, OrchestratorV2Error>;
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, OrchestratorV2Error>,
    OrchestratorV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, OrchestratorV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, OrchestratorV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, OrchestratorV2Error>;
  readonly getThreadEventSequence: (
    threadId: ThreadId,
  ) => Effect.Effect<number, OrchestratorV2Error>;
  readonly streamStoredEvents: Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  /** Events arrive projected for the wire and shared by every subscriber; never mutate them. */
  readonly streamStoredEventsFrom: (input?: {
    readonly threadId?: ThreadId;
    readonly afterSequence?: number;
    readonly throughSequence?: number;
    readonly eventType?: OrchestrationV2DomainEvent["type"];
  }) => Stream.Stream<OrchestrationV2StoredEvent, OrchestratorV2Error>;
  readonly streamDomainEvents: Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
  /** Unbounded like `streamDomainEvents`, replaying from `afterSequence` first. */
  readonly streamDomainEventsFrom: (
    afterSequence: number,
  ) => Stream.Stream<OrchestrationV2DomainEvent, OrchestratorV2Error>;
}

export class OrchestratorV2 extends Context.Service<OrchestratorV2, OrchestratorV2Shape>()(
  "liverary-server/orchestration-v2/Orchestrator/OrchestratorV2",
) {}

export { QUEUED_TURN_START_GRACE_MS } from "./threadMutationGuards.ts";
// A workspace change detaches the session, which can settle the calling run at once. Queuing its
// follow-up in a later command would let a delegated task report its result before that exists.
function metadataUpdateContinuation(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.metadata.update" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  const continuation = command.continuation;
  if (continuation === undefined) return;
  return {
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    messageId: continuation.messageId,
    attachments: [],
    dispatchMode: { type: "queue_after_active" },
    createdBy: "agent",
    ...("text" in continuation
      ? { text: continuation.text, creationSource: "mcp" as const }
      : {
          text: "Handoff succeeded. You're in the new worktree. If work remains, continue here. Otherwise, confirm the move and stop.",
          creationSource: "server" as const,
          senderThreadId: command.threadId,
          notification: {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "Resumed thread",
            sourceRunId: continuation.resumeRunId,
          },
        }),
  };
}

// A later command for the first message would leave the new thread committed with no run,
// and every client would show it idle until that command landed.
function threadCreateInitialMessage(
  command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
): Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }> | undefined {
  if (command.initialMessage === undefined) return undefined;
  const { workspaceStrategy, ...message } = command.initialMessage;
  return {
    ...message,
    type: "message.dispatch",
    commandId: command.commandId,
    threadId: command.threadId,
    modelSelection: command.modelSelection,
    dispatchMode:
      workspaceStrategy === undefined
        ? { type: "start_immediately" }
        : { type: "defer_start", workspaceStrategy },
    createdBy: command.createdBy,
    creationSource: command.creationSource,
  };
}

const makeOrchestrator = Effect.fn("orchestrationV2.Orchestrator.layer")(function* () {
  const eventSink = yield* EventSinkV2;
  const commandReceipts = yield* CommandReceiptStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
  const commandRecords = yield* makeCommandRecords;
  const { emit, findThread, loadProjectionForCommand, makeSystemEvent, writeSystemEvents } =
    commandRecords;
  const runSettlement = yield* makeRunSettlement(commandRecords);
  const { dispatchBackgroundWorkSettle, dispatchInterruptUnresponsive } = runSettlement;

  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // Usage snapshots repeat the running turn. Once the queue is empty, only parking
  // another steer under the thread lock can give this attempt something to deliver.
  const checkedSteers = new Map<
    ThreadId,
    NonNullable<OrchestrationV2ProviderTurn["runAttemptId"]>
  >();
  const messageIntake = yield* KeyedLock.make<ThreadId>();
  const nativeImportLocks = yield* KeyedLock.make<ProviderThreadId>();
  // Read once: the policy is fixed for the server's life, and dispatch takes it as an input.
  const { managedPolicy } = serverSettings;
  const runtimeModeCeiling: RuntimeModeCeiling | undefined =
    managedPolicy?.limits?.maxRuntimeMode === undefined
      ? undefined
      : {
          organization: managedPolicy.organization,
          maxRuntimeMode: managedPolicy.limits.maxRuntimeMode,
        };
  const modeGuards = makeDispatchModeGuards(commandRecords, runtimeModeCeiling);
  const { refuseAboveDispatchModeLimit, refuseAboveRuntimeModeCeiling } = modeGuards;
  const {
    dispatchThreadCreate,
    dispatchThreadVisit,
    dispatchThreadProjectAdoptFolder,
    dispatchProviderSessionDetach,
    nativeImportProviderThreadId,
  } = yield* makeThreadLifecycleCommands(commandRecords);
  const { dispatchThreadFork, dispatchThreadMergeBack } = yield* makeThreadForkCommands(
    commandRecords,
    modeGuards,
  );
  const { dispatchCheckpointRollback, dispatchCheckpointRollbackFail } =
    yield* makeCheckpointRollbackCommands(commandRecords);
  const { dispatchThreadLinkOriginAdopt, dispatchThreadHandoffUpdate } =
    yield* makeThreadHandoffCommands(commandRecords);
  const recordSubagentFollowup = yield* makeSubagentFollowupRecorder(commandRecords);

  const messageDelivery = yield* makeMessageDelivery(runtimeModeCeiling);
  const { stopReachedRun } = messageDelivery;

  const delegatedDelivery = yield* makeDelegatedCompletionDelivery(commandRecords);
  const {
    planDelegatedCompletionDelivery,
    offerDelegatedCompletionDeliveries,
    acceptDelegatedCompletionDelivery,
    finalizeDelegatedCompletionDelivery,
    reopenUnreadDelegatedSteers,
    dispatchNotificationAccepted,
  } = delegatedDelivery;

  const { liveSideChatIds, liveDeletionCascadeIds, planDeletionCascade } = makeThreadDeletion(
    projectionStore,
    idAllocator,
  );

  const delegatedReader = makeDelegatedTaskReader(projectionStore);
  const { appOwnedSubagentParentThreadId, readDelegatedCompletionPlanRecords, readIdleOrphans } =
    delegatedReader;
  const {
    dispatchRemoteDelegatedTaskRequest,
    dispatchRemoteDelegatedTaskComplete,
    dispatchRemoteDelegatedTaskStart,
    dispatchRemoteDelegatedTaskStop,
    dispatchDelegatedTaskWakePolicy,
    dispatchDelegatedTaskCompletionDeliveryResolution,
    disposeDelegatedCompletionCohort,
  } = yield* makeDelegatedTaskCommands(commandRecords, {
    stopReachedRun,
    readDelegatedCompletionPlanRecords,
    planDelegatedCompletionDelivery,
  });

  const requestCleanup = yield* makeRequestCleanup(commandRecords);
  const queuedRuns = yield* makeQueuedRunCommands(
    commandRecords,
    messageDelivery,
    disposeDelegatedCompletionCohort,
  );
  const {
    dispatchQueuedRunCancel,
    dispatchQueuedRunReorder,
    dispatchRunOutputSubmit,
    dispatchQueueResume,
    dispatchQueuedRunEdit,
    dispatchPreparedRun,
  } = queuedRuns;
  const {
    dispatchRunInterrupt,
    dispatchSubagentStop,
    dispatchThreadStop,
    markStoppedRun,
    stopRunForQueuedCommand,
    cancelIdleOrphans,
    getRestartContinuation,
    awaitsRestartContinuation,
    restartBlocksAutoSettlement,
    readContinuationStartRetry,
    childAwaitsFollowUp,
  } = yield* makeRunStopCommands(commandRecords, runSettlement, requestCleanup, queuedRuns, {
    stopReachedRun,
    readIdleOrphans,
    disposeDelegatedCompletionCohort,
  });

  const runCapture = yield* makeRunCapture;
  const { awaitLatestRunCapture, awaitsCheckpointCapture } = runCapture;
  const messageProjection = yield* makeMessageProjection(
    commandRecords,
    messageDelivery,
    runCapture,
  );
  const { getProjectionWithPendingEvents, notificationTasks } = messageProjection;
  const messageContext = yield* makeMessageContext;
  const { sessionHasBackgroundWork } = messageContext;
  const { startNextQueuedRun, resumeQueuedRuns } = yield* makeQueuedRunStarter(
    commandRecords,
    messageDelivery,
    messageProjection,
    messageContext,
    runtimeModeCeiling,
  );
  const { dispatchSteerIntoRun, dispatchQueuedMessagePromoteToSteer } = yield* makeMessageSteering(
    commandRecords,
    messageDelivery,
    messageContext,
    {
      notificationTasks,
      refuseAboveDispatchModeLimit,
      acceptDelegatedCompletionDelivery,
      dismissPendingSecretRequests: requestCleanup.dismissPendingSecretRequests,
      stopRunForQueuedCommand,
    },
  );
  const dispatchMessage = yield* makeMessageDispatch(
    commandRecords,
    messageDelivery,
    messageProjection,
    messageContext,
    queuedRuns,
    { stopRunForQueuedCommand, dispatchSteerIntoRun },
  );
  const { dispatchDelegatedTaskRequest, dispatchCreatedThreadRecord } =
    yield* makeChildThreadCommands(commandRecords, {
      dispatchMessage,
      stopReachedRun,
      getProjectionWithPendingEvents,
    });
  const runtimeRequests = yield* makeRuntimeRequestCommands(commandRecords, {
    refuseAboveDispatchModeLimit,
    recordSubagentFollowup,
    dispatchMessage,
  });
  const {
    dispatchRuntimeRequestRespond,
    dispatchRuntimeRequestDeliveryFail,
    dispatchThreadUserInputDismiss,
  } = runtimeRequests;

  const { prepareThreadMutation, getWorkspaceMoveBlocker, hasUnsettledCheckpointCapture } =
    yield* makeThreadMutationPlanner(commandRecords, sessionHasBackgroundWork);
  const { dispatchPullRequestWatchSync, dispatchThreadMutation } =
    yield* makeThreadMutationCommands(commandRecords, {
      prepareThreadMutation,
      dispatchMessage,
      dispatchRuntimeRequestRespond,
      dispatchQueuedRunCancel,
      closePendingLinkRequests: requestCleanup.closePendingLinkRequests,
    });

  // Workspace binding needs the thread lock, so wait outside it before starting in the new worktree.
  const awaitLaunchWorktree = Effect.fn("Orchestrator.awaitLaunchWorktree")(
    function* (threadId: ThreadId) {
      if (!(yield* worktreeSetupTracker.workspaceIsHeld(threadId))) return;
      const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runStatuses: ACTIVE_RUN_STATUSES,
      });
      if (thread.worktreePath !== null || runs.some(isActiveRun)) return;
      yield* worktreeSetupTracker.awaitWorkspaceRelease(threadId);
    },
    (effect) => Effect.ignore(effect),
  );

  const ensureLaunchWorktree = Effect.fn("Orchestrator.ensureLaunchWorktree")(function* (
    command: Extract<DispatchCommand, { readonly type: "message.dispatch" }>,
  ) {
    yield* awaitLaunchWorktree(command.threadId);
    const failure = yield* worktreeSetupTracker.workspaceFailure(command.threadId);
    if (failure === null) return;
    const { thread } = yield* projectionStore
      .getThreadRecords(command.threadId, [])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (thread.worktreePath !== null) return;
    return yield* new OrchestratorCommandRejectedError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `This thread's worktree could not be created, so it will not run in the project's own checkout. Launch a new thread to try again. ${failure}`,
    });
  });

  // Providers own native subagent conversations; messages cannot target them, and adapters ask questions on the parent.
  const refuseNativeSubagentMessage = Effect.fnUntraced(function* (
    command: Pick<OrchestrationV2Command, "commandId"> & { readonly threadId: ThreadId },
  ) {
    const thread = yield* projectionStore
      .getThread(command.threadId)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    if (isProviderNativeSubagentThread(thread)) {
      return yield* new OrchestratorSubagentThreadReadOnlyError({
        commandId: command.commandId,
        threadId: command.threadId,
      });
    }
    return thread;
  });

  const dispatchUnsupported = (command: OrchestrationV2ServerCommand) =>
    Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
      }),
    );

  type PendingRestartStop = Pick<Parameters<typeof markStoppedRun>[0], "thread" | "run">;

  const dispatchOnce = Effect.fn("orchestrationV2.dispatch.once")(function* (
    command: DispatchCommand,
    cascadeIds: ReadonlyArray<ThreadId>,
    pendingRestartStop: PendingRestartStop | undefined,
  ): Effect.fn.Return<
    {
      readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
      readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
      readonly cancelUnsettledEffects?: EffectOutbox.UnsettledEffectCancellation;
      readonly updateDelegatedCompletionOnlyRunId?: RunId;
    },
    OrchestratorV2Error
  > {
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const events = yield* Ref.make<Array<OrchestrationV2DomainEvent>>([]);
    const effects = yield* Ref.make<Array<PendingOrchestrationEffectV2>>([]);
    let cancelUnsettledEffects: EffectOutbox.UnsettledEffectCancellation | undefined;
    let updateDelegatedCompletionOnlyRunId: RunId | undefined;
    switch (command.type) {
      case "thread.create": {
        yield* dispatchThreadCreate(command, events);
        const initialMessage = threadCreateInitialMessage(command);
        if (initialMessage !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(
            withoutGuestAttribution(initialMessage),
            events,
            effects,
          );
        }
        break;
      }
      case "thread.visit":
        yield* dispatchThreadVisit(command, events);
        break;
      case "thread.auto-settle":
        yield* dispatchThreadMutation(
          yield* prepareAutomaticSettlement(
            projectionStore,
            command,
            serverSettings,
            restartBlocksAutoSettlement,
          ),
          events,
          effects,
          "auto-settle",
        );
        break;
      case "thread.native-session.deleted":
      case "thread.delete":
        return yield* planDeletionCascade(command, cascadeIds);
      case "thread.archive":
      case "thread.unarchive": {
        const parentArchivedAt = (yield* findThread(command.threadId))?.archivedAt ?? null;
        yield* dispatchThreadMutation(command, events, effects);
        // Unarchive restores the side chats this parent's archive took, not ones archived before it.
        for (const threadId of cascadeIds) {
          const sideChatArchivedAt = (yield* findThread(threadId))?.archivedAt ?? null;
          const follows =
            command.type === "thread.archive"
              ? sideChatArchivedAt === null
              : sideChatArchivedAt !== null &&
                parentArchivedAt !== null &&
                DateTime.toEpochMillis(sideChatArchivedAt) >=
                  DateTime.toEpochMillis(parentArchivedAt);
          if (!follows) continue;
          yield* dispatchThreadMutation(
            {
              ...command,
              commandId: CommandId.make(`${command.commandId}:side-chat:${threadId}`),
              threadId,
            },
            events,
            effects,
            // A busy side chat stays active without blocking its parent's archive.
            "side-chat",
          );
        }
        break;
      }
      case "thread.settle":
      case "thread.unsettle":
      case "thread.snooze":
      case "thread.unsnooze":
      case "thread.auto-settle.set":
      case "thread.pin":
      case "thread.unpin":
      case "thread.pin.reorder":
      case "thread.active.reorder":
      case "thread.tag.set":
      case "thread.group.set":
      case "thread.tool-overrides.set":
      case "thread.mark-unread":
      case "thread.pull-request.link":
      case "thread.pull-request.unlink":
      case "thread.pull-request-link.sync":
      case "thread.issue.link":
      case "thread.issue.unlink":
      case "thread.pull-request.watch":
      case "thread.pull-request.sync":
      case "thread.title.regeneration.complete":
      case "thread.workspace.move":
      case "thread.runtime-mode.set":
      case "thread.interaction-mode.set":
      case "thread.model-selection.set":
      case "provider.switch":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.metadata.update": {
        let continuation = metadataUpdateContinuation(command);
        if (command.continuation !== undefined && "resumeRunId" in command.continuation) {
          const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
            runStatuses: ["preparing", "starting", "running", "waiting"],
          });
          const run = runs[0];
          // A late workspace change would detach the replacement run's session.
          if (run !== undefined && run.id !== command.continuation.resumeRunId) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Another run took over the thread during the worktree handoff.",
            });
          }
          if (
            run?.status !== "running" ||
            run.providerThreadId === null ||
            (yield* stopReachedRun(command, command.threadId, run.id))
          ) {
            continuation = undefined;
          } else if (continuation !== undefined) {
            continuation = {
              ...continuation,
              modelSelection: run.modelSelection,
              ...(run.outputSchema === undefined ? {} : { outputSchema: run.outputSchema }),
            };
          }
        }
        if (continuation !== undefined) {
          const thread = yield* refuseNativeSubagentMessage(command);
          yield* refuseMovedThread(command, thread.handoff);
        }
        yield* dispatchThreadMutation(command, events, effects);
        if (continuation !== undefined) {
          cancelUnsettledEffects = yield* dispatchMessage(continuation, events, effects);
          yield* recordSubagentFollowup(continuation, events).pipe(mapDispatchError(command));
        }
        break;
      }
      case "thread.pull-request-watch.checks-reopen":
        yield* dispatchThreadMutation(command, events, effects);
        break;
      case "thread.pull-request-watch.sync":
        yield* dispatchPullRequestWatchSync(command, events, effects);
        break;
      case "provider-session.detach":
        yield* dispatchProviderSessionDetach(command, events, effects);
        break;
      case "thread.project.adopt-folder":
        yield* dispatchThreadProjectAdoptFolder(command, events);
        break;
      case "message.dispatch": {
        const thread = yield* refuseNativeSubagentMessage(command);
        yield* refuseMovedThread(command, thread.handoff);
        const dispatched = withoutGuestAttribution(command);
        cancelUnsettledEffects = yield* dispatchMessage(dispatched, events, effects);
        yield* recordSubagentFollowup(dispatched, events).pipe(mapDispatchError(command));
        break;
      }
      case "notification.delivery.accept":
        updateDelegatedCompletionOnlyRunId = yield* dispatchNotificationAccepted(command, events);
        break;
      case "prepared-run.release":
      case "prepared-run.progress":
      case "prepared-run.fail":
      case "prepared-run.retry":
        yield* dispatchPreparedRun[command.type](command, events, effects);
        break;
      case "runtime-request.respond":
        yield* dispatchRuntimeRequestRespond(command, events, effects);
        break;
      case "thread.user-input.dismiss":
        yield* dispatchThreadUserInputDismiss(command, events, effects);
        break;
      case "subagent.stop":
        yield* dispatchSubagentStop(command, events, effects);
        break;
      case "run.interrupt":
        if (pendingRestartStop !== undefined) {
          yield* markStoppedRun({
            ...pendingRestartStop,
            command,
            events,
            now: yield* DateTime.now,
          });
          break;
        }
        cancelUnsettledEffects = yield* dispatchRunInterrupt(command, events, effects);
        if (command.holdQueue === true) {
          // Stop must still commit when a child can't be read, so a failed repair's
          // partial events are dropped.
          const repairEvents = yield* Ref.make(yield* Ref.get(events));
          const repaired = yield* Effect.exit(
            loadProjectionForCommand(command, ["subagents", "turnItems"], {
              turnItemTypes: ["subagent"],
              turnItemStatuses: ["pending", "running", "waiting"],
            }).pipe(
              Effect.flatMap((projection) =>
                cancelIdleOrphans({ command, events: repairEvents, projection }),
              ),
            ),
          );
          if (Exit.isSuccess(repaired)) yield* Ref.set(events, yield* Ref.get(repairEvents));
          else
            yield* Effect.logWarning("Stop could not cancel orphaned delegated follow-ups", {
              threadId: command.threadId,
              cause: repaired.cause,
            });
          yield* Ref.update(effects, (existing) => [
            ...existing,
            delegatedTasksStopEffect(command),
          ]);
        }
        break;
      case "thread.stop":
        cancelUnsettledEffects = yield* dispatchThreadStop(command, events, effects);
        break;
      case "queued-message.promote-to-steer":
        cancelUnsettledEffects = yield* dispatchQueuedMessagePromoteToSteer(
          command,
          events,
          effects,
        );
        break;
      case "queued-run.start":
      case "queue.resume":
        yield* dispatchQueueResume(command, events);
        break;
      case "queued-run.reorder":
        yield* dispatchQueuedRunReorder(command, events);
        break;
      case "queued-run.cancel":
        yield* dispatchQueuedRunCancel(command, events);
        break;
      case "queued-run.edit":
        yield* dispatchQueuedRunEdit(command, events, effects);
        break;
      case "run.output.submit":
        yield* dispatchRunOutputSubmit(command, events);
        break;
      case "checkpoint.rollback":
        yield* dispatchCheckpointRollback(command, events, effects);
        break;
      case "checkpoint.rollback.fail":
        yield* dispatchCheckpointRollbackFail(command, events);
        break;
      case "runtime-request.delivery.fail":
        yield* dispatchRuntimeRequestDeliveryFail(command, events);
        break;
      case "thread.background-work.settle":
        cancelUnsettledEffects = yield* dispatchBackgroundWorkSettle(command, events, effects);
        break;
      case "thread.interrupt.unresponsive":
        yield* dispatchInterruptUnresponsive(command, events);
        break;
      case "thread.fork":
        yield* dispatchThreadFork(command, events);
        break;
      case "thread.merge_back":
        yield* dispatchThreadMergeBack(command, events);
        break;
      case "delegated_task.request":
        yield* dispatchDelegatedTaskRequest(command, events, effects);
        break;
      case "delegated_task.remote.request":
        yield* dispatchRemoteDelegatedTaskRequest(command, events);
        break;
      case "thread.handoff.update":
        yield* dispatchThreadHandoffUpdate(command, events);
        break;
      case "thread.link-origin.adopt":
        yield* dispatchThreadLinkOriginAdopt(command, events);
        break;
      case "delegated_task.remote.complete":
        yield* dispatchRemoteDelegatedTaskComplete(command, events);
        break;
      case "delegated_task.remote.start":
        yield* dispatchRemoteDelegatedTaskStart(command, events);
        break;
      case "delegated_task.remote.stop":
        yield* dispatchRemoteDelegatedTaskStop(command, events);
        break;
      case "delegated_task.wake-policy":
        updateDelegatedCompletionOnlyRunId = yield* dispatchDelegatedTaskWakePolicy(
          command,
          events,
        );
        break;
      case "delegated_task.completion-delivery.acknowledge":
      case "delegated_task.completion-delivery.dispose":
        updateDelegatedCompletionOnlyRunId =
          yield* dispatchDelegatedTaskCompletionDeliveryResolution(command, events);
        break;
      case "thread.created.record":
        yield* dispatchCreatedThreadRecord(command, events);
        break;
      case "secret_request.record":
      case "handoff_request.record":
      case "link_request.record": {
        const { events: changes, wake } = yield* planRequestCard(projectionStore, command);
        for (const change of changes) yield* emit(events, command)(change);
        if (wake) {
          yield* dispatchMessage(
            {
              type: "message.dispatch",
              commandId: command.commandId,
              threadId: command.threadId,
              messageId: wake.messageId,
              text: wake.text,
              notification: { ...wake.notification, sourceRunId: command.runId },
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
            },
            events,
            effects,
          );
        }
        break;
      }
      default:
        return yield* dispatchUnsupported(command satisfies never);
    }
    return {
      events: yield* Ref.get(events),
      effects: yield* Ref.get(effects),
      ...(cancelUnsettledEffects === undefined ? {} : { cancelUnsettledEffects }),
      ...(updateDelegatedCompletionOnlyRunId === undefined
        ? {}
        : { updateDelegatedCompletionOnlyRunId }),
    };
  });

  const replayCommandReceipt = Effect.fn("orchestrationV2.dispatch.replayReceipt")(function* (
    command: OrchestrationV2ServerCommand,
    receipt: CommandReceiptV2,
  ) {
    const error = commandReceiptError(command, receipt);
    if (error) return yield* error;
    const storedEvents = yield* eventSink.readByCommandId({ commandId: command.commandId }).pipe(
      Stream.runCollect,
      Effect.map((events): ReadonlyArray<OrchestrationV2StoredEvent> => Array.from(events)),
      mapDispatchError(command),
    );
    if (command.type === "queue.resume" || command.type === "queued-run.start") {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: true,
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    return {
      sequence: receipt.resultSequence,
      storedEvents,
      replayed: true,
    } satisfies OrchestratorV2DispatchResult;
  });

  /**
   * `cascadeIds` are the live threads a command cascades to, read under their locks: side chats and
   * subagents for a delete, side chats for an archive or unarchive.
   */
  const dispatchCommandWithReceipt = Effect.fn("orchestrationV2.dispatch.withReceipt")(function* (
    command: DispatchCommand,
    cascadeIds: ReadonlyArray<ThreadId> = [],
    cancelledTask?: OrchestrationV2Subagent,
    pendingRestartStop?: PendingRestartStop,
  ): Effect.fn.Return<OrchestratorV2DispatchResult, OrchestratorV2Error> {
    // Invalidate before planning: a turn may start while this command holds the lock.
    if (
      command.type === "message.dispatch" ||
      command.type === "queued-message.promote-to-steer" ||
      command.type === "thread.delete"
    ) {
      checkedSteers.delete(command.threadId);
    }
    yield* Effect.annotateCurrentSpan({
      "orchestration_v2.command_id": command.commandId,
      "orchestration_v2.command_type": command.type,
      "orchestration_v2.thread_id": commandThreadId(command),
    });

    const existingReceipt = yield* commandReceipts
      .getByCommandId(command.commandId)
      .pipe(mapDispatchError(command));

    if (Option.isSome(existingReceipt)) {
      return yield* replayCommandReceipt(command, existingReceipt.value);
    }

    // Recheck under the lock; the user may have raised modes since sender preflight.
    const limit = yield* DispatchModeLimit;
    if (limit !== undefined) {
      // Fork and merge-back sources are unlocked; validate the modes copied by their dispatch.
      const threadId = commandThreadId(command);
      const shell = yield* projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      if (shell !== null) yield* refuseAboveDispatchModeLimit(command, threadId, shell);
    }

    // The run-end release can lag behind a new send; start the queue first so the send waits behind it.
    // A restart continuation resumes the ended run, so it must not be overtaken by the queue.
    // A steer follow-up takes its place first and starts the queue after it commits. A send that
    // beats the run-end reaction places the ended run's unread steers before it starts anything.
    if (
      command.type === "message.dispatch" &&
      command.restartContinuationOfRunId === undefined &&
      command.steerFollowUpOfRunId === undefined &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active" ||
        command.dispatchMode.type === "defer_start")
    ) {
      yield* mapDispatchError(command)(
        requeueUnreadSteers(command.threadId).pipe(
          Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        ),
      );
    }

    const plan = yield* dispatchOnce(command, cascadeIds, pendingRestartStop).pipe(
      Effect.tap((planned) => refuseAboveRuntimeModeCeiling(command, planned.events)),
      Effect.filterOrFail(
        (planned) =>
          planned.events.length > 0 ||
          // A pending restart may already have a stop marker from another command.
          pendingRestartStop !== undefined ||
          isUnobservedAcknowledgement(command) ||
          command.type === "thread.background-work.settle" ||
          // A stale visit changes no read state.
          command.type === "thread.visit" ||
          // A read can answer a watch again before a push's reopen lands; nothing is left to clear.
          command.type === "thread.pull-request-watch.checks-reopen" ||
          command.type === "thread.interrupt.unresponsive" ||
          command.type === "thread.stop" ||
          (command.type === "run.interrupt" && command.allowAlreadySettled === true) ||
          command.type === "subagent.stop" ||
          command.type === "thread.native-session.deleted" ||
          command.type === "queued-run.reorder" ||
          // A group the thread already has changes nothing; a launch claims its command id this way.
          command.type === "thread.group.set" ||
          (command.type === "thread.delete" && command.onlyIfUnused === true),
        (_planned) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Command produced no domain events.",
          }),
      ),
      Effect.catch((cause) => rejectCommand(command, eventSink, cause)),
    );

    if (plan.events.length === 0 && plan.effects.length === 0 && cancelledTask === undefined) {
      const { resultSequence, existing } = yield* recordNoOp(command, commandReceipts, eventSink);
      if (existing) return yield* replayCommandReceipt(command, existing);
      return {
        sequence: resultSequence,
        storedEvents: [],
      } satisfies OrchestratorV2DispatchResult;
    }
    const acceptedAt = plan.events.at(-1)?.occurredAt ?? (yield* DateTime.now);
    const committed = yield* eventSink
      .commitCommand({
        commandId: command.commandId,
        threadId: commandThreadId(command),
        commandType: command.type,
        acceptedAt,
        events:
          cancelledTask === undefined
            ? plan.events
            : [
                ...plan.events,
                yield* makeSystemEvent({
                  type: "subagent.updated",
                  threadId: cancelledTask.threadId,
                  nodeId: cancelledTask.id,
                  occurredAt: cancelledTask.updatedAt,
                  payload: cancelledTask,
                }).pipe(mapDispatchError(command)),
              ],
        effects: plan.effects,
        ...(plan.cancelUnsettledEffects === undefined
          ? {}
          : { cancelUnsettledEffects: plan.cancelUnsettledEffects }),
        ...(plan.updateDelegatedCompletionOnlyRunId === undefined
          ? {}
          : { updateDelegatedCompletionOnlyRunId: plan.updateDelegatedCompletionOnlyRunId }),
      })
      .pipe(mapDispatchError(command));

    const receiptError = commandReceiptError(command, committed.receipt);
    if (receiptError) return yield* receiptError;
    if (
      command.type === "queue.resume" ||
      command.type === "queued-run.start" ||
      (command.type === "thread.runtime-mode.set" && runtimeModeCeiling !== undefined)
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, {
          userStarted: command.type !== "thread.runtime-mode.set",
          ...(command.type === "queued-run.start" ? { queuedRunId: command.runId } : {}),
        }),
      );
    }
    if (
      command.type === "notification.delivery.accept" ||
      // A steer restart that settled a wake can reserve the next one for its siblings.
      ((command.type === "message.dispatch" ||
        command.type === "queued-message.promote-to-steer") &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "subagent.updated" &&
            event.payload.completionDelivery?.state === "claimed",
        ))
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.threadId));
    }
    if (
      command.type === "delegated_task.wake-policy" ||
      command.type === "delegated_task.remote.complete" ||
      isUnobservedAcknowledgement(command)
    ) {
      yield* mapDispatchError(command)(offerDelegatedCompletionDeliveries(command.parentThreadId));
    }

    if (
      (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) ||
      (command.type === "thread.handoff.update" &&
        command.expected === "pending" &&
        (command.handoff === null || command.handoff.state === "failed"))
    ) {
      yield* mapDispatchError(command)(
        startNextQueuedRun(command.threadId, { latestRunEnded: true }),
      );
    }

    // A read after a push releases the wakes held for it, as does a stopped or unlinked watch. The
    // command has committed, so a failed start must not fail it: the reactor would resend the wake.
    // Like a send, it can beat the run-end reaction, so the ended run's unread steers go first.
    if (
      command.type === "thread.pull-request-watch.sync" ||
      command.type === "thread.pull-request.watch" ||
      command.type === "thread.pull-request.unlink"
    ) {
      yield* requeueUnreadSteers(command.threadId).pipe(
        Effect.andThen(startNextQueuedRun(command.threadId, { latestRunEnded: true })),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to start the queue after a pull request watch change", {
                threadId: command.threadId,
                cause,
              }),
        ),
      );
    }

    return {
      sequence: committed.receipt.resultSequence,
      storedEvents: committed.storedEvents,
      ...(committed.committed ? {} : { replayed: true as const }),
    } satisfies OrchestratorV2DispatchResult;
  }, withCommandMetrics);

  // An accepted Stop must invalidate waiting retries before releasing the thread lock.
  const dispatchWithReceiptEffect: typeof dispatchCommandWithReceipt = (...args) => {
    const [command] = args;
    const dispatch = dispatchCommandWithReceipt(...args);
    if (command.type !== "thread.stop") return dispatch;
    return dispatch.pipe(
      Effect.tap((result) =>
        result.replayed ? Effect.void : worktreeSetupTracker.stopWorkspaceRetries(command.threadId),
      ),
      Effect.uninterruptible,
    );
  };

  // Follow-up intake and Stop serialize on the parent before taking the child lock.
  const withSubagentParentLock = <A, E, R>(threadId: ThreadId, dispatch: Effect.Effect<A, E, R>) =>
    appOwnedSubagentParentThreadId(threadId).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      Effect.flatMap((parentThreadId) =>
        parentThreadId === undefined ? dispatch : threadDispatch.withLock(parentThreadId, dispatch),
      ),
    );

  // dispatchCommandWithReceipt owns the dispatch span; this wrapper selects the thread locks.
  const dispatchWithReceipt: OrchestratorV2Shape["dispatch"] = Effect.fnUntraced(function* (
    command: DispatchCommand,
  ) {
    // The latest stable run is the one with a checkpoint. Wait for a just-completed run's capture,
    // outside the locks its commit takes, so a fork right after a turn starts from that turn.
    if (
      (command.type === "thread.fork" || command.type === "thread.merge_back") &&
      command.sourcePoint.type === "latest_stable"
    ) {
      yield* awaitLatestRunCapture(command.sourceThreadId);
    }
    if (
      command.type === "message.dispatch" &&
      (command.dispatchMode.type === "start_immediately" ||
        command.dispatchMode.type === "queue_after_active")
    ) {
      yield* ensureLaunchWorktree(command);
    }
    const dispatch = threadDispatch.withLock(
      commandThreadId(command),
      dispatchWithReceiptEffect(command),
    );
    if (command.type === "thread.create" && command.importedNativeThread !== undefined) {
      // Separate app thread locks cannot serialize the check and write of a shared provider ID.
      return yield* nativeImportLocks.withLock(
        nativeImportProviderThreadId(
          command.modelSelection.instanceId,
          command.importedNativeThread.ref,
        ),
        dispatch,
      );
    }
    // A fork holds its source's lock, so a source deletion and its fork never interleave. A
    // parent's lock comes before its side chats' locks. A side chat fork from a side chat or a
    // fork onto an existing thread would invert that order; dispatch rejects both, so they skip it.
    if (command.type === "thread.fork" && command.sourceThreadId !== command.targetThreadId) {
      const source = yield* findThread(command.sourceThreadId);
      const target = yield* findThread(command.targetThreadId);
      const skipsSourceLock =
        source === null ||
        target !== null ||
        (command.sideChat === true && source.lineage.sideChat === true);
      return yield* skipsSourceLock
        ? dispatch
        : threadDispatch.withLock(command.sourceThreadId, dispatch);
    }
    if (
      command.type === "thread.delete" ||
      command.type === "thread.native-session.deleted" ||
      command.type === "thread.archive" ||
      command.type === "thread.unarchive"
    ) {
      const cascade = threadDispatch.withLock(
        command.threadId,
        (command.type === "thread.delete" || command.type === "thread.native-session.deleted"
          ? liveDeletionCascadeIds(command.threadId)
          : liveSideChatIds(command.threadId)
        ).pipe(
          Effect.flatMap((cascadeIds) =>
            // reduceRight takes the first id's lock first, so ancestors lock before descendants.
            cascadeIds.reduceRight(
              (locked, cascadeId) => threadDispatch.withLock(cascadeId, locked),
              dispatchWithReceiptEffect(command, cascadeIds),
            ),
          ),
        ),
      );
      return yield* command.type === "thread.delete" ||
      command.type === "thread.native-session.deleted"
        ? threadDispatch.withDeletionLock(cascade)
        : cascade;
    }
    // Taken before the lineage read, so a message whose read yields keeps its
    // place ahead of later messages to the same thread.
    const message =
      command.type === "thread.metadata.update" ? metadataUpdateContinuation(command) : command;
    if (message?.type === "message.dispatch")
      return yield* messageIntake.withLock(
        message.threadId,
        mayStartSubagentFollowup(message)
          ? withSubagentParentLock(message.threadId, dispatch)
          : dispatch,
      );
    // Answering a message-mode question can also start a follow-up.
    return yield* command.type === "runtime-request.respond"
      ? withSubagentParentLock(command.threadId, dispatch)
      : dispatch;
  });

  const interruptRunFollowingRestart: OrchestratorV2Shape["interruptRunFollowingRestart"] =
    Effect.fn("Orchestrator.interruptRunFollowingRestart")(function* (command) {
      return yield* threadDispatch.withLock(
        command.threadId,
        Effect.gen(function* () {
          const projection = yield* loadProjectionForCommand(command, ["runs"], {
            runIds: [command.runId],
            includeUnfinishedRuns: true,
            includeRestartContinuations: true,
          });
          const source = projection.runs.find((run) => run.id === command.runId);
          if (source === undefined) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: `Run ${command.runId} no longer exists.`,
            });
          }
          const run = latestRestartContinuation(projection.runs, source);
          const target = { ...command, runId: run.id };
          if (run.status === "queued") {
            const dispatch = yield* dispatchWithReceiptEffect({
              type: "queued-run.cancel",
              commandId: command.commandId,
              threadId: command.threadId,
              runId: run.id,
            });
            return { run, dispatch };
          }
          if (isActiveRun(run)) {
            if (
              projection.runs.some((other) => other.ordinal > run.ordinal && isActiveRun(other))
            ) {
              return { run };
            }
            const dispatch = yield* dispatchWithReceiptEffect(target);
            return { run, dispatch };
          }
          const continuation = yield* getRestartContinuation(run).pipe(mapDispatchError(command));
          // The failure reactor may not have acquired this lock to queue its retry yet.
          const owesContinuation = Option.isSome(continuation)
            ? isPendingRestartContinuation(continuation.value)
            : run.status === "failed" &&
              run.restartContinuationOfRunId !== undefined &&
              (yield* readContinuationStartRetry(command.threadId, run.id).pipe(
                mapDispatchError(command),
              )) !== undefined;
          if (!owesContinuation) return { run };
          if (run.rootNodeId === null || run.providerThreadId === null) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: `Run ${run.id} is not interruptible.`,
            });
          }
          const dispatch = yield* dispatchWithReceiptEffect(target, [], undefined, {
            thread: projection.thread,
            run,
          });
          return { run, dispatch };
        }),
      );
    });

  const {
    updateDelegatedParentTask,
    notifyDroppedSteerSenders,
    finalizeAppOwnedSubagent,
    cancelDelegatedTask,
  } = yield* makeDelegatedTaskLifecycle(delegatedReader, delegatedDelivery, {
    writeSystemEvents,
    childAwaitsFollowUp,
    sessionHasBackgroundWork,
    dispatchWithReceipt,
    dispatchWithReceiptEffect,
  });
  const { listen, awaitActiveSteerDelivery, endRestartLoad, requeueUnreadSteers } =
    yield* makeRunReactions({
      checkedSteers,
      readContinuationStartRetry,
      notifyDroppedSteerSenders,
      awaitsCheckpointCapture,
      dispatchWithReceiptEffect,
      writeSystemEvents,
      startNextQueuedRun,
      finalizeDelegatedCompletionDelivery: (threadId, runId) =>
        finalizeDelegatedCompletionDelivery(threadId, runId).pipe(
          Effect.andThen(reopenUnreadDelegatedSteers(threadId, runId)),
        ),
      updateDelegatedParentTask,
    });
  yield* listen;

  const { recoverDelegatedTasks, delegatedTaskResultPending, recoverDelegatedTask } =
    yield* makeDelegatedTaskRecovery(delegatedDelivery, {
      childAwaitsFollowUp,
      appOwnedSubagentParentThreadId,
      finalizeAppOwnedSubagent,
      endRestartLoad,
      requeueUnreadSteers,
    });

  const shellProjectionError = (cause: unknown) =>
    new OrchestratorProjectionError({ threadId: ThreadId.make("thread:shell"), cause });

  const streamDomainEventsFrom: OrchestratorV2Shape["streamDomainEventsFrom"] = (afterSequence) =>
    eventSink.stream({ afterSequence }).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
    );

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverDelegatedTasks,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    interruptRunFollowingRestart,
    restartContinuationPending: Effect.fn("OrchestratorV2.restartContinuationPending")(
      function (run) {
        return awaitsRestartContinuation(run).pipe(Effect.orElseSucceed(() => false));
      },
    ),
    awaitRestartContinuation: Effect.fn("OrchestratorV2.awaitRestartContinuation")(function (run) {
      return effectOutbox.awaitSettled(`effect:restart-continuation:${run.id}`).pipe(Effect.ignore);
    }),
    dispatch: dispatchWithReceipt,
    autoArmLimitRecovery: Effect.fn("OrchestratorV2.autoArmLimitRecovery")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          // Stop or an explicit recovery choice can commit after the sweep reads its candidate.
          if (
            thread.limitRecovery?.runId === input.limitRecovery.runId &&
            thread.limitRecovery.resetAt === input.limitRecovery.resetAt
          )
            return;
          let command = { type: "thread.metadata.update", ...input } as const;
          const receipt = yield* commandReceipts
            .getByCommandId(input.commandId)
            .pipe(mapDispatchError(command));
          // A consumed receipt cannot restore an arm rejected or cleared by earlier settlement.
          if (Option.isSome(receipt)) {
            command = {
              ...command,
              commandId: yield* idAllocator.allocate
                .command({ fixtureName: "usage-limit-recovery", commandName: "retry-arm" })
                .pipe(mapDispatchError(command)),
            };
          }
          // A Stop that reached the run before its limit failure landed had nothing to disarm.
          const stopped = yield* stopReachedRun(command, input.threadId, input.limitRecovery.runId);
          yield* dispatchWithReceiptEffect(
            stopped
              ? {
                  ...command,
                  limitRecovery: { ...input.limitRecovery, autoResume: false, snooze: false },
                }
              : command,
          );
        }),
      );
    }),
    searchThreadStream: (input) =>
      projectionStore
        .searchThreadStream(input)
        .pipe(
          Stream.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        ),
    searchThread: Effect.fn("OrchestratorV2.searchThread")(function (input) {
      return projectionStore
        .searchThread(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadHistoryPage: Effect.fn("OrchestratorV2.getThreadHistoryPage")(
      function (threadId, cursor, throughEntryId, conversationOnly, workMode) {
        return projectionStore
          .getThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, workMode)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTimelinePage: Effect.fn("OrchestratorV2.getTimelinePage")(function (threadId, options) {
      return projectionStore
        .getTimelinePage(threadId, options)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessageCount: Effect.fn("OrchestratorV2.getMessageCount")(function (threadId) {
      return projectionStore
        .getMessageCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getRunCount: Effect.fn("OrchestratorV2.getRunCount")(function (threadId) {
      return projectionStore
        .getRunCount(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getMessagesById: Effect.fn("OrchestratorV2.getMessagesById")(function (threadId, messageIds) {
      return projectionStore
        .getMessagesById(threadId, messageIds)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getTranscriptByteFloor: Effect.fn("OrchestratorV2.getTranscriptByteFloor")(
      function (threadId, limit) {
        return projectionStore
          .getTranscriptByteFloor(threadId, limit)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getTurnItem: Effect.fn("OrchestratorV2.getTurnItem")(function (input) {
      return projectionStore
        .getTurnItem(input)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
          ),
        );
    }),
    getThreadRecords: Effect.fn("OrchestratorV2.getThreadRecords")(
      function (threadId, fields, filter) {
        return projectionStore
          .getThreadRecords(threadId, fields, filter)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getWorkspaceMoveBlocker,
    hasUnsettledCheckpointCapture,
    hasUnreadSteer: Effect.fn("Orchestrator.hasUnreadSteer")(
      function* (threadId: ThreadId, messageId: MessageId) {
        // The item starts completed. A provider that buffers the steer marks it pending during delivery.
        if ((yield* effectOutbox.listUnsettledSteerEffectIds(threadId, messageId)).length > 0) {
          return true;
        }
        const item = yield* projectionStore.getTurnItem({
          threadId,
          itemId: idAllocator.derive.userTurnItem({ messageId }),
        });
        return item !== null && isUnreadSteer(item);
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ),
    ),
    awaitActiveSteerDelivery,
    listAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listAppOwnedChildThreadIds(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    findAppOwnedTaskThreadId: Effect.fn("OrchestratorV2.findAppOwnedTaskThreadId")(
      function (taskId) {
        return projectionStore
          .findAppOwnedTaskThreadId(taskId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getThreadProjection: Effect.fn("OrchestratorV2.getThreadProjection")(function (threadId) {
      return projectionStore
        .getThreadProjection(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getCheckpointContext: Effect.fn("OrchestratorV2.getCheckpointContext")(function (threadId) {
      return projectionStore
        .getCheckpointContext(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshot: Effect.fn("OrchestratorV2.getThreadSnapshot")(function (threadId) {
      return projectionStore
        .getThreadSnapshot(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadSnapshotWindow: Effect.fn("OrchestratorV2.getThreadSnapshotWindow")(
      function (threadId, options) {
        return projectionStore
          .getThreadSnapshotWindow(threadId, options)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
      },
    ),
    getPullRequestSnapshot: Effect.fn("OrchestratorV2.getPullRequestSnapshot")(function (options) {
      return projectionStore
        .getPullRequestSnapshot(options)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getAgentAwarenessSnapshot: Effect.fn("OrchestratorV2.getAgentAwarenessSnapshot")(
      function (threadId, options) {
        return projectionStore
          .getAgentAwarenessSnapshot(threadId, options)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    getShellSnapshot: Effect.fn("OrchestratorV2.getShellSnapshot")(function (options) {
      return projectionStore.getShellSnapshot(options).pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveSubagentThreadIds: Effect.fn("OrchestratorV2.listActiveSubagentThreadIds")(
      function () {
        return projectionStore
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    countThreads: Effect.fn("OrchestratorV2.countThreads")(function () {
      return projectionStore.countThreads().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveShellIndex: Effect.fn("OrchestratorV2.listActiveShellIndex")(function () {
      return projectionStore.listActiveShellIndex().pipe(Effect.mapError(shellProjectionError));
    }),
    listActiveThreads: Effect.fn("OrchestratorV2.listActiveThreads")(
      function (projectId, liveCandidatesOnly, threadId) {
        return projectionStore
          .listActiveThreads(projectId, liveCandidatesOnly, threadId)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listOlderSettledThreads: Effect.fn("OrchestratorV2.listOlderSettledThreads")(function (query) {
      return projectionStore
        .listOlderSettledThreads(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    readShellSnapshot: Effect.fn("OrchestratorV2.readShellSnapshot")(function (options) {
      return projectionStore
        .readShellSnapshot(options)
        .pipe(
          Effect.mapError(shellProjectionError),
          Effect.map(Effect.mapError(shellProjectionError)),
        );
    }),
    getThreadShell: Effect.fn("OrchestratorV2.getThreadShell")(function (threadId) {
      return projectionStore
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    getThreadLinkMetadata: Effect.fn("OrchestratorV2.getThreadLinkMetadata")(function (threadIds) {
      return projectionStore
        .getThreadLinkMetadata(threadIds)
        .pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadTitles: Effect.fn("OrchestratorV2.getThreadTitles")(function (threadIds) {
      return projectionStore.getThreadTitles(threadIds).pipe(Effect.mapError(shellProjectionError));
    }),
    getThreadEventSequence: Effect.fn("OrchestratorV2.getThreadEventSequence")(function (threadId) {
      return eventSink
        .latestSequence({ threadId })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    }),
    streamStoredEvents: eventSink.stream().pipe(
      Stream.mapError(
        (cause) =>
          new OrchestratorDomainEventStreamError({
            cause,
          }),
      ),
    ),
    streamStoredEventsFrom: (input) =>
      eventSink.stream({ ...input, bounded: true }).pipe(
        Stream.mapError(
          (cause) =>
            new OrchestratorDomainEventStreamError({
              cause,
            }),
        ),
      ),
    // Start at the latest sequence; awareness needs no historical replay.
    streamDomainEvents: Stream.unwrap(
      eventSink.latestSequence().pipe(
        Effect.map(streamDomainEventsFrom),
        Effect.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
      ),
    ),
    streamDomainEventsFrom,
  });
});

export const layer: Layer.Layer<
  OrchestratorV2,
  never,
  | BackgroundCompactions
  | CheckpointServiceV2
  | FileSystem.FileSystem
  | Path.Path
  | CommandPolicyV2
  | CommandReceiptStoreV2
  | ContextHandoffServiceV2
  | EffectOutbox.EffectOutboxV2
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectStore.ProjectStoreV2
  | ProviderAdapterRegistryV2
  | ProviderSessionManagerV2
  | ProviderSwitchServiceV2
  | ProjectionStoreV2
  | RuntimePolicyV2
  | ServerSettings.ServerSettingsService
  | TaskFolderStore.TaskFolderStore
  | ThreadForkServiceV2
> = Layer.effect(OrchestratorV2, makeOrchestrator()).pipe(
  // Layers memoize by reference, so this is the tracker ThreadLaunchService holds workspaces in.
  Layer.provide(Layer.merge(ThreadCommandExecutor.layer, WorktreeSetupTracker.layer)),
);

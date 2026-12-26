import type { OrchestrationV2AppThread, OrchestrationV2ProviderThread } from "@liverary/contracts";
import { isRestartNoteSource, otherLostWorkOwners } from "./RestartBackgroundNote.ts";
import { ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES } from "@liverary/contracts";
import {
  type ProjectId,
  type NodeId,
  type ProviderThreadId,
  CommandId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@liverary/contracts/baseSchemas";
import {
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2LimitRecoveryUpdate,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  isProviderNativeSubagentThread,
  OrchestrationV2Command,
} from "@liverary/contracts/orchestrationV2";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as KeyedLock from "@liverary/shared/KeyedLock";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ProjectStore from "./ProjectStore.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { CommandPolicyV2, isActiveRun } from "./CommandPolicy.ts";
import { CommandReceiptStoreV2, type CommandReceiptV2 } from "./CommandReceiptStore.ts";
import { ContextHandoffServiceV2 } from "./ContextHandoffService.ts";
import { isUnreadSteer } from "./NotificationMailbox.ts";
import { makeRunReactions, makeRunCapture } from "./runReactions.ts";
import { EventSinkV2, type ReactorEventStream } from "./EventSink.ts";
import { withoutGuestAttribution } from "./guestMessages.ts";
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
  type ActiveThreadPage,
  type ActiveThreadPageQuery,
  type OlderSettledThreadsQuery,
  type ShellSnapshotOptions,
} from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { ThreadForkServiceV2 } from "./ThreadForkService.ts";
import { makeThreadDeletion } from "./ThreadDeletion.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ORCHESTRATION_V2_ACTIVE_RUN_STATUSES as ACTIVE_RUN_STATUSES } from "@liverary/contracts";
import { makeMessageDelivery } from "./messageDelivery.ts";
import { refuseMovedThread, prepareAutomaticSettlement } from "./threadMutationGuards.ts";
import { makeThreadMutationPlanner } from "./threadMutationPlan.ts";
import { planRequestCard } from "./requestCards.ts";
import { makeDelegatedTaskReader } from "./delegatedTaskRecords.ts";
import {
  commandThreadId,
  commandReceiptError,
  recordNoOp,
  rejectCommand,
} from "./dispatchReceipts.ts";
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
import {
  OrchestratorDispatchError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorV2Error,
  mapDispatchError,
} from "./OrchestratorErrors.ts";

export { threadHasUnfinishedWork } from "./threadMutationGuards.ts";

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

/** The only records `threadHasUnfinishedWork` looks for. */
export const UNFINISHED_WORK_RECORD_FILTER = {
  runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  runtimeRequestStatuses: ["pending"],
} as const satisfies ProjectionRecordFilter;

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
    onPendingContinuation?: (run: OrchestrationV2Run) => void,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  readonly interruptRunFollowingRestart: (
    command: Extract<OrchestrationV2Command, { readonly type: "run.interrupt" }>,
  ) => Effect.Effect<
    { readonly run: OrchestrationV2Run; readonly dispatch?: OrchestratorV2DispatchResult },
    OrchestratorV2Error
  >;
  readonly recoveredQuestionPending: (
    threadId: ThreadId,
    run: OrchestrationV2Run,
    pendingRuntimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ) => Effect.Effect<boolean, OrchestratorProjectionError>;
  /** Stop on a restart-cancelled run with a recovered question emits no run or request update. */
  readonly awaitRunInterrupt: (threadId: ThreadId, runId: RunId) => Effect.Effect<void>;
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
  /** Recheck explicit unsettle and new PR watches under the thread lock before settling or archiving. */
  readonly closeThreadIfUnchanged: (input: {
    readonly action: "settle" | "archive";
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly expectedLatestRunId: RunId;
    readonly requestedAt: DateTime.Utc;
    readonly requestedSequence: number;
  }) => Effect.Effect<"applied" | "superseded", OrchestratorV2Error>;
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
  readonly listIdleAppOwnedChildThreadIds: (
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
    archived?: boolean,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, OrchestratorV2Error>;
  readonly listActiveThreadPage: (
    query: ActiveThreadPageQuery,
  ) => Effect.Effect<ActiveThreadPage, OrchestratorV2Error>;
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
  /** `streamDomainEvents` for background reactors, without the streaming progress they skip. */
  readonly streamReactorEvents: (
    reactor: ReactorEventStream,
    afterSequence?: number,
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
    text: "Handoff succeeded. You're in the new worktree. If work remains, continue here. Otherwise, confirm the move and stop.",
    creationSource: "server",
    senderThreadId: command.threadId,
    notification: {
      source: { kind: "system" },
      outcome: "updated",
      summary: "Resumed thread",
      sourceRunId: continuation.resumeRunId,
    },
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
  /** The run a restart continuation reports for: one that started the lost work its source awaited. */
  const lostWorkOwner = Effect.fnUntraced(function* (
    source: OrchestrationV2Run,
    providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  ) {
    // A source cut mid-turn still owes its own report.
    if (!isRestartNoteSource(source, providerTurns)) return source;
    const runIds = otherLostWorkOwners(source);
    if (runIds.length === 0) return source;
    // The dispatch projection can omit older completed runs.
    const { runs } = yield* projectionStore.getThreadRecords(source.threadId, ["runs"], { runIds });
    return runs.toSorted((a, b) => b.ordinal - a.ordinal)[0] ?? source;
  });

  const runInterruptWaiters = new Map<RunId, Set<Deferred.Deferred<void>>>();

  const awaitsRecoveredQuestion = Effect.fnUntraced(function* (
    childThreadId: ThreadId,
    resultRun: OrchestrationV2Run,
    taskCancelled = false,
    pendingRuntimeRequests?: ReadonlyArray<OrchestrationV2RuntimeRequest>,
  ) {
    if (taskCancelled || resultRun.status !== "cancelled") return false;
    const runtimeRequests =
      pendingRuntimeRequests ??
      (yield* projectionStore.getThreadRecords(childThreadId, ["runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
      })).runtimeRequests;
    const questionNodeIds = runtimeRequests.flatMap((request) =>
      request.status === "pending" &&
      request.kind === "user_input" &&
      request.responseCapability.type === "message"
        ? [request.nodeId]
        : [],
    );
    if (questionNodeIds.length === 0) return false;
    if (yield* projectionStore.hasRunInterruptRequest(childThreadId, resultRun.id)) return false;
    const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"], {
      nodeIds: questionNodeIds,
    });
    return nodes.some((node) => node.runId === resultRun.id);
  });

  const { dispatchBackgroundWorkSettle, dispatchInterruptUnresponsive } = runSettlement;

  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  // Usage snapshots repeat the running turn. Once the queue is empty, only parking
  // another steer under the thread lock can give this attempt something to deliver.
  const checkedSteers = new Map<
    ThreadId,
    NonNullable<OrchestrationV2ProviderTurn["runAttemptId"]>
  >();
  const signalRunInterrupt = (runId: RunId) =>
    Effect.suspend(() => {
      const waiters = runInterruptWaiters.get(runId);
      if (waiters === undefined) return Effect.void;
      runInterruptWaiters.delete(runId);
      return Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), {
        discard: true,
      });
    });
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

  const messageDelivery = yield* makeMessageDelivery(runtimeModeCeiling, lostWorkOwner);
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
  // Queue positions only order messages within their lane. Keep Send now ahead of older
  // notifications until the rewind waiter has reacquired the thread lock.
  const changesProviderThread = (
    thread: OrchestrationV2AppThread,
    next: OrchestrationV2ProviderThread,
  ) =>
    next.id !== thread.activeProviderThreadId ||
    next.providerInstanceId !== thread.modelSelection.instanceId;

  // The request id survives completion. Check the effect under the command lock, including retries.
  const pendingRollback = Effect.fn("Orchestrator.pendingRollback")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    if (thread.rollbackRequestId === undefined) return;
    const effects = yield* effectOutbox.listByCommandId(thread.rollbackRequestId);
    return effects.find((effect) => effect.status === "pending" || effect.status === "running");
  });
  const ensureProviderCanChange = Effect.fn("Orchestrator.ensureProviderCanChange")(function* (
    command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
    thread: OrchestrationV2AppThread,
  ) {
    if (yield* pendingRollback(thread).pipe(mapDispatchError(command))) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Wait for the thread to finish rewinding before changing providers.",
      });
    }
  });
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();
  const rewindStarts = new Map<ThreadId, { runId: RunId; selected: boolean }>();

  const { startNextQueuedRun, resumeQueuedRuns } = yield* makeQueuedRunStarter(
    commandRecords,
    messageDelivery,
    messageProjection,
    messageContext,
    runtimeModeCeiling,
    { rewindStarts, changesProviderThread, pendingRollback, threadReactions },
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
    {
      stopRunForQueuedCommand,
      dispatchSteerIntoRun,
      rewindStarts,
      changesProviderThread,
      ensureProviderCanChange,
    },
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
    yield* makeThreadMutationPlanner(
      commandRecords,
      sessionHasBackgroundWork,
      ensureProviderCanChange,
    );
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
        if (command.continuation !== undefined) {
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
          const stopped = yield* stopReachedRun(
            command,
            command.threadId,
            command.continuation.resumeRunId,
          );
          if (stopped || run?.status !== "running" || run.providerThreadId === null) {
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
        updateDelegatedCompletionOnlyRunId = yield* dispatchQueuedRunCancel(command, events);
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
    // Archive refusal receipts outlive their events. A queued continuation already
    // has a message even while the failed run is still the latest executed run.
    if (
      command.type === "message.dispatch" &&
      command.usageLimitContinuationOfRunId !== undefined
    ) {
      const [candidate] = yield* projectionStore
        .getLimitRecoveryCandidates({
          threadId: command.threadId,
          now: yield* DateTime.now,
          autoResume: false,
          snooze: false,
        })
        .pipe(mapDispatchError(command));
      const recovery = candidate?.limitRecovery;
      if (
        recovery?.autoResume &&
        recovery.runId === command.usageLimitContinuationOfRunId &&
        recovery.requestId === command.usageLimitRecoveryRequestId &&
        !(yield* projectionStore
          .getMessagesById(command.threadId, [command.messageId])
          .pipe(mapDispatchError(command))).has(command.messageId)
      ) {
        const rotateCommandId = yield* idAllocator.allocate
          .command({ fixtureName: "usage-limit-recovery", commandName: "rotate-archive" })
          .pipe(mapDispatchError(command));
        yield* dispatchCommandWithReceipt({
          type: "thread.metadata.update",
          commandId: rotateCommandId,
          threadId: command.threadId,
          limitRecovery: {
            runId: recovery.runId,
            resetAt: recovery.resetAt,
            autoResume: true,
            snooze: false,
          },
        }).pipe(Effect.ignore);
      }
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
          // Stopping an unlinked or already-stopped watch, or repeating an active watch, changes nothing.
          command.type === "thread.pull-request.watch" ||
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
    for (const { event } of committed.storedEvents) {
      if (
        event.type === "turn-item.updated" &&
        event.payload.type === "run_interrupt_request" &&
        event.payload.runId !== null
      ) {
        yield* signalRunInterrupt(event.payload.runId);
        // The provider answers outside the thread lock.
        yield* threadReactions.run(
          event.threadId,
          endRestartLoad(event.threadId, event.payload.runId),
        );
      }
    }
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
      // A restart or cancellation can reserve a new wake for a sibling.
      ((command.type === "message.dispatch" ||
        command.type === "queued-run.cancel" ||
        command.type === "run.interrupt" ||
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
      (command.type === "delegated_task.remote.complete" &&
        committed.storedEvents.some(
          ({ event }) =>
            event.type === "run.updated" && event.payload.delegatedCompletion?.delivery != null,
        )) ||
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

  // Before releasing the thread lock, an accepted Stop must invalidate waiting retries, and a
  // committed move must drop the launch failure of the workspace it left.
  const dispatchWithReceiptEffect: typeof dispatchCommandWithReceipt = (...args) => {
    const [command] = args;
    const dispatch = dispatchCommandWithReceipt(...args);
    if (command.type !== "thread.stop" && command.type !== "thread.workspace.move") return dispatch;
    return dispatch.pipe(
      Effect.tap((result) => {
        if (result.replayed) return Effect.void;
        if (command.type === "thread.workspace.move") {
          return worktreeSetupTracker.clearWorkspaceFailure(command.threadId);
        }
        rewindStarts.delete(command.threadId);
        return worktreeSetupTracker.stopWorkspaceRetries(command.threadId);
      }),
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

  // Unlike settle, thread.archive accepts a busy thread and cancels its work, and an archived thread
  // refuses the follow-ups still on their way. An agent's archive of its own thread waits for both.
  const selfArchiveIsHeld = Effect.fn("Orchestrator.selfArchiveIsHeld")(
    function* (threadId: ThreadId, expectedLatestRunId: RunId) {
      const { runs, turnItems } = yield* projectionStore.getThreadRecords(
        threadId,
        ["runs", "turnItems"],
        {
          runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          includeLatestRun: true,
          turnItemRunIds: [expectedLatestRunId],
          turnItemTypes: ["user_message", "notification"],
          turnItemStatuses: ["pending"],
        },
      );
      if (
        runs.some(
          (run) => isActiveRun(run) || run.status === "queued" || run.id !== expectedLatestRunId,
        ) ||
        // The ended run's reaction still has to requeue these.
        turnItems.some(isUnreadSteer)
      )
        return true;
      const deliveries = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        delegatedDeliveriesOnly: true,
      });
      if (
        deliveries.runs.some(
          ({ delegatedCompletion }) =>
            delegatedCompletion?.disposition === "open" &&
            (delegatedCompletion.delivery?.taskIds.length ?? 0) > 0,
        )
      )
        return true;
      const shell = yield* projectionStore.getThreadShell(threadId);
      return backgroundWorkHoldsCompletion(
        (shell?.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
      );
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  // The caller holds the thread's own lock; this takes the locks of the threads the command cascades to.
  const dispatchCascade = (
    command: Extract<
      DispatchCommand,
      { readonly type: "thread.delete" | "thread.archive" | "thread.unarchive" }
    >,
  ) =>
    (command.type === "thread.delete"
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
      if (skipsSourceLock) return yield* dispatch;
      const locked = threadDispatch.withLock(command.sourceThreadId, dispatch);
      // A deleted source keeps its files only for its live forks, so none may be deleted meanwhile.
      return yield* command.sideChat === true ? locked : threadDispatch.withDeletionLock(locked);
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
          const workOwner = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
            if ((run.restartCancelledBackgroundWork?.length ?? 0) === 0) return run;
            const { providerTurns } = yield* loadProjectionForCommand(command, ["providerTurns"], {
              providerTurnAttemptIds: run.activeAttemptId === null ? [] : [run.activeAttemptId],
            });
            return yield* lostWorkOwner(run, providerTurns).pipe(mapDispatchError(command));
          });
          // A continuation names the thread's latest run, which can differ from the run whose work it redoes.
          const continuesSource = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
            let current = run;
            while (current.id !== source.id && current.restartContinuationOfRunId !== undefined) {
              const previous = yield* projectionStore
                .getRun(command.threadId, current.restartContinuationOfRunId)
                .pipe(mapDispatchError(command));
              if (previous === undefined) return false;
              const owner = yield* workOwner(previous);
              if (owner.ordinal >= current.ordinal) return false;
              current = owner;
            }
            return current.id === source.id;
          });
          let latest: OrchestrationV2Run | undefined;
          for (const run of projection.runs.toSorted((a, b) => b.ordinal - a.ordinal)) {
            if (yield* continuesSource(run)) {
              latest ??= run;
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
                const dispatch = yield* dispatchWithReceiptEffect({ ...command, runId: run.id });
                return { run, dispatch };
              }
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
            if (!owesContinuation) continue;
            // The Stop belongs to the run whose work it ends, not to a finished run that only carries the note.
            const owner = yield* workOwner(run);
            if (!(yield* continuesSource(owner))) continue;
            if (owner.rootNodeId === null || owner.providerThreadId === null) {
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause: `Run ${owner.id} is not interruptible.`,
              });
            }
            const dispatch = yield* dispatchWithReceiptEffect(
              { ...command, runId: owner.id },
              [],
              undefined,
              { thread: projection.thread, run: owner },
            );
            return { run: owner, dispatch };
          }
          return { run: latest ?? source };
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

  const domainEventsFrom = (afterSequence: number, reactor?: ReactorEventStream) =>
    eventSink.stream(reactor === undefined ? { afterSequence } : { afterSequence, reactor }).pipe(
      Stream.map((stored) => stored.event),
      Stream.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
    );
  const streamDomainEventsFrom: OrchestratorV2Shape["streamDomainEventsFrom"] = (afterSequence) =>
    domainEventsFrom(afterSequence);
  // Start at the latest sequence; reactors need no historical replay.
  const domainEventsFromLatest = (reactor?: ReactorEventStream) =>
    Stream.unwrap(
      eventSink.latestSequence().pipe(
        Effect.map((afterSequence) => domainEventsFrom(afterSequence, reactor)),
        Effect.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
      ),
    );

  return OrchestratorV2.of({
    resumeQueuedRuns,
    recoverDelegatedTasks,
    recoverDelegatedTask,
    cancelDelegatedTask,
    delegatedTaskResultPending,
    interruptRunFollowingRestart,
    recoveredQuestionPending: Effect.fn("OrchestratorV2.recoveredQuestionPending")(
      function (threadId, run, pendingRuntimeRequests) {
        return awaitsRecoveredQuestion(threadId, run, false, pendingRuntimeRequests).pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        );
      },
    ),
    awaitRunInterrupt: Effect.fn("OrchestratorV2.awaitRunInterrupt")(function* (threadId, runId) {
      const signal = yield* Deferred.make<void>();
      const waiters = runInterruptWaiters.get(runId) ?? new Set<Deferred.Deferred<void>>();
      waiters.add(signal);
      runInterruptWaiters.set(runId, waiters);
      return yield* Effect.ensuring(
        Effect.gen(function* () {
          if (
            yield* projectionStore
              .hasRunInterruptRequest(threadId, runId)
              .pipe(Effect.orElseSucceed(() => false))
          ) {
            return;
          }
          yield* Deferred.await(signal);
        }),
        Effect.sync(() => {
          const current = runInterruptWaiters.get(runId);
          if (current === undefined) return;
          current.delete(signal);
          if (current.size === 0) runInterruptWaiters.delete(runId);
        }),
      );
    }),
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
          // An automatic arm never shortens a snooze the user chose.
          const keepsSnooze =
            thread.snoozedUntil != null &&
            DateTime.toEpochMillis(thread.snoozedUntil) > Date.parse(input.limitRecovery.resetAt);
          let command = {
            type: "thread.metadata.update",
            ...input,
            limitRecovery: keepsSnooze
              ? { ...input.limitRecovery, snooze: false }
              : input.limitRecovery,
          } as const;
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
    closeThreadIfUnchanged: Effect.fn("OrchestratorV2.closeThreadIfUnchanged")(function (input) {
      return threadDispatch.withLock(
        input.threadId,
        Effect.gen(function* () {
          const latestSequence = yield* eventSink
            .latestSequence({ threadId: input.threadId })
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          const unsettled = yield* eventSink
            .stream({
              threadId: input.threadId,
              afterSequence: input.requestedSequence,
              throughSequence: latestSequence,
              eventType: "thread.unsettled",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "thread.unsettled" &&
                  stored.event.payload.settledOverride === "active",
              ),
              Stream.runHead,
              Effect.mapError((cause) => new OrchestratorDomainEventStreamError({ cause })),
            );
          if (Option.isSome(unsettled)) return "superseded" as const;
          const thread = yield* projectionStore
            .getThread(input.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: input.threadId, cause }),
              ),
            );
          if (
            threadPullRequestsOf(thread).some(
              (link) =>
                link.watch !== undefined &&
                !DateTime.isLessThan(DateTime.makeUnsafe(link.watch.startedAt), input.requestedAt),
            )
          ) {
            return "superseded" as const;
          }
          if (input.action === "settle") {
            yield* dispatchWithReceiptEffect({
              type: "thread.settle",
              commandId: input.commandId,
              threadId: input.threadId,
              expectedLatestRunId: input.expectedLatestRunId,
            });
            return "applied" as const;
          }
          if (thread.archivedAt !== null) return "superseded" as const;
          if (yield* selfArchiveIsHeld(input.threadId, input.expectedLatestRunId)) {
            return yield* new OrchestratorDispatchError({
              commandId: input.commandId,
              commandType: "thread.archive",
              cause: "The thread still has work to finish before archival.",
            });
          }
          yield* dispatchCascade({
            type: "thread.archive",
            commandId: input.commandId,
            threadId: input.threadId,
          });
          return "applied" as const;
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
        // Some providers only report buffering once delivery starts.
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
    listIdleAppOwnedChildThreadIds: Effect.fn("OrchestratorV2.listIdleAppOwnedChildThreadIds")(
      function (threadId) {
        return projectionStore
          .listIdleAppOwnedChildThreadIds(threadId)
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
      function (projectId, liveCandidatesOnly, threadId, archived) {
        return projectionStore
          .listActiveThreads(projectId, liveCandidatesOnly, threadId, archived)
          .pipe(Effect.mapError(shellProjectionError));
      },
    ),
    listActiveThreadPage: Effect.fn("OrchestratorV2.listActiveThreadPage")(function (query) {
      return projectionStore
        .listActiveThreadPage(query)
        .pipe(Effect.mapError(shellProjectionError));
    }),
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
    streamDomainEvents: domainEventsFromLatest(),
    streamDomainEventsFrom,
    streamReactorEvents: (reactor, afterSequence) =>
      afterSequence === undefined
        ? domainEventsFromLatest(reactor)
        : domainEventsFrom(afterSequence, reactor),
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

import { PROVIDER_TURN_USAGE_UPDATED_AT } from "./projectionPayloads.ts";
import { decodeThreadRow, type ThreadPayloadRow } from "./projectionPayloads.ts";
import type { ProjectThreadAwarenessV2Input } from "@liverary/shared/agentAwareness";
import {
  type PlanId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  RunId,
  MessageId,
  RuntimeRequestId,
  CheckpointScopeId,
  CheckpointId,
  EnvironmentId,
  ThreadId,
  TurnItemId,
  NodeId,
  ProjectId,
} from "@liverary/contracts/baseSchemas";
import {
  isIntermediateCheckpointBaseline,
  findProviderHandoffAtRewindBoundary,
  OrchestrationV2CheckpointJson as OrchestrationV2CheckpointJsonSchema,
  OrchestrationV2CheckpointScopeJson as OrchestrationV2CheckpointScopeJsonSchema,
  OrchestrationV2RunAttemptJson as OrchestrationV2RunAttemptJsonSchema,
  OrchestrationV2RunJson as OrchestrationV2RunJsonSchema,
  OrchestrationV2SubagentJson as OrchestrationV2SubagentJsonSchema,
  type OrchestrationV2ThreadLinkMetadata,
  type OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2OlderSettledCount,
  type OrchestrationV2OlderSettledCursor,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadForkSourcePoint,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShellSnapshot,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import { ProviderInstanceId } from "@liverary/contracts/providerInstance";
import { ProviderRequestKind } from "@liverary/contracts/providerPolicy";
import * as Digest from "effect/crypto/Digest";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@liverary/shared/nodeSqliteClient";
import { HANDOFF_COMMAND_OUTPUT_CHARS } from "@liverary/provider-core/server/handoffBudget";
import { makeThreadFind } from "./ThreadFind.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { unsentManualContinuationSource } from "@liverary/shared/orchestrationV2ManualContinuation";
import { truncatedCommandNotificationPrefix } from "@liverary/shared/toolActivity";
import { runRanAfter } from "@liverary/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { MCP_APP_OUTPUT_KEY, RECORDED_MCP_APP_OUTPUT_KEY } from "@liverary/shared/mcpApp";
import { threadHtmlRenderAttachmentIds } from "../attachmentStore.ts";
import {
  DEFERRED_COMMAND_MESSAGE_CONDITION,
  JAVASCRIPT_TRIM_WHITESPACE,
} from "./deferredCommandMessage.ts";
import {
  DEFERRED_WORK_ITEM_TYPES,
  type DeferredWorkMode,
  type DetachedPrompt,
} from "./threadHistoryPaging.ts";
import { routineSpan } from "@liverary/shared/observability";
import { makeProjectionWindowReader } from "./projectionWindow.ts";
import { makeProjectionThreadReads } from "./projectionThreadReads.ts";
import { encodeRowIdList, inheritedRunFork, makeProjectionTimeline } from "./projectionTimeline.ts";
import { makeProjectionTurnFolds } from "./projectionTurnFolds.ts";
import {
  ProjectionStoreApplyEventError,
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
  controlReadError,
} from "./ProjectionStoreErrors.ts";
import {
  makeProjectionEventWriter,
  ProviderBatchProjectionState,
} from "./projectionEventWriter.ts";
import { makeProjectionShellReads, type PullRequestThread } from "./projectionShellReads.ts";
import { makeProjectionHistoryReads } from "./projectionHistoryReads.ts";
import { makeProjectionRecoveryReads, type ProjectionRecoveryReads } from "./projectionRecovery.ts";
import {
  type PayloadRow,
  encodeIdList,
  encodeNodePayload,
  decodeRunPayload,
  decodeRunAttemptPayload,
  decodeNodePayload,
  decodeProviderSessionPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  decodeRuntimeRequestPayload,
  decodeMessagePayload,
  decodePlanJson,
  decodeTurnItemPayload,
  decodeCheckpointScopePayload,
  decodeCheckpointPayload,
  decodeContextHandoffPayload,
  decodeContextTransferPayload,
  parseEncodedPayload,
  decodeRows,
} from "./projectionPayloads.ts";

export { applyToProjection, emptyProjection } from "./projectionEvents.ts";
export {
  ProviderBatchProjectionState,
  type ProviderBatchProjection,
  finishProgress,
  finishProviderBatch,
} from "./projectionEventWriter.ts";
export type {
  ProjectionLimitRecoveryCandidate,
  ProjectionRecoveryKind,
  ProjectionRuntimeRecoveryState,
} from "./projectionRecovery.ts";
export {
  encodeProviderThreadPayload,
  encodeSubagentPayload,
  encodeTurnItemPayload,
} from "./projectionPayloads.ts";

export {
  ProjectionStoreApplyEventError,
  ProjectionStoreReadError,
  ProjectionStoreSetupError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
};

export type ProjectionThreadPullRequests = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "settledOverride" | "settledAt" | "pullRequests" | "handoff"
>;

export type ProjectionSettlementCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "branch"
  | "worktreePath"
  | "lineage"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "createdAt"
  | "updatedAt"
  | "archivedAt"
  | "settledOverride"
  | "pinnedAt"
  | "autoSettleDisabledAt"
  | "snoozedUntil"
  | "snoozedAt"
  | "latestRunId"
  | "latestRunRequestedAt"
  | "latestRunStartedAt"
  | "latestRunCompletedAt"
  | "latestRunQuiet"
  | "latestUserMessageAt"
  | "status"
  | "activityRunStartedAt"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
> &
  Pick<OrchestrationV2AppThread, "lastSnoozeWakeAt"> & {
    /** Latest user or MCP agent message; automatic server and provider wakes are excluded. */
    readonly latestResumingMessageAt: DateTime.Utc | null;
  };

const epochMillis = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

/** Match client effectiveSnoozed so agents and sidebar agree. */
export function isSnoozed(
  thread: Pick<
    ProjectionSettlementCandidate,
    "snoozedUntil" | "snoozedAt" | "latestRunCompletedAt" | "status" | "pendingRuntimeRequest"
  >,
  nowMs: number,
): boolean {
  const snoozedUntilMs = epochMillis(thread.snoozedUntil);
  if (snoozedUntilMs === null || snoozedUntilMs <= nowMs) return false;
  const snoozedAtMs = epochMillis(thread.snoozedAt);
  if (
    thread.pendingRuntimeRequest !== null &&
    (thread.pendingRuntimeRequest.kind !== "user_input" ||
      snoozedAtMs === null ||
      DateTime.toEpochMillis(thread.pendingRuntimeRequest.createdAt) > snoozedAtMs)
  ) {
    return false;
  }
  const completedAtMs = epochMillis(thread.latestRunCompletedAt);
  const wokeOnError =
    thread.status === "failed" &&
    (snoozedAtMs === null || (completedAtMs !== null && completedAtMs > snoozedAtMs));
  return !wokeOnError;
}

const ProjectionCheckpointContext = Schema.Struct({
  runs: Schema.Array(
    OrchestrationV2RunJsonSchema.mapFields(({ id, ordinal, status }) => ({ id, ordinal, status })),
  ),
  checkpointScopes: Schema.Array(
    OrchestrationV2CheckpointScopeJsonSchema.mapFields(({ id, runId, kind, cwd }) => ({
      id,
      runId,
      kind,
      cwd,
      // SQLite reads an absent JSON key as null.
      label: Schema.optionalKey(Schema.NullOr(Schema.String)),
      repositoryPath: Schema.optionalKey(Schema.NullOr(Schema.String)),
    })),
  ),
  checkpoints: Schema.Array(
    OrchestrationV2CheckpointJsonSchema.mapFields(
      ({ scopeId, runId, ordinalWithinScope, appRunOrdinal, status, ref }) => ({
        scopeId,
        runId,
        ordinalWithinScope,
        appRunOrdinal,
        status,
        ref,
      }),
    ),
  ),
});
export type ProjectionCheckpointContext = typeof ProjectionCheckpointContext.Type;
const decodeCheckpointContext = Schema.decodeUnknownEffect(ProjectionCheckpointContext);

const ProjectionCheckpointRefreshScope = Schema.Struct({
  id: CheckpointScopeId,
  cwd: Schema.String,
  matched: Schema.NullOr(Schema.Number),
});
const decodeCheckpointRefreshRows = Schema.decodeUnknownEffect(
  Schema.Array(ProjectionCheckpointRefreshScope),
);
const RestoreIsolationThreadRow = Schema.Struct({
  thread_id: ThreadId,
  project_id: ProjectId,
  worktree_path: Schema.NullOr(Schema.String),
  parent_thread_id: Schema.NullOr(ThreadId),
  relationship_to_parent: Schema.NullOr(Schema.Literals(["fork", "subagent"])),
});
const decodeRestoreIsolationThreadRows = Schema.decodeUnknownEffect(
  Schema.Array(RestoreIsolationThreadRow),
);
export interface RestoreIsolationThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
  readonly lineage: Pick<
    OrchestrationV2ThreadShell["lineage"],
    "parentThreadId" | "relationshipToParent"
  >;
}

export interface ProjectionCheckpointRefresh {
  readonly scopes: ReadonlyArray<{
    readonly id: CheckpointScopeId;
    readonly cwd: string;
    readonly hasCheckpointForRun: boolean;
  }>;
}

const ProjectionRoutableSubagentSchema = OrchestrationV2SubagentJsonSchema.mapFields(
  ({ childThreadId, providerThreadId }) => ({
    childThreadId,
    providerThreadId,
  }),
);
export type ProjectionRoutableSubagent = typeof ProjectionRoutableSubagentSchema.Type;
const decodeRoutableSubagents = Schema.decodeUnknownEffect(
  Schema.Array(ProjectionRoutableSubagentSchema),
);

export interface ProjectionInheritedBackgroundTurnItem {
  readonly id: TurnItemId;
  readonly runId: RunId;
}

/** `unread` marks history that cannot fit in a handoff, so its payload was never read. */
export type HandoffHistoryItem =
  | OrchestrationV2TurnItem
  | {
      readonly id: TurnItemId;
      readonly runId: RunId | null;
      readonly ordinal: number;
      readonly unread: true;
    };

export type ProviderSwitchHistoryItem =
  | HandoffHistoryItem
  | { readonly id: TurnItemId; readonly skipped: true };

const HANDOFF_HISTORY_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "dynamic_tool",
  "web_search",
  "error",
  "run_interrupt_result",
  "file_change",
  "proposed_plan",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

const HANDOFF_HISTORY_ITEM_TYPES_LIST = `(${HANDOFF_HISTORY_ITEM_TYPES.map((type) => `'${type}'`).join(",")})`;

const HANDOFF_TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "dynamic_tool",
  "web_search",
  "file_change",
] satisfies ReadonlyArray<(typeof HANDOFF_HISTORY_ITEM_TYPES)[number]>);

// A handoff holds at most 64 KB and a message's IDs and labels alone cost over 250 bytes, so the
// newest rows of one type can fill it. An older row could at best use leftover bytes, and reading
// them all loads gigabytes in a long thread.
const HANDOFF_TOOL_ITEMS_READ = 256;

/** The tool rows of `rows` (oldest first) that are too old to fit in a handoff. */
function toolRowsPastHandoff<Row extends { readonly type: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlySet<Row> {
  const past = new Set<Row>();
  const read = new Map<string, number>();
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!;
    if (!HANDOFF_TOOL_ITEM_TYPES.has(row.type)) continue;
    const count = read.get(row.type) ?? 0;
    if (count >= HANDOFF_TOOL_ITEMS_READ) past.add(row);
    else read.set(row.type, count + 1);
  }
  return past;
}

// Whole inputs of a long thread can exceed the heap before the handoff budget picks any.
const HANDOFF_COMMAND_INPUT_CHARS = 2_000;

// V8 slices retain the whole source string until selection finishes; a copy does not.
const copyText = (text: string) => Buffer.from(text, "utf16le").toString("utf16le");

const limitCommandInput = (text: string) =>
  text.length <= HANDOFF_COMMAND_INPUT_CHARS
    ? text
    : copyText(
        `${text.slice(0, HANDOFF_COMMAND_INPUT_CHARS).replace(/[\uD800-\uDBFF]$/u, "")}\n[truncated]`,
      );

// Fork visibility and coverage still need item identities, including items with no historical message.
function compactHandoffItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution": {
      // Keep one extra unit so limitCommandOutput still detects truncation.
      const keep = HANDOFF_COMMAND_OUTPUT_CHARS + 1;
      const { input, output, title } = item;
      return {
        ...item,
        input: limitCommandInput(input),
        // Some agents title a command with its whole text.
        title: title === null ? null : limitCommandInput(title),
        ...(output !== undefined && output.length > keep
          ? { output: copyText(output.slice(-keep)) }
          : {}),
      };
    }
    case "file_change": {
      const { diffStr: _diff, oldStr: _old, newStr: _new, ...paths } = item;
      return paths;
    }
    case "dynamic_tool": {
      const { output: _output, ...tool } = item;
      return { ...tool, input: null };
    }
    case "web_search":
      return item.results === undefined
        ? item
        : { ...item, results: item.results.map(({ url }) => (url === undefined ? {} : { url })) };
    case "reasoning":
      return { ...item, text: "" };
    case "subagent": {
      const { progress: _progress, ...task } = item;
      return { ...task, prompt: "", result: null };
    }
    default:
      return item;
  }
}

export interface ProjectionCheckpointCaptureContext {
  readonly run: OrchestrationV2Run | undefined;
  readonly rootNode: OrchestrationV2ExecutionNode | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  /**
   * Ordinals a runless baseline must not overwrite: ready snapshots, and missing checkpoints pinning
   * a run. Without file snapshots that run link is what rewind uses. Stale rows are rebaselined.
   */
  readonly preservedCheckpointOrdinals: ReadonlyArray<number>;
  /** Side chats share their parent's worktree and never snapshot it. */
  readonly sideChat: boolean;
  /** What resolves the tracked folders the thread reaches. */
  readonly thread: Pick<OrchestrationV2AppThread, "projectId" | "worktreePath"> | undefined;
  /** Every repository scope the thread has recorded so far. */
  readonly repositoryScopes: ReadonlyArray<OrchestrationV2CheckpointScope>;
  /** Repository scopes whose baseline for this run a runless baseline must not overwrite. */
  readonly repositoryScopesWithBaseline: ReadonlyArray<CheckpointScopeId>;
}

const RollbackTargetAttempts = Schema.Array(
  OrchestrationV2RunAttemptJsonSchema.mapFields(({ id, providerTurnId }) => ({
    id,
    providerTurnId,
  })),
);
const decodeRollbackTargetAttempts = Schema.decodeUnknownEffect(RollbackTargetAttempts);

export interface ProjectionCheckpointRollbackContext {
  readonly rewindHandoff?: OrchestrationV2ThreadProjection["contextHandoffs"][number] | undefined;
  readonly discardedInlineHandoffs?: ReadonlyArray<
    OrchestrationV2ThreadProjection["contextHandoffs"][number]
  >;
  readonly thread: OrchestrationV2AppThread;
  readonly providerThread: OrchestrationV2ProviderThread | undefined;
  readonly providerSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  readonly checkpoint: OrchestrationV2Checkpoint | undefined;
  readonly scope: OrchestrationV2CheckpointScope | undefined;
  readonly targetAttempt: (typeof RollbackTargetAttempts.Type)[number] | undefined;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly rolledBackAttemptIds: ReadonlyArray<RunAttemptId>;
  readonly runsToRollback: ReadonlyArray<OrchestrationV2Run>;
  readonly rootNodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  /** Task lists and proposed plans of the runs being rolled back that are not yet superseded. */
  readonly discardedPlans?: ReadonlyArray<OrchestrationV2PlanArtifact>;
  /** Ready checkpoints of the target scope and of repository scopes that the rollback discards. */
  readonly staleCheckpoints: ReadonlyArray<OrchestrationV2Checkpoint>;
  readonly hasActiveRun?: boolean;
}

export interface ProjectionProviderControlContext {
  readonly providerThread: OrchestrationV2ThreadProjection["providerThreads"][number] | undefined;
  readonly providerTurn: OrchestrationV2ProviderTurn | undefined;
  readonly attempt: OrchestrationV2ThreadProjection["attempts"][number] | undefined;
  readonly message: OrchestrationV2ConversationMessage | undefined;
  readonly run: OrchestrationV2Run | undefined;
}

export interface ProjectionProviderControlTarget {
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly attemptId?: RunAttemptId;
  readonly messageId?: MessageId;
  readonly includeRun?: true;
}

export type ProjectionPendingNativeRequests = Pick<
  OrchestrationV2ThreadProjection,
  "runtimeRequests" | "nodes" | "turnItems"
>;

export type ProjectionThreadProviderContext = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "providerSessions" | "providerThreads"
>;
export interface ProjectionRuntimeResponseContext {
  readonly request: OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined;
  readonly node: OrchestrationV2ThreadProjection["nodes"][number] | undefined;
  readonly item: OrchestrationV2ThreadProjection["turnItems"][number] | undefined;
  readonly session: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
}

export interface ProjectionRecordFilter {
  readonly providerThreadIds?: ReadonlyArray<ProviderThreadId>;
  /** Only provider threads visible to this thread with pending background tasks. */
  readonly providerThreadsWithPendingBackgroundTasksOnly?: true;
  readonly providerTurnIds?: ReadonlyArray<ProviderTurnId>;
  /** A null attempt selects runless provider turns. */
  readonly providerTurnAttemptId?: RunAttemptId | null;
  readonly providerTurnAttemptIds?: ReadonlyArray<RunAttemptId>;
  readonly attemptIds?: ReadonlyArray<RunAttemptId>;
  /** Archive and deletion need unfinished work and the parent runs of delegated tasks. */
  readonly forThreadClosure?: true;
  /** Limits loaded attempts to superseded attempts, through their partial index. */
  readonly supersededAttemptsOnly?: boolean;
  readonly checkpointIds?: ReadonlyArray<CheckpointId>;
  readonly messageRoles?: ReadonlyArray<OrchestrationV2ConversationMessage["role"]>;
  readonly recentMessageLimit?: number;
  readonly monitorNotificationsOnly?: boolean;
  /** User messages that are monitor notifications or delegated-completion wakes, through their partial index. */
  readonly delegatedTaskMessagesOnly?: true;
  readonly delegatedDeliveriesOnly?: true;
  readonly mailboxDelivery?: { readonly messageId: MessageId; readonly parentRunId: RunId };
  readonly fullHandoffOmittingItemId?: TurnItemId;
  readonly turnItemId?: TurnItemId;
  readonly turnItemRunId?: RunId;
  readonly messageIds?: ReadonlyArray<MessageId>;
  readonly messageRunIds?: ReadonlyArray<RunId>;
  readonly turnItemRunIds?: ReadonlyArray<RunId | null>;
  readonly turnItemNodeIds?: ReadonlyArray<NodeId>;
  readonly runIds?: ReadonlyArray<RunId>;
  /** Limits loaded runs to this thread's runs at or before `throughRunId`'s ordinal. */
  readonly throughRunId?: RunId;
  /** Stop keeps the live queue, latest runs, and older runs with work it still owns. */
  readonly stopRunIds?: ReadonlyArray<RunId>;
  /** Adds the live queue, active runs and pending restarts without reading a previous result. */
  readonly includeUnfinishedRuns?: true;
  /** Also includes completed runs bound to the selected child tasks. */
  readonly runDelegatedTaskIds?: ReadonlyArray<NodeId>;
  /** For each run in `runIds`, follows its earliest restart continuation at each hop. */
  readonly includeRestartContinuations?: true;
  /** Keeps only the run referenced by this message's current `run_id`. */
  readonly runForMessageId?: MessageId;
  /** Keeps only the earliest `user_message` turn item for this message, in ordinal then ID order. */
  readonly firstUserMessageItemForMessageId?: MessageId;
  /** Keeps only the earliest run started by this scheduled task message. */
  readonly scheduledRunMessageId?: MessageId;
  /** Reads through a status index and sorts the matches, so keep it to statuses few runs hold. */
  readonly runStatuses?: ReadonlyArray<OrchestrationV2Run["status"]>;
  /** Keeps the thread's highest-ordinal run even when `runStatuses` excludes it. */
  readonly includeLatestRun?: true;
  /** The thread's N highest-ordinal runs, plus any run `runStatuses` matches. Ignores `includeLatestRun`. */
  readonly latestRunLimit?: number;
  /** Keeps the run `latestExecutedRun` picks even when `runStatuses` excludes it. Ignores `includeLatestRun`. */
  readonly includeLatestExecutedRun?: true;
  /** Only the highest-ordinal run that started. */
  readonly latestStartedRunOnly?: true;
  /**
   * Only the run a fork starts from, with its provider thread, provider session, active attempt and
   * latest provider turn. `includeLatestExecutedRun` keeps that run too.
   */
  readonly forkSource?: {
    readonly point: OrchestrationV2ThreadForkSourcePoint;
    /**
     * Also the later runs with their attempts, and the provider thread's turns from the one before
     * the source turn on, without rolled-back ones. An adapter may fork from that earlier turn.
     */
    readonly withLaterWork?: true;
  };
  readonly providerTurnThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly runningProviderTurnsOnly?: true;
  /** Keeps the highest-ordinal turn of the selected provider thread. */
  readonly latestProviderTurnOnly?: true;
  /** Only the provider turn whose token usage was updated last. */
  readonly latestProviderTurnUsageOnly?: true;
  readonly runtimeRequestStatuses?: ReadonlyArray<OrchestrationV2RuntimeRequest["status"]>;
  readonly contextTransferStatuses?: ReadonlyArray<OrchestrationV2ContextTransfer["status"]>;
  readonly subagentIds?: ReadonlyArray<NodeId>;
  readonly subagentRunIds?: ReadonlyArray<RunId | null>;
  readonly subagentStatuses?: ReadonlyArray<OrchestrationV2Subagent["status"]>;
  readonly subagentChildThreadIds?: ReadonlyArray<ThreadId>;
  readonly subagentRemoteResult?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly shared?: true;
  };
  readonly nodeIds?: ReadonlyArray<NodeId>;
  readonly nodeRunId?: RunId | null;
  readonly turnItemRequestIds?: ReadonlyArray<RuntimeRequestId>;
  readonly turnItemTypes?: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
  readonly turnItemStatuses?: ReadonlyArray<OrchestrationV2TurnItem["status"]>;
  /** Keep app-owned tasks, live nodes, attempts of queued or preparing runs and workspace preparation commands. */
  readonly archiveWorkOnly?: true;
  readonly omitSettledLeafNodes?: boolean;
  /**
   * Skips ended subagents whose completion was acknowledged, delivered or disposed, unless their
   * run is active or `except` names them.
   */
  readonly omitSettledSubagents?: true | { readonly except: ReadonlyArray<NodeId> };
  /**
   * Also skips the provider thread of each subagent that `omitSettledSubagents: true` skips, and
   * with `omitSettledLeafNodes` its node. A provider thread that shares a provider session with
   * the thread stays.
   */
  readonly omitSettledSubagentRecords?: boolean;
  /**
   * Narrows attempts, nodes, messages, provider turns and prompts to live, queued, latest,
   * latest-executed, named and `keepMessageId` runs. Failed errors stay whole.
   * `turnItemTypes` does not apply unless another run/item filter is present or `runs` is omitted.
   */
  readonly recentCommandRuns?: {
    readonly keepRunIds: ReadonlyArray<RunId>;
    /** Keeps the run that already holds this message, for a message that is sent again. */
    readonly keepMessageId?: MessageId;
    /** Same-provider planning can omit completed runs superseded by a visible prompt. */
    readonly omitOlderCompletedRuns?: true | "dispatch";
  };
}

// Native child turns have no run. A run in that thread belongs to the user.
export const NATIVE_CHILD_STOP_FILTER = {
  nodeRunId: null,
  providerTurnAttemptId: null,
  subagentRunIds: [null],
  turnItemRunIds: [null],
  turnItemStatuses: ["pending", "running", "waiting"],
} as const satisfies ProjectionRecordFilter;

// A fork inherits its source's history before it has messages of its own,
// unless a portable handoff's budget left none of that history to deliver.
const inheritsForkConversation = ({
  thread,
  contextTransfers,
  contextHandoffs,
}: Pick<OrchestrationV2ThreadProjection, "thread" | "contextTransfers" | "contextHandoffs">) => {
  if (thread.forkedFrom?.type !== "run") return false;
  const resolution = contextTransfers.find(
    (transfer) => transfer.type === "fork" && transfer.targetThreadId === thread.id,
  )?.resolution;
  return (
    resolution?.strategy !== "portable_context" ||
    contextHandoffs.some(
      (handoff) =>
        handoff.id === resolution.contextHandoffId && (handoff.history?.messages.length ?? 0) > 0,
    )
  );
};

export type ProjectionRecordField = Exclude<
  keyof OrchestrationV2ThreadProjection,
  "thread" | "updatedAt" | "visibleTurnItems"
>;
export type ProjectionRecords<K extends ProjectionRecordField> = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | K
>;

/**
 * A page holds the oldest matches after `afterPosition`, or with `beforePosition`,
 * the newest matches before it. `itemId` ignores both bounds.
 */
export interface ProjectionTimelinePageOptions {
  readonly afterPosition?: number;
  readonly beforePosition?: number;
  readonly itemId?: TurnItemId;
  readonly attachmentId?: string;
  readonly view?: "messages" | "activity";
  readonly limit: number;
}
export interface ProjectionTimelinePage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly totalItems: number;
  /** Matches exist after the page. */
  readonly hasMore: boolean;
  /** Matches exist before the page. */
  readonly hasEarlier: boolean;
}

export interface ShellSnapshotOptions {
  readonly location?: "active" | "archive";
  readonly projectId?: ProjectId;
  readonly unsettledOnly?: boolean;
  /** Includes queued and silent runs. Check activityRunStatus on the resulting shells. */
  readonly activityCandidatesOnly?: boolean;
  /**
   * Only the threads sharing this thread's `lineage.rootThreadId`: the root, its forks, and their
   * subagent trees. The thread may be deleted: forks keep a deleted source's root.
   */
  readonly familyOf?: ThreadId;
  readonly worktreePath?: string;
  readonly threadIds?: ReadonlyArray<ThreadId>;
  readonly groupId?: string;
}

/** What a shell subscriber's trims read from an active thread, without building its shell. */
export interface ActiveShellIndexEntry extends Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "lineage"
  | "delegatedFrom"
  | "settledOverride"
  | "settledAt"
  | "pinnedAt"
  | "pinOrderKey"
  | "snoozedUntil"
> {
  /** False only when no run, request, work item, or watch can make the shell live. */
  readonly mayBeLive: boolean;
  /** Whether it delegated a task to a linked environment, whose clients nest that task under it. */
  readonly hasRemoteTasks: boolean;
}

/** What thread listings filter and order an active thread by, without building its shell. */
export type ActiveThreadListEntry = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "projectId"
  | "title"
  | "lineage"
  | "delegatedFrom"
  | "settledOverride"
  | "settledAt"
  | "snoozedUntil"
  | "updatedAt"
>;

export interface ActiveThreadPageQuery {
  readonly projectId: ProjectId | null;
  readonly cursor: number;
  readonly limit: number;
}

export interface ActiveThreadPage {
  readonly threads: ReadonlyArray<{ readonly id: ThreadId }>;
  readonly total: number;
}

export interface OlderSettledThreadsQuery {
  readonly before: OrchestrationV2OlderSettledCursor;
  readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly limit: number;
}

export interface OlderSettledThreadsListing {
  readonly threadIds: ReadonlyArray<ThreadId>;
  /** Only for `limit: 0`. */
  readonly counts: ReadonlyArray<OrchestrationV2OlderSettledCount>;
}

export interface ProjectionStoreV2Shape extends ProjectionRecoveryReads {
  readonly searchThreadStream: (
    input: OrchestrationV2SearchThreadInput,
  ) => Stream.Stream<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  readonly searchThread: (
    input: OrchestrationV2SearchThreadInput,
  ) => Effect.Effect<OrchestrationV2SearchThreadResult, ProjectionStoreV2Error>;
  readonly hasLiveForks: (threadId: ThreadId) => Effect.Effect<boolean, ProjectionStoreReadError>;
  /** Files deleting this thread reclaims, with deleted sources that only it kept alive. */
  readonly getThreadDeletionAttachmentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionStoreV2Error>;
  /** Every file the thread's own records reference. */
  readonly getThreadAttachmentIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<string>, ProjectionStoreV2Error>;
  /** Deletion keeps a thread's history through the last run a live fork shows. */
  readonly isRunShownByLiveFork: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getThreadHistoryPage: (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    workMode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
  ) => Effect.Effect<OrchestrationV2ThreadHistoryPage, ProjectionStoreV2Error>;
  readonly getTimelinePage: (
    threadId: ThreadId,
    options: ProjectionTimelinePageOptions,
  ) => Effect.Effect<ProjectionTimelinePage, ProjectionStoreV2Error>;
  readonly getMessageCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Bytes of tool output a transcript export is sure to hold, or 0 when it can fit in `limit`. */
  readonly getTranscriptByteFloor: (
    threadId: ThreadId,
    limit: number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getSubagentCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getRunCount: (threadId: ThreadId) => Effect.Effect<number, ProjectionStoreV2Error>;
  /** Child threads of the thread's app-owned tasks, in task order, without decoding the tasks. */
  readonly listAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /** The app-owned child threads that Stop can skip: no work of their own and no subagents. */
  readonly listIdleAppOwnedChildThreadIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /** The thread that delegated this app-owned task. */
  readonly findAppOwnedTaskThreadId: (
    taskId: NodeId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** Undeleted subagents and side chats in the thread's root family, archived or not, with their parent. */
  readonly listLiveNestedThreads: (
    threadId: ThreadId,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly parentThreadId: ThreadId }>,
    ProjectionStoreV2Error
  >;
  readonly listDelegatedDeliveryRunIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<RunId>, ProjectionStoreV2Error>;
  readonly hasPendingDelegatedCompletion: (
    childThreadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getNextTurnItemOrdinal: (
    threadId: ThreadId,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getTurnItem: (input: {
    readonly threadId: ThreadId;
    readonly itemId: TurnItemId;
  }) => Effect.Effect<OrchestrationV2TurnItem | null, ProjectionStoreV2Error>;
  readonly getMessagesById: (
    threadId: ThreadId,
    messageIds: ReadonlyArray<MessageId>,
  ) => Effect.Effect<
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>,
    ProjectionStoreV2Error
  >;
  readonly getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, ProjectionStoreV2Error>;

  readonly getForkSourceRunIds: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<RunId>, ProjectionStoreV2Error>;

  readonly apply: (
    event: OrchestrationV2DomainEvent,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  readonly prepareProgress?: (
    event: OrchestrationV2DomainEvent,
    payloadJson: string,
    ordinal?: Statement.Fragment,
  ) => Effect.Effect<ReadonlyArray<Statement.Statement<unknown>>, ProjectionStoreV2Error>;
  readonly applyStoredEvents: (
    events: ReadonlyArray<OrchestrationV2StoredEvent>,
  ) => Effect.Effect<void, ProjectionStoreV2Error>;
  readonly getPullRequestSnapshot: (options: {
    readonly threadId?: ThreadId;
    readonly settled?:
      | "none"
      | { readonly recent: number }
      | { readonly threadIds: ReadonlyArray<ThreadId> };
    readonly excludeSubagents?: boolean;
  }) => Effect.Effect<
    {
      readonly snapshotSequence: number;
      readonly threads: ReadonlyArray<PullRequestThread>;
    },
    ProjectionStoreV2Error
  >;
  readonly getAgentAwarenessSnapshot: (
    threadId?: ThreadId,
    options?: {
      /** Limits catch-up scans to active listed threads that may be live or completed after this UTC ISO cutoff, plus live subagent children. */
      readonly completedAfter?: string;
    },
  ) => Effect.Effect<
    { readonly threads: ReadonlyArray<AgentAwarenessThread> },
    ProjectionStoreV2Error
  >;
  readonly getShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>;
  readonly listLiveProjectThreadIds: (
    projectId: ProjectId,
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreReadError>;
  readonly getPendingHandoffSnapshot: () => Effect.Effect<
    { readonly threadIds: ReadonlyArray<ThreadId>; readonly snapshotSequence: number },
    ProjectionStoreV2Error
  >;
  readonly listActiveSubagentThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
  /** Threads that are not deleted, archived ones included. */
  readonly countThreads: () => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly findWelcomeThreadId: (
    projectId: ProjectId,
  ) => Effect.Effect<ThreadId | null, ProjectionStoreV2Error>;
  /** Every active thread, in shell order. */
  readonly listActiveShellIndex: () => Effect.Effect<
    ReadonlyArray<ActiveShellIndexEntry>,
    ProjectionStoreV2Error
  >;
  /**
   * Active threads, optionally limited to one project or to candidates for a live status.
   * `archived` lists archived threads instead.
   */
  readonly listActiveThreads: (
    projectId?: ProjectId,
    liveCandidatesOnly?: boolean,
    threadId?: ThreadId,
    archived?: boolean,
  ) => Effect.Effect<ReadonlyArray<ActiveThreadListEntry>, ProjectionStoreV2Error>;
  readonly listActiveThreadPage: (
    query: ActiveThreadPageQuery,
  ) => Effect.Effect<ActiveThreadPage, ProjectionStoreV2Error>;
  /** Older settled thread ids below a cursor, newest settle first, and per-project counts. */
  readonly listOlderSettledThreads: (
    query: OlderSettledThreadsQuery,
  ) => Effect.Effect<OlderSettledThreadsListing, ProjectionStoreV2Error>;
  /**
   * Callers that combine the shell with other reads run this inside their own
   * transaction and the returned decode after it commits, so the shared
   * connection is not held while thousands of rows are converted.
   */
  readonly readShellSnapshot: (
    options?: ShellSnapshotOptions,
  ) => Effect.Effect<
    Effect.Effect<OrchestrationV2ThreadShellSnapshot, ProjectionStoreV2Error>,
    ProjectionStoreV2Error
  >;
  readonly getThreadShell: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadShell | null, ProjectionStoreV2Error>;
  readonly hasProviderThread: (
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>;
  /** Like getThread, but a missing thread is null, so an expected miss is not an error span. */
  readonly findThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread | null, ProjectionStoreV2Error>;
  readonly getSettlementCandidates: (
    threadId?: ThreadId,
  ) => Effect.Effect<ReadonlyArray<ProjectionSettlementCandidate>, ProjectionStoreV2Error>;
  readonly getThreadsWithPullRequests: (
    threadId?: ThreadId,
    options?: { readonly includeArchived?: boolean },
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadPullRequests>, ProjectionStoreV2Error>;
  /** Titles of the given threads that exist, archived ones included. */
  readonly getThreadLinkMetadata: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, OrchestrationV2ThreadLinkMetadata>, ProjectionStoreV2Error>;
  readonly getThreadTitles: (
    threadIds: ReadonlyArray<ThreadId>,
  ) => Effect.Effect<Record<ThreadId, string>, ProjectionStoreV2Error>;
  readonly getThreadWorktreePaths: (options?: {
    readonly includeArchived?: boolean;
  }) => Effect.Effect<
    ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
    ProjectionStoreV2Error
  >;
  /**
   * Delegated tasks in a linked environment with work left for this one: no
   * result yet, or cancelled or stopped here without that stop reaching there,
   * including a Stop after the task had its result.
   */
  readonly getOpenRemoteDelegatedTasks: Effect.Effect<
    ReadonlyArray<{ readonly parentThreadId: ThreadId; readonly taskId: NodeId }>,
    ProjectionStoreV2Error
  >;
  readonly getTurnStartContext: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<
    Pick<
      OrchestrationV2ThreadProjection,
      | "thread"
      | "runs"
      | "attempts"
      | "nodes"
      | "providerSessions"
      | "providerThreads"
      | "providerTurns"
      | "messages"
      | "checkpointScopes"
      | "contextHandoffs"
      | "contextTransfers"
      | "turnItems"
    > & {
      readonly omittedCompletedRuns: boolean;
      readonly hasConversation: boolean;
      readonly routableSubagents: ReadonlyArray<ProjectionRoutableSubagent>;
    },
    ProjectionStoreV2Error
  >;
  /** Handoff candidates with command text shortened. Full inputs and outputs stay in the timeline. */
  readonly getTurnStartHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  /**
   * A thread's visible items as the full projection shows them, with payloads only for handoff
   * history rows (compacted as for a turn start). Builds a pull request's thread digest.
   * `unreadItems` counts the tool rows left out of `history` because they are too old to fit.
   */
  readonly getPullRequestThreadContext: (threadId: ThreadId) => Effect.Effect<
    {
      readonly thread: OrchestrationV2ThreadProjection["thread"];
      readonly runs: OrchestrationV2ThreadProjection["runs"];
      readonly visibleItems: ReadonlyArray<Pick<OrchestrationV2TurnItem, "threadId" | "runId">>;
      readonly history: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly unreadItems: number;
    },
    ProjectionStoreV2Error
  >;
  /** Includes non-message rows for fork visibility, summaries and coverage. */
  readonly getHandoffItems: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  /** `getHandoffItems` with tool rows too old to fit in a handoff left unread. */
  readonly getBoundedHandoffItems: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<HandoffHistoryItem>, ProjectionStoreV2Error>;
  /** Native occupancy counts full outputs, even when the next handoff only sends their tails. */
  readonly sumTurnStartHistory: (
    threadId: ThreadId,
    cost: (item: OrchestrationV2TurnItem) => number,
  ) => Effect.Effect<number, ProjectionStoreV2Error>;
  readonly getNodeErrorItems: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId | null,
  ) => Effect.Effect<
    ReadonlyArray<Extract<OrchestrationV2TurnItem, { readonly type: "error" }>>,
    ProjectionStoreV2Error
  >;
  /** `null` selects imported rows. */
  readonly getProviderSwitchHistory: (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId | null>,
  ) => Effect.Effect<ReadonlyArray<ProviderSwitchHistoryItem>, ProjectionStoreV2Error>;
  /** One page of a thread's items in `runIds`, newest first; `null` selects imported rows. */
  readonly getTurnItemTail: (
    threadId: ThreadId,
    input: {
      readonly runIds: ReadonlyArray<RunId | null>;
      readonly types: ReadonlyArray<OrchestrationV2TurnItem["type"]>;
      readonly limit: number;
      readonly before?: Pick<OrchestrationV2TurnItem, "ordinal" | "id"> | undefined;
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, ProjectionStoreV2Error>;
  readonly getInheritedBackgroundTurnItems: (input: {
    readonly threadId: ThreadId;
    readonly currentProviderThreadId: ProviderThreadId;
    readonly currentRunOrdinal: number;
  }) => Effect.Effect<ReadonlyArray<ProjectionInheritedBackgroundTurnItem>, ProjectionStoreV2Error>;
  readonly getThreadProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error>;
  readonly getPendingNativeRequests: (
    threadId: ThreadId,
    providerTurnId: ProviderTurnId,
    retained: ReadonlyArray<RuntimeRequestId>,
  ) => Effect.Effect<ProjectionPendingNativeRequests, ProjectionStoreV2Error>;
  readonly getPlan: (
    threadId: ThreadId,
    planId: PlanId,
  ) => Effect.Effect<OrchestrationV2PlanArtifact | undefined, ProjectionStoreV2Error>;
  readonly hasUnpairedRunInterruptRequest: (
    threadId: ThreadId,
    requestId: TurnItemId,
    resultId: TurnItemId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** Whether Stop reached the run. Reads one index entry, however long the thread is. */
  readonly hasRunInterruptRequest: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  /** One run and node with the run's provider thread, active attempt and provider turn, read together. */
  readonly getRunProviderRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "nodes" | "providerThreads" | "providerTurns" | "attempts">,
    ProjectionStoreV2Error
  >;
  /** The run and the existing item, regardless of its kind, from the same snapshot. */
  readonly getRunCardRecords: (
    threadId: ThreadId,
    runId: RunId,
    nodeId: NodeId,
    turnItemId: TurnItemId,
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "providerTurns" | "attempts"> & {
      readonly card: OrchestrationV2TurnItem | undefined;
    },
    ProjectionStoreV2Error
  >;
  readonly isNodeStored: (
    node: OrchestrationV2ExecutionNode,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getRuntimeRequest: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<
    OrchestrationV2ThreadProjection["runtimeRequests"][number] | undefined,
    ProjectionStoreV2Error
  >;
  readonly getProviderControlContext: (
    threadId: ThreadId,
    target: ProjectionProviderControlTarget,
  ) => Effect.Effect<ProjectionProviderControlContext, ProjectionStoreV2Error>;
  readonly getRunningTurnContext: (
    threadId: ThreadId,
  ) => Effect.Effect<
    Pick<ProjectionProviderControlContext, "run" | "providerThread" | "providerTurn">,
    ProjectionStoreV2Error
  >;
  readonly getThreadProviderContext: (
    threadId: ThreadId,
    targetInstanceId?: ProviderInstanceId,
  ) => Effect.Effect<ProjectionThreadProviderContext, ProjectionStoreV2Error>;
  /** Folders of each thread's unstopped sessions that serve one provider thread. */
  readonly getLiveSessionCwds: () => Effect.Effect<
    ReadonlyMap<ThreadId, ReadonlyArray<{ readonly cwd: string }>>,
    ProjectionStoreV2Error
  >;
  readonly getRuntimeResponseContext: (
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) => Effect.Effect<ProjectionRuntimeResponseContext, ProjectionStoreV2Error>;
  readonly getCheckpointContext: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionCheckpointContext, ProjectionStoreV2Error>;
  /** Every thread's checkpoint scope folders, unordered, read at once for restore checks. */
  readonly getCheckpointScopeCwds: () => Effect.Effect<
    ReadonlyMap<ThreadId, ReadonlyArray<{ readonly cwd: string }>>,
    ProjectionStoreV2Error
  >;
  /**
   * Every nondeleted thread for restore checks, active first in shell order, plus full shells
   * of the other threads whose stored worktree path equals `worktreePath` exactly.
   */
  readonly getRestoreIsolationThreads: (
    threadId: ThreadId,
    worktreePath: string,
  ) => Effect.Effect<
    {
      readonly threads: ReadonlyArray<RestoreIsolationThread>;
      readonly peers: ReadonlyArray<OrchestrationV2ThreadShell>;
    },
    ProjectionStoreV2Error
  >;
  readonly getCheckpointRefresh: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<ProjectionCheckpointRefresh, ProjectionStoreV2Error>;
  readonly getCheckpointCaptureContext: (
    threadId: ThreadId,
    target: { readonly runId: RunId; readonly scopeId: CheckpointScopeId },
    options?: { readonly preservedCheckpoints: "baselines" },
  ) => Effect.Effect<ProjectionCheckpointCaptureContext, ProjectionStoreV2Error>;
  readonly getCheckpointRollbackContext: (
    threadId: ThreadId,
    target: {
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
    },
  ) => Effect.Effect<ProjectionCheckpointRollbackContext, ProjectionStoreV2Error>;
  readonly getRunMessage: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2ConversationMessage | undefined, ProjectionStoreV2Error>;
  readonly getRun: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<OrchestrationV2Run | undefined, ProjectionStoreV2Error>;
  /**
   * One snapshot: the `windowSize` runs that ended last, unfinished runs, the runs of `taskIds` and
   * their wakes. `runsFloor` is set when older runs were left out; every run that ran after it is
   * in `runs`.
   */
  readonly getDelegatedChildControls: (
    threadId: ThreadId,
    input: { readonly taskIds: ReadonlyArray<NodeId>; readonly windowSize: number },
  ) => Effect.Effect<
    ProjectionRecords<"runs" | "messages" | "subagents" | "providerThreads" | "turnItems"> & {
      readonly runsFloor: OrchestrationV2Run | undefined;
    },
    ProjectionStoreV2Error
  >;
  readonly hasRunForDelegatedTask: (
    threadId: ThreadId,
    taskId: NodeId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly canStartQueuedRun: (
    threadId: ThreadId,
  ) => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly getHeldQueuedRuns: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2Run>, ProjectionStoreV2Error>;

  readonly getThreadSnapshot: (threadId: ThreadId) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
    },
    ProjectionStoreV2Error
  >;
  /** Context handoffs come without `history` and `delivery`; no window reader uses them. */
  readonly getThreadSnapshotWindow: (
    threadId: ThreadId,
    options: {
      readonly rowLimit: number;
      readonly userTurnLimit?: number | undefined;
      readonly deferWork?: boolean | DeferredWorkMode | undefined;
      readonly pruneOffWindowMessages?: boolean | undefined;
      readonly anchorItemId?: TurnItemId | undefined;
      readonly anchorThreadId?: ThreadId | undefined;
      readonly requiredRunId?: RunId | undefined;
      /** Look up the prompt of a turn too long for the window; see `detachedPrompt`. */
      readonly detachPrompt?: boolean | undefined;
    },
  ) => Effect.Effect<
    {
      readonly schemaVersion: number;
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
      /**
       * The newest user turn's prompt when the window holds only rows after it. Set only
       * with `detachPrompt`, on a thread of its own rows.
       */
      readonly detachedPrompt?: DetachedPrompt | undefined;
    },
    ProjectionStoreV2Error
  >;
}

export class ProjectionStoreV2 extends Context.Service<ProjectionStoreV2, ProjectionStoreV2Shape>()(
  "liverary-server/orchestration-v2/ProjectionStore/ProjectionStoreV2",
) {}

export { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./projectionPayloads.ts";
export { forkInheritedRunOrdinals, threadShellFromProjection } from "./projectionShell.ts";

export type AgentAwarenessThread = ProjectThreadAwarenessV2Input["thread"] &
  Pick<
    OrchestrationV2ThreadShell,
    | "projectId"
    | "creationSource"
    | "latestRunCompletedAt"
    | "archivedAt"
    | "snoozedUntil"
    | "snoozedAt"
    | "activeRunId"
    | "latestRunId"
    | "hasActionableProposedPlan"
    | "runningSubagentCount"
  >;

type ProjectionStoreServices = SqlClient.SqlClient | Digest.Digest;

/**
 * Adds back the finished step nodes that `StepRetention.deleteStepNodes` removed. Clients follow a
 * step's node to its attempt. A step without a run has no attempt, so its node stays gone.
 */
const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);

export const layer: Layer.Layer<ProjectionStoreV2, never, ProjectionStoreServices> = Layer.effect(
  ProjectionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const shell = makeProjectionShellReads(sql, yield* Digest.Digest);
    const { readShellRows, decodeShells, selectShellThreadRows, shellSnapshotReadError } = shell;
    const providerThreadHasPendingBackgroundTasks = sql`CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END`;

    /** For a query pinned to a covering index; `turnItemRunIdsMatch` would add a second one. */
    const runIdsMatchOnIndex = (runIds: ReadonlyArray<RunId | null>) => {
      const ids = runIds.filter((id) => id !== null);
      const inRuns = sql`run_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`;
      return ids.length < runIds.length ? sql`(run_id IS NULL OR ${inRuns})` : inRuns;
    };

    // Must match migration 172. Even a completed run can carry work owed to the next prompt.
    const turnStartExceptions = sql`(status <> 'completed' OR (json_valid(payload_json) AND (
      json_extract(payload_json, '$.freshContext') = 1
      OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
      OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped'
      OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1
    )))`;

    const lastRunsShownByLiveForks = (threadId: ThreadId, leavingForkId: ThreadId) =>
      sql<{ with_fork: number | null; without_fork: number | null }>`
        WITH RECURSIVE showing(thread_id, deleted_at, through) AS (
          SELECT fork.thread_id, fork.deleted_at, fork_run.ordinal
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS fork
            ON fork.thread_id = transfer.target_thread_id
          JOIN orchestration_v2_projection_runs AS fork_run
            ON fork_run.run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
          WHERE transfer.source_thread_id = ${threadId}
            AND transfer.type = 'fork'
            AND fork_run.thread_id = ${threadId}
            AND json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(fork.payload_json, '$.forkedFrom.threadId') = ${threadId}
            AND json_extract(fork.payload_json, '$.lineage.sideChat') IS NOT 1
          UNION
          SELECT child.thread_id, child.deleted_at, showing.through
          FROM showing
          JOIN orchestration_v2_projection_context_transfers AS transfer
            ON transfer.source_thread_id = showing.thread_id AND transfer.type = 'fork'
          JOIN orchestration_v2_projection_threads AS child
            ON child.thread_id = transfer.target_thread_id
          WHERE json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(child.payload_json, '$.forkedFrom.threadId') = showing.thread_id
            AND json_extract(child.payload_json, '$.lineage.sideChat') IS NOT 1
        )
        SELECT
          MAX(through) AS with_fork,
          MAX(CASE WHEN thread_id <> ${leavingForkId} THEN through END) AS without_fork
        FROM showing
        WHERE deleted_at IS NULL
      `.pipe(Effect.map((rows) => rows[0] ?? { with_fork: null, without_fork: null }));

    // SQLite uses the partial conversation index of migration 082 only for this exact predicate.
    const CONVERSATION_INDEX_EXCLUDED_TYPES = sql.literal(
      `(${DEFERRED_WORK_ITEM_TYPES.map((type) => `'${type}'`).join(", ")})`,
    );

    // Other node indexes also start with thread_id. Without this hint SQLite reads a thread's live
    // nodes through one of them and fetches every node of the thread to check its status. The
    // query must filter on the same status list as the index of migration 060.
    const LIVE_NODES_INDEX = sql.literal("INDEXED BY orchestration_v2_projection_nodes_live_idx");
    // An item's attempt has the same root as its node, or is the item's own node. A step whose
    // node is gone (see StepRetention) belongs to its run's last attempt.
    // Two lookups, because SQLite before 3.50 (Node 22.16) cannot order by an outer query's column.

    const turnItemRunIdsMatch = (threadId: ThreadId, runIds: ReadonlyArray<RunId | null>) => {
      const ids = runIds.filter((id): id is RunId => id !== null);
      const inRuns = sql`run_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`;
      if (!runIds.includes(null)) return sql`AND ${inRuns}`;
      if (ids.length === 0) return sql`AND run_id IS NULL`;
      return sql`AND rowid IN (
        SELECT rowid FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND ${inRuns}
        UNION ALL
        SELECT rowid FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND run_id IS NULL
      )`;
    };
    const turnFolds = makeProjectionTurnFolds(sql);
    const retainedWindowRows = makeProjectionWindowReader(
      sql,
      turnFolds,
      CONVERSATION_INDEX_EXCLUDED_TYPES,
    );
    const {
      readCommandPrompts,
      nodesOwningProviderThreads,
      delegatedTaskRunsMatch,
      delegatedDeliveryRunIds,
      getForkSourceRunIds,
      getThreadProjection,
      getThreadRecords,
      getRunProviderRecords,
      getRunCardRecords,
      getThreadSnapshot,
      getThreadSnapshotWindow,
    } = makeProjectionThreadReads(
      sql,
      LIVE_NODES_INDEX,
      shell.presentedShellRunId,
      retainedWindowRows,
    );

    const {
      endDeletedThreadProviderWork,
      getLimitRecoveryCandidates,
      getLimitRecoveryWakeAt,
      getRecoveryThreadIds,
      getUnreadableThreadIds,
      getRuntimeRecoveryProjection,
    } = makeProjectionRecoveryReads(sql, LIVE_NODES_INDEX);

    // Each turn start on a long thread decodes the same run rows again. Recent reads' rows stay
    // decoded by their exact JSON, so only new or changed rows decode; bounded to cap memory.
    // Each read refreshes only its first 1024 rows, so a longer thread cannot evict its own hits.
    const reuseTurnStartRows = <A, E>(decode: (json: string) => Effect.Effect<A, E>) => {
      const cached = new Map<string, A>();
      const read = (json: string): Effect.Effect<A, E> => {
        const decoded = cached.get(json);
        return decoded === undefined ? decode(json) : Effect.succeed(decoded);
      };
      return (threadId: ThreadId) => (rows: ReadonlyArray<PayloadRow>) =>
        Effect.map(decodeRows(read, threadId)(rows), (values) => {
          for (const [index, row] of rows.slice(0, 1024).entries()) {
            if (row.payload_json.length > 2048) continue;
            cached.delete(row.payload_json);
            cached.set(row.payload_json, values[index]!);
          }
          for (const json of cached.keys()) {
            if (cached.size <= 1024) break;
            cached.delete(json);
          }
          return values;
        });
    };
    const decodeStartRun = reuseTurnStartRows(decodeRunPayload);
    const decodeStartAttempt = reuseTurnStartRows(decodeRunAttemptPayload);
    const decodeStartTurn = reuseTurnStartRows(decodeProviderTurnPayload);

    const turnStartRecords = Effect.fn("ProjectionStore.turnStartRecords")(function* (
      threadId: ThreadId,
      runId: RunId,
      providerThread: OrchestrationV2ProviderThread | undefined,
      handoffs: OrchestrationV2ThreadProjection["contextHandoffs"],
    ) {
      const providerId = providerThread?.id;
      const nativeId = providerThread?.nativeThreadRef?.nativeId;
      const bounded = providerThread !== undefined && providerId !== undefined && nativeId != null;
      const runs = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
        WHERE ${bounded ? sql`+thread_id` : sql`thread_id`} = ${threadId}
        ${
          !bounded
            ? sql``
            : sql`AND run_id IN (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_turn_start_idx
          WHERE thread_id = ${threadId} AND ${turnStartExceptions}
          UNION ALL SELECT ${runId}
          UNION ALL SELECT value FROM json_each(${encodeIdList(handoffs.map((handoff) => handoff.targetRunId))})
          UNION ALL
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND ordinal = ${(providerThread.firstRunOrdinal ?? 0) - 1}
          UNION ALL
          SELECT run_id FROM (
            SELECT run_id FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
            WHERE thread_id = ${threadId} AND status = 'completed'
            ORDER BY ordinal DESC LIMIT 1
          )
          UNION ALL
          SELECT run_id FROM (
            SELECT run_id FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_last_executed_idx
            WHERE thread_id = ${threadId} AND status <> 'queued'
              AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              AND status = 'completed'
            ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC, run_id DESC LIMIT 1
          )
          UNION ALL
          SELECT run_id FROM (
            SELECT attempt.run_id FROM orchestration_v2_projection_provider_turns AS turn
              INDEXED BY orchestration_v2_projection_provider_turns_usage_idx
            CROSS JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = turn.run_attempt_id
            CROSS JOIN orchestration_v2_projection_runs AS source ON source.run_id = attempt.run_id
            WHERE EXISTS (
                SELECT 1 FROM orchestration_v2_projection_run_attempts AS latest_attempt
                WHERE latest_attempt.attempt_id = (
                  SELECT json_extract(payload_json, '$.activeAttemptId')
                  FROM orchestration_v2_projection_runs
                    INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
                  WHERE thread_id = ${threadId} AND status = 'completed'
                  ORDER BY ordinal DESC LIMIT 1
                )
                  AND latest_attempt.provider_thread_id = ${providerId}
                  AND json_extract(latest_attempt.payload_json, '$.nativeThreadId') = ${nativeId}
              )
              AND turn.provider_thread_id = ${providerId} AND json_extract(turn.payload_json, '$.tokenUsage') IS NOT NULL
              AND attempt.provider_thread_id = ${providerId} AND attempt.root_node_id = turn.node_id
              AND json_extract(attempt.payload_json, '$.nativeThreadId') = ${nativeId}
              AND source.status <> 'rolled_back'
            ORDER BY ${sql.literal(PROVIDER_TURN_USAGE_UPDATED_AT.replaceAll("payload_json", "turn.payload_json"))} DESC, turn.ordinal ASC LIMIT 1
          )
        )`
        }
        ORDER BY ordinal ASC
      `.pipe(Effect.flatMap(decodeStartRun(threadId)));
      const attempts = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_run_attempts
        WHERE ${bounded ? sql`+thread_id` : sql`thread_id`} = ${threadId}
        ${!bounded ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(runs.map((run) => run.id))}))`}
        ORDER BY run_id ASC, attempt_ordinal ASC
      `.pipe(Effect.flatMap(decodeStartAttempt(threadId)));
      const providerTurns = yield* sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_provider_turns
        WHERE ${bounded ? sql`+thread_id` : sql`thread_id`} = ${threadId}
        ${
          !bounded
            ? sql``
            : sql`AND rowid IN (
          SELECT rowid FROM orchestration_v2_projection_provider_turns
            INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
          WHERE run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(attempts.map((attempt) => attempt.id))}))
          UNION ALL SELECT rowid FROM (
            SELECT rowid FROM orchestration_v2_projection_provider_turns
            WHERE provider_thread_id = ${providerId} ORDER BY ordinal DESC LIMIT 1
          )
        )`
        }
        ORDER BY provider_thread_id ASC, ordinal ASC
      `.pipe(Effect.flatMap(decodeStartTurn(threadId)));
      return { runs, attempts, providerTurns, omittedCompletedRuns: bounded };
    });

    const getTurnStartContext: ProjectionStoreV2Shape["getTurnStartContext"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const nodes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_nodes
              -- Look up the root node by key, not every node in the thread.
              INDEXED BY sqlite_autoindex_orchestration_v2_projection_nodes_1
              WHERE thread_id = ${threadId} AND node_id IN (SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND run_id = ${runId}) ORDER BY node_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeNodePayload, threadId)));
            // Only the completed provider-native ones are routed, and routing only needs their IDs.
            const routableSubagents = yield* sql`
              SELECT child_thread_id AS "childThreadId", provider_thread_id AS "providerThreadId"
              FROM orchestration_v2_projection_subagents INDEXED BY orchestration_v2_projection_subagents_routable_idx
              WHERE thread_id = ${threadId} AND origin = 'provider_native' AND status = 'completed'
              ORDER BY subagent_id ASC
            `.pipe(Effect.flatMap(decodeRoutableSubagents));
            const providerThreads = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId} ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderThreadPayload, threadId)));
            const checkpointScopes = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId} AND scope_id IN ${sql.in(nodes.flatMap((node) => (node.checkpointScopeId === null ? [] : [node.checkpointScopeId])))} ORDER BY ordinal_within_parent ASC, scope_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeCheckpointScopePayload, threadId)));
            const contextHandoffs = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_handoffs
              WHERE thread_id = ${threadId} ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextHandoffPayload, threadId)));
            // The fork into this thread and the transfers its handoffs came from, not the thousands of delegated results.
            const contextTransfers = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_context_transfers
              WHERE (target_thread_id = ${threadId} AND type = 'fork')
                OR context_transfer_id IN (
                  SELECT json_extract(payload_json, '$.transferId')
                  FROM orchestration_v2_projection_context_handoffs WHERE thread_id = ${threadId}
                )
              ORDER BY rowid ASC
            `.pipe(Effect.flatMap(decodeRows(decodeContextTransferPayload, threadId)));
            const currentRunTurnItems = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
              -- Look up one run's items by key, not by walking the thread's whole history in ordinal order.
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
              WHERE thread_id = ${threadId} AND run_id = ${runId} ORDER BY ordinal ASC, turn_item_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
            const [current] = yield* sql<{ provider_thread_id: string | null }>`
              SELECT provider_thread_id FROM orchestration_v2_projection_runs
              WHERE run_id = ${runId} AND +thread_id = ${threadId}
            `;
            const providerThread = providerThreads.find(
              (candidate) => candidate.id === current?.provider_thread_id,
            );
            const recent = yield* turnStartRecords(
              threadId,
              runId,
              providerThread,
              contextHandoffs,
            );
            const deferred = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_messages
              INDEXED BY orchestration_v2_projection_messages_deferred_command_idx
              WHERE thread_id = ${threadId} AND ${sql.literal(DEFERRED_COMMAND_MESSAGE_CONDITION)}
              ORDER BY created_at ASC, message_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
            // A delivered ordinary prompt on this native session subsumes earlier completed
            // prompts for retry, interruption and ordinal decisions. A rewind or an unsent
            // command can expose the earlier history again.
            const last = recent.runs.findLast((source) => source.status === "completed");
            const starting = recent.runs.find((source) => source.id === runId);
            const accepted = recent.attempts.find((source) => source.id === last?.activeAttemptId);
            const lastTurn = recent.providerTurns.findLast(
              (turn) =>
                turn.runAttemptId === accepted?.id &&
                turn.providerThreadId === starting?.providerThreadId,
            );
            // Older versions stored delegated results as handoffs too. Turn starts never deliver those.
            const subagentResultTransferIds = new Set(
              contextTransfers
                .filter((transfer) => transfer.type === "subagent_result")
                .map((transfer) => transfer.id),
            );
            const needsHistory =
              recent.omittedCompletedRuns &&
              last !== undefined &&
              (starting === undefined ||
                starting.ordinal <= last.ordinal ||
                starting.manualContinuationOfRunId !== undefined ||
                last.providerThreadId !== starting.providerThreadId ||
                last.startedAt === null ||
                last.restartContinuationOfRunId !== undefined ||
                accepted?.startedAt == null ||
                accepted.providerThreadId !== starting.providerThreadId ||
                accepted.nativeThreadId !== providerThread?.nativeThreadRef?.nativeId ||
                lastTurn?.status !== "completed" ||
                lastTurn.promptDropped === true ||
                deferred.some(
                  (message) => message.id === last.userMessageId && isSlashCommandMessage(message),
                ) ||
                recent.runs.some(
                  (source) =>
                    (source.status === "rolled_back" && source.ordinal > last.ordinal) ||
                    (source.status === "completed" && runRanAfter(source, last)),
                ) ||
                contextHandoffs.some(
                  (handoff) =>
                    handoff.status === "ready" &&
                    (handoff.targetRunId === runId ||
                      handoff.delivery?.status === "pending" ||
                      (handoff.toProviderThreadId === starting.providerThreadId &&
                        handoff.delivery === undefined &&
                        (handoff.transferId == null ||
                          !subagentResultTransferIds.has(handoff.transferId)))),
                ) ||
                thread.pullRequests?.some(
                  (link) =>
                    link.endedWatch?.stoppedAt !== undefined &&
                    Date.parse(link.endedWatch.stoppedAt) >=
                      DateTime.toEpochMillis(last.requestedAt),
                ));
            const { runs, attempts, providerTurns, omittedCompletedRuns } = needsHistory
              ? yield* turnStartRecords(threadId, runId, undefined, contextHandoffs)
              : recent;
            // contextBoundaryOrdinal checks fresh-context prompts to ignore scheduled fresh runs.
            const freshContextRunIds = runs
              .filter((candidate) => candidate.freshContext === true && candidate.id !== runId)
              .map((candidate) => candidate.id);
            const freshContextPrompts =
              freshContextRunIds.length === 0
                ? []
                : yield* readCommandPrompts(threadId, freshContextRunIds);
            const turnItems =
              freshContextPrompts.length === 0
                ? currentRunTurnItems
                : [...currentRunTurnItems, ...freshContextPrompts].toSorted(
                    (left, right) =>
                      left.ordinal - right.ordinal ||
                      (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
                  );
            const providerSessions = yield* sql<PayloadRow>`
              SELECT sessions.payload_json FROM orchestration_v2_projection_provider_sessions AS sessions
              INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                ON bindings.provider_session_id = sessions.provider_session_id
              WHERE bindings.thread_id = ${threadId}
              ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
            `.pipe(Effect.flatMap(decodeRows(decodeProviderSessionPayload, threadId)));
            const run = runs.find((source) => source.id === runId);
            const unsentSource = unsentManualContinuationSource(run, {
              runs,
              attempts,
              providerTurns,
            });
            const messageIds = [run, unsentSource].flatMap((source) =>
              source === undefined ? [] : [source.userMessageId],
            );
            const messages = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE +thread_id = ${threadId} AND message_id IN ${sql.in(messageIds)}
            `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
            const conversation = yield* sql<{ present: number }>`
              SELECT EXISTS(
                SELECT 1 FROM orchestration_v2_projection_messages
                WHERE thread_id = ${threadId} AND role = 'user'
                    AND (lower(trim(json_extract(payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE})) <> '/compact'
                      OR json_array_length(payload_json, '$.attachments') > 0)
              ) AS present
            `;
            return {
              omittedCompletedRuns,
              hasConversation:
                conversation[0]?.present === 1 ||
                inheritsForkConversation({ thread, contextTransfers, contextHandoffs }),
              thread,
              runs,
              attempts,
              nodes,
              routableSubagents,
              providerSessions,
              providerThreads,
              providerTurns,
              messages: [
                ...deferred.filter((message) => !messageIds.includes(message.id)),
                ...messages,
              ].toSorted(
                (a, b) =>
                  DateTime.Order(a.createdAt, b.createdAt) ||
                  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
              ),
              checkpointScopes,
              contextHandoffs,
              contextTransfers,
              turnItems,
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    // Fetches payloads in key order, in pages of at most 1,024 rows or 4 MiB; one oversized item
    // can occupy a page on its own. Keys with null bytes are visited without a payload. Call inside
    // one transaction so rowids stay stable across pages.
    const visitPayloadPages = Effect.fnUntraced(function* <
      K extends { readonly rowid: number; readonly bytes: number | null },
      E,
    >(
      keys: ReadonlyArray<K>,
      visit: (key: K, payload: string | undefined) => Effect.Effect<void, E>,
    ) {
      for (let start = 0; start < keys.length;) {
        const ids: number[] = [];
        let bytes = 0;
        let end = start;
        while (end < keys.length && end - start < 1024) {
          const key = keys[end]!;
          if (key.bytes !== null) {
            if (ids.length && bytes + key.bytes > 4 * 1024 * 1024) break;
            bytes += key.bytes;
            ids.push(key.rowid);
          }
          end++;
        }
        const rows =
          ids.length === 0
            ? []
            : yield* sql<PayloadRow & { readonly rowid: number }>`
                  SELECT rowid, payload_json FROM orchestration_v2_projection_turn_items
                  WHERE rowid IN (SELECT value FROM json_each(${encodeRowIdList(ids)}))
                `;
        const payloads = new Map(rows.map((row) => [row.rowid, row.payload_json]));
        for (; start < end; start++) {
          const key = keys[start]!;
          yield* visit(key, payloads.get(key.rowid));
        }
      }
    });

    // Sort only keys, never payloads. A single SQLite snapshot keeps rowids stable across pages.
    const visitHistory = Effect.fn("ProjectionStore.visitHistory")(
      function* (
        threadId: ThreadId,
        runIds: ReadonlyArray<RunId | null> | undefined,
        options:
          | { readonly mode: "turn-start" | "all" }
          | {
              readonly mode: "switch" | "bounded";
              readonly leaveOut: (
                item: Exclude<ProviderSwitchHistoryItem, OrchestrationV2TurnItem>,
              ) => void;
            },
        visit: (item: OrchestrationV2TurnItem) => void,
      ) {
        const { mode } = options;
        if (mode !== "turn-start") {
          const threads =
            yield* sql`SELECT 1 FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
          if (!threads.length) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        }
        if (runIds?.length === 0) return;
        const eligible = sql`type IN ${sql.literal(HANDOFF_HISTORY_ITEM_TYPES_LIST)}`;
        if (!("leaveOut" in options)) {
          const keys = yield* sql<{ readonly rowid: number; readonly bytes: number }>`
            SELECT rowid, octet_length(payload_json) AS bytes
            FROM orchestration_v2_projection_turn_items
              ${mode === "turn-start" && runIds !== undefined ? sql`INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx` : sql``}
            WHERE thread_id = ${threadId}
              ${mode === "turn-start" ? sql`AND ${eligible}` : sql``}
              ${runIds === undefined ? sql`` : turnItemRunIdsMatch(threadId, runIds)}
            ORDER BY ${runIds === undefined ? sql`ordinal` : sql`+ordinal`} ASC, turn_item_id ASC
          `;
          return yield* visitPayloadPages(keys, (_key, payload) =>
            decodeTurnItemPayload(payload).pipe(Effect.map(visit)),
          );
        }
        // Even a payload's size costs a table read, so a covering index picks the rows before any
        // is measured. Runs are sought one by one: a walk between two distant runs reads every row
        // in between. Imported rows have no run to seek, and come with most of their thread.
        const seeksRuns = runIds !== undefined && !runIds.includes(null);
        const rows = yield* sql<{
          readonly rowid: number;
          readonly turn_item_id: string;
          readonly run_id: string | null;
          readonly type: string;
          readonly ordinal: number;
          readonly eligible: number;
        }>`
          SELECT rowid, turn_item_id, run_id, type, ordinal,
            ${mode === "switch" ? eligible : sql`1`} AS eligible
          FROM orchestration_v2_projection_turn_items
            ${seeksRuns ? sql`INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx` : sql`INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx`}
          WHERE thread_id = ${threadId} AND inline_work_output >= 0
            ${runIds === undefined ? sql`` : sql`AND ${runIdsMatchOnIndex(runIds)}`}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        const past = toolRowsPastHandoff(rows);
        const wanted = rows.filter((row) => row.eligible === 1 && !past.has(row));
        const sizes =
          wanted.length === 0
            ? []
            : yield* sql<{ readonly rowid: number; readonly bytes: number }>`
                SELECT rowid, octet_length(payload_json) AS bytes
                FROM orchestration_v2_projection_turn_items
                WHERE rowid IN (SELECT value FROM json_each(${encodeRowIdList(wanted.map((row) => row.rowid))}))
              `;
        const bytes = new Map(sizes.map((row) => [row.rowid, row.bytes]));
        yield* visitPayloadPages(
          rows.map((row) => {
            const key = { ...row, bytes: bytes.get(row.rowid) ?? null };
            return past.has(row) ? { ...key, unread: true } : key;
          }),
          (key, payload) => {
            if (key.bytes !== null) return decodeTurnItemPayload(payload).pipe(Effect.map(visit));
            const id = TurnItemId.make(key.turn_item_id);
            return Effect.sync(() =>
              options.leaveOut(
                "unread" in key
                  ? {
                      id,
                      runId: key.run_id === null ? null : RunId.make(key.run_id),
                      ordinal: key.ordinal,
                      unread: true,
                    }
                  : { id, skipped: true },
              ),
            );
          },
        );
      },
      (effect, threadId) =>
        sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getTurnStartHistory: ProjectionStoreV2Shape["getTurnStartHistory"] = Effect.fn(
      "ProjectionStore.getTurnStartHistory",
    )(function* (threadId, runIds) {
      const items: OrchestrationV2TurnItem[] = [];
      yield* visitHistory(threadId, runIds, { mode: "turn-start" }, (item) =>
        items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const getHandoffItems: ProjectionStoreV2Shape["getHandoffItems"] = Effect.fn(
      "ProjectionStore.getHandoffItems",
    )(function* (threadId, runIds) {
      const items: OrchestrationV2TurnItem[] = [];
      yield* visitHistory(threadId, runIds, { mode: "all" }, (item) =>
        items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const getBoundedHandoffItems: ProjectionStoreV2Shape["getBoundedHandoffItems"] = Effect.fn(
      "ProjectionStore.getBoundedHandoffItems",
    )(function* (threadId, runIds) {
      const items: HandoffHistoryItem[] = [];
      yield* visitHistory(
        threadId,
        runIds,
        {
          mode: "bounded",
          leaveOut: (item) => {
            if ("unread" in item) items.push(item);
          },
        },
        (item) => items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const sumTurnStartHistory: ProjectionStoreV2Shape["sumTurnStartHistory"] = Effect.fn(
      "ProjectionStore.sumTurnStartHistory",
    )(function* (threadId, cost) {
      let sum = 0;
      yield* visitHistory(threadId, undefined, { mode: "turn-start" }, (item) => {
        sum += cost(item);
      });
      return sum;
    });

    const getNodeErrorItems: ProjectionStoreV2Shape["getNodeErrorItems"] = Effect.fn(
      "ProjectionStore.getNodeErrorItems",
    )(
      function* (threadId, runId, nodeId) {
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          WHERE thread_id = ${threadId} AND type = 'error'
            AND run_id = ${runId} AND node_id IS ${nodeId}
          ORDER BY ordinal ASC, turn_item_id ASC
        `;
        const items = yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
        return items.filter((item) => item.type === "error");
      },
      (effect, threadId, _runId, _nodeId) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    const getProviderSwitchHistory: ProjectionStoreV2Shape["getProviderSwitchHistory"] = Effect.fn(
      "ProjectionStore.getProviderSwitchHistory",
    )(function* (threadId, runIds) {
      const items: ProviderSwitchHistoryItem[] = [];
      yield* visitHistory(
        threadId,
        runIds,
        { mode: "switch", leaveOut: (item) => items.push(item) },
        (item) => items.push(compactHandoffItem(item)),
      );
      return items;
    });

    const getTurnItemTail: ProjectionStoreV2Shape["getTurnItemTail"] = Effect.fn(
      "ProjectionStore.getTurnItemTail",
    )(
      function* (threadId, input) {
        const runIds = input.runIds.filter((id) => id !== null);
        if (input.runIds.length === 0 || input.types.length === 0) return [];
        // Migration 139's window index is walked backwards by ordinal and stops at the limit, so a
        // page costs its own rows however long the thread is. It holds run_id and type, so skipped
        // rows are rejected without a table read. A list of matching rowids (the run index, or a
        // UNION for imported rows) would be built in full before the limit applies.
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
          WHERE thread_id = ${threadId}
            AND inline_work_output >= 0
            AND type IN (SELECT value FROM json_each(${encodeIdList(input.types)}))
            AND ${runIdsMatchOnIndex(input.runIds)}
            ${input.before === undefined ? sql`` : sql`AND (ordinal, turn_item_id) < (${input.before.ordinal}, ${input.before.id})`}
            ${
              // Ends the walk at the runs' first rows once their items run out, instead of going
              // on through older history. Imported rows open the thread, so they need no bound.
              runIds.length < input.runIds.length
                ? sql``
                : sql`AND ordinal >= (
                    SELECT MIN((
                      SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value
                    ))
                    FROM json_each(${encodeIdList(runIds)}) AS wanted
                  )`
            }
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT ${input.limit}
        `;
        return yield* decodeRows(decodeTurnItemPayload, threadId)(rows);
      },
      (effect, threadId, _runIds) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getInheritedBackgroundTurnItems: ProjectionStoreV2Shape["getInheritedBackgroundTurnItems"] =
      Effect.fn("ProjectionStore.getInheritedBackgroundTurnItems")(
        function* (input) {
          return yield* sql.withTransaction(
            Effect.gen(function* () {
              const threads = yield* sql<{ readonly thread_id: string }>`
                SELECT thread_id FROM orchestration_v2_projection_threads
                WHERE thread_id = ${input.threadId} LIMIT 1
              `;
              if (threads.length === 0) {
                return yield* new ProjectionStoreThreadNotFoundError({ threadId: input.threadId });
              }
              const rows = yield* sql<{
                readonly turn_item_id: string;
                readonly run_id: string;
              }>`
                SELECT item.turn_item_id, item.run_id
                FROM orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
                INNER JOIN orchestration_v2_projection_runs AS run
                  ON run.thread_id = item.thread_id
                  AND run.run_id = item.run_id
                WHERE item.thread_id = ${input.threadId}
                  AND item.provider_thread_id = ${input.currentProviderThreadId}
                  AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND item.status IN ('pending', 'running', 'waiting')
                  AND item.run_id IS NOT NULL
                  AND run.ordinal < ${input.currentRunOrdinal}
                  AND run.status IN ('interrupted', 'failed', 'cancelled')
                ORDER BY item.ordinal ASC, item.turn_item_id ASC
              `;
              return rows.map((row): ProjectionInheritedBackgroundTurnItem => ({
                id: TurnItemId.make(row.turn_item_id),
                runId: RunId.make(row.run_id),
              }));
            }),
          );
        },
        (effect, input) => effect.pipe(Effect.mapError(controlReadError(input.threadId))),
      );

    const selectThread = (threadId: ThreadId) =>
      sql<ThreadPayloadRow>`
        SELECT payload_json, updated_at FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined ? Effect.succeed(null) : decodeThreadRow(rows[0]),
        ),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const getThread: ProjectionStoreV2Shape["getThread"] = Effect.fn("ProjectionStore.getThread")(
      function* (threadId) {
        const thread = yield* selectThread(threadId);
        if (thread === null) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        return thread;
      },
    );

    const findThread: ProjectionStoreV2Shape["findThread"] = Effect.fn(
      "ProjectionStore.findThread",
    )(selectThread);

    const hasProviderThread: ProjectionStoreV2Shape["hasProviderThread"] = Effect.fn(
      "ProjectionStore.hasProviderThread",
    )((threadId, providerThreadId) =>
      sql`
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE provider_thread_id = ${providerThreadId}
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      ),
    );

    const requireThread = Effect.fn("ProjectionStore.requireThread")(function* (
      threadId: ThreadId,
    ) {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1
      `;
      if (rows.length === 0) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
    });
    const getPendingNativeRequests: ProjectionStoreV2Shape["getPendingNativeRequests"] = (
      threadId,
      providerTurnId,
      retained,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<PayloadRow>`
              SELECT request.payload_json FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = ${threadId} AND request.provider_turn_id = ${providerTurnId}
                AND request.status = 'pending'
                AND ${sql.in("kind", ["user_input", ...ProviderRequestKind.literals])}
                -- A nested approval points to the top-level child even if that child has
                -- finished. Only the provider knows whether the descendant is still waiting.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes node
                  JOIN orchestration_v2_projection_subagents child ON child.subagent_id = node.parent_node_id
                  WHERE node.node_id = request.node_id AND node.thread_id = request.thread_id
                    AND node.kind = 'approval_request' AND child.thread_id = request.thread_id
                )
            `;
            const kept = new Set(retained);
            const runtimeRequests = (yield* decodeRows(
              decodeRuntimeRequestPayload,
              threadId,
            )(rows)).filter(
              (request) => request.responseCapability.type !== "message" && !kept.has(request.id),
            );
            if (runtimeRequests.length === 0) return { runtimeRequests, nodes: [], turnItems: [] };
            const nodeIds = runtimeRequests.map((request) => request.nodeId);
            const nodeRows = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_nodes
              WHERE thread_id = ${threadId} AND ${sql.in("node_id", nodeIds)}
                AND kind IN ('approval_request', 'user_input_request')
            `;
            const itemRows = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND provider_turn_id = ${providerTurnId}
                AND type IN ('approval_request', 'user_input_request')
                AND status IN ('pending', 'running', 'waiting')
            `;
            const requestIds = new Set(runtimeRequests.map((request) => request.id));
            return {
              runtimeRequests,
              nodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              turnItems: (yield* decodeRows(decodeTurnItemPayload, threadId)(itemRows)).filter(
                (item) =>
                  (item.type === "user_input_request" || item.type === "approval_request") &&
                  requestIds.has(item.requestId),
              ),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getPlan: ProjectionStoreV2Shape["getPlan"] = (threadId, planId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
          WHERE thread_id = ${threadId} AND plan_id = ${planId}`;
            return rows[0] === undefined ? undefined : yield* decodePlanJson(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const hasUnpairedRunInterruptRequest: ProjectionStoreV2Shape["hasUnpairedRunInterruptRequest"] =
      Effect.fn("ProjectionStore.hasUnpairedRunInterruptRequest")(
        function* (threadId, requestId, resultId) {
          const rows = yield* sql<{ pending: number }>`
        SELECT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${requestId} AND status <> 'cancelled'
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND turn_item_id = ${resultId} AND status <> 'cancelled'
        ) AS pending
      `;
          return rows[0]?.pending === 1;
        },
        (effect, threadId, _requestId, _resultId) =>
          effect.pipe(Effect.mapError(controlReadError(threadId))),
      );

    const hasRunInterruptRequest: ProjectionStoreV2Shape["hasRunInterruptRequest"] = Effect.fn(
      "ProjectionStore.hasRunInterruptRequest",
    )(
      function* (threadId, runId) {
        yield* requireThread(threadId);
        // The literal type lets SQLite use the partial stop-request index.
        const rows = yield* sql<{ readonly found: number }>`
          SELECT 1 AS found FROM orchestration_v2_projection_turn_items
            INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND type = 'run_interrupt_request' AND status <> 'cancelled'
          LIMIT 1`;
        return rows.length > 0;
      },
      (effect, threadId, _runId) =>
        sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
    );

    const isNodeStored: ProjectionStoreV2Shape["isNodeStored"] = Effect.fn(
      "ProjectionStore.isNodeStored",
      { attributes: routineSpan },
    )(
      function* (node) {
        const payloadJson = yield* encodeNodePayload(node);
        const cache = (yield* ProviderBatchProjectionState)?.nodeReads;
        if (cache?.has(node.id)) return cache.get(node.id) === payloadJson;
        const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_nodes WHERE node_id = ${node.id}
        `;
        cache?.set(node.id, rows[0]?.payload_json);
        return rows[0]?.payload_json === payloadJson;
      },
      (effect, node) => effect.pipe(Effect.mapError(controlReadError(node.threadId))),
    );

    const getRuntimeRequest: ProjectionStoreV2Shape["getRuntimeRequest"] = (threadId, requestId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runtime_requests
          WHERE thread_id = ${threadId} AND runtime_request_id = ${requestId}
        `;
            return rows[0] === undefined
              ? undefined
              : yield* decodeRuntimeRequestPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getProviderControlContext: ProjectionStoreV2Shape["getProviderControlContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const [threadRows, turnRows, attemptRows, messageRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId} AND (
              thread_id = ${threadId}
              OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId})
            )`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND provider_turn_id = ${target.providerTurnId}`,
              target.attemptId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_run_attempts
              WHERE thread_id = ${threadId} AND attempt_id = ${target.attemptId}`,
              target.messageId === undefined
                ? Effect.succeed([] as ReadonlyArray<PayloadRow>)
                : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND message_id = ${target.messageId}`,
            ]);
            const providerThread =
              threadRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(threadRows[0].payload_json);
            const providerTurn =
              turnRows[0] === undefined
                ? undefined
                : yield* decodeProviderTurnPayload(turnRows[0].payload_json);
            const attempt =
              attemptRows[0] === undefined
                ? undefined
                : yield* decodeRunAttemptPayload(attemptRows[0].payload_json);
            const message =
              messageRows[0] === undefined
                ? undefined
                : yield* decodeMessagePayload(messageRows[0].payload_json);
            let run: OrchestrationV2Run | undefined;
            if (
              (target.messageId !== undefined || target.includeRun) &&
              providerTurn?.runAttemptId != null
            ) {
              const rows = yield* sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE +thread_id = ${threadId}
                AND run_id = (
                  SELECT run_id FROM orchestration_v2_projection_run_attempts
                  WHERE attempt_id = ${providerTurn.runAttemptId} AND thread_id = ${threadId}
                )
                AND json_extract(payload_json, '$.activeAttemptId') = ${providerTurn.runAttemptId}`;
              if (rows[0] !== undefined) run = yield* decodeRunPayload(rows[0].payload_json);
            }
            return { providerThread, providerTurn, attempt, message, run };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunningTurnContext: ProjectionStoreV2Shape["getRunningTurnContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
          WHERE thread_id = ${threadId} AND status = 'running' ORDER BY ordinal ASC LIMIT 1`;
            const run =
              rows[0] === undefined ? undefined : yield* decodeRunPayload(rows[0].payload_json);
            if (run === undefined)
              return { run, providerThread: undefined, providerTurn: undefined };
            const threadRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads WHERE provider_thread_id = ${run.providerThreadId}`;
            const turnRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
          WHERE provider_thread_id = ${run.providerThreadId}
            AND run_attempt_id = ${run.activeAttemptId}
            AND node_id = ${run.rootNodeId}
            AND status = 'running'`;
            return {
              run,
              providerThread:
                threadRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(threadRows[0].payload_json),
              providerTurn:
                turnRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderTurnPayload(turnRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getThreadProviderContext: ProjectionStoreV2Shape["getThreadProviderContext"] = (
      threadId,
      targetInstanceId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const sessionRows = yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId}
          ORDER BY session.updated_at ASC, session.provider_session_id ASC
        `;
            const threadRows =
              targetInstanceId === undefined
                ? []
                : yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_provider_threads
          WHERE provider_thread_id = ${thread.activeProviderThreadId}
             OR provider_thread_id = (
               SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
               WHERE thread_id = ${threadId} AND owner_node_id IS NULL
                 AND provider_instance_id = ${targetInstanceId}
               ORDER BY updated_at DESC, provider_thread_id ASC LIMIT 1
             )
          ORDER BY updated_at ASC, provider_thread_id ASC
        `;
            return {
              thread,
              providerSessions: yield* decodeRows(
                decodeProviderSessionPayload,
                threadId,
              )(sessionRows),
              providerThreads: yield* decodeRows(decodeProviderThreadPayload, threadId)(threadRows),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRuntimeResponseContext: ProjectionStoreV2Shape["getRuntimeResponseContext"] = (
      threadId,
      requestId,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const request = yield* getRuntimeRequest(threadId, requestId);
            if (request === undefined)
              return { request, node: undefined, item: undefined, session: undefined };
            const nodeRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId}`;
            const itemRows =
              yield* sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${request.nodeId} AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
            const sessionRows =
              request.responseCapability.type !== "live"
                ? []
                : yield* sql<PayloadRow>`
          SELECT session.payload_json FROM orchestration_v2_projection_provider_sessions AS session
          JOIN orchestration_v2_projection_provider_session_bindings AS binding
            ON binding.provider_session_id = session.provider_session_id
          WHERE binding.thread_id = ${threadId} AND session.provider_session_id = ${request.responseCapability.providerSessionId}`;
            return {
              request,
              node:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              item:
                itemRows[0] === undefined
                  ? undefined
                  : yield* decodeTurnItemPayload(itemRows[0].payload_json),
              session:
                sessionRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointContext: ProjectionStoreV2Shape["getCheckpointContext"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threads = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId} LIMIT 1
          `;
            if (threads.length === 0) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            // Select checkpoint metadata only; diffs need neither transcripts nor large run/checkpoint JSON.
            const [runs, checkpointScopes, checkpoints] = yield* Effect.all([
              sql`
              SELECT run_id AS id, ordinal, status
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
              ORDER BY ordinal ASC
            `,
              sql`
              SELECT scope_id AS id, run_id AS "runId", kind,
                json_extract(payload_json, '$.cwd') AS cwd,
                json_extract(payload_json, '$.label') AS label,
                json_extract(payload_json, '$.repositoryPath') AS "repositoryPath"
              FROM orchestration_v2_projection_checkpoint_scopes
              WHERE thread_id = ${threadId}
              ORDER BY ordinal_within_parent ASC, scope_id ASC
            `,
              sql`
              SELECT scope_id AS "scopeId", run_id AS "runId",
                ordinal_within_scope AS "ordinalWithinScope",
                app_run_ordinal AS "appRunOrdinal", status,
                json_extract(payload_json, '$.ref') AS ref
              FROM orchestration_v2_projection_checkpoints
              WHERE thread_id = ${threadId}
              ORDER BY scope_id ASC, ordinal_within_scope ASC
            `,
            ]);
            return yield* decodeCheckpointContext({ runs, checkpointScopes, checkpoints });
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointRefresh: ProjectionStoreV2Shape["getCheckpointRefresh"] = Effect.fn(
      "ProjectionStore.getCheckpointRefresh",
    )(
      function* (threadId, runId) {
        return yield* sql.withTransaction(
          Effect.gen(function* () {
            const threads = yield* sql<{
              readonly thread_id: string;
              readonly run_ordinal: number | null;
            }>`
              SELECT t.thread_id, r.ordinal AS run_ordinal
              FROM orchestration_v2_projection_threads t
              LEFT JOIN orchestration_v2_projection_runs r
                ON r.run_id = ${runId} AND r.thread_id = t.thread_id
              WHERE t.thread_id = ${threadId}
              LIMIT 1
            `;
            const thread = threads[0];
            if (thread === undefined) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            const runOrdinal = thread.run_ordinal;
            const rows = yield* sql`
              SELECT s.scope_id AS id,
                json_extract(s.payload_json, '$.cwd') AS cwd,
                ${
                  runOrdinal === null
                    ? sql`NULL`
                    : sql`CASE WHEN json_type(s.payload_json, '$.repositoryPath') = 'text'
                THEN (
                  SELECT 1 FROM orchestration_v2_projection_checkpoints c
                  WHERE c.scope_id = s.scope_id
                    AND c.ordinal_within_scope = ${runOrdinal}
                    AND +c.thread_id = s.thread_id
                    AND c.run_id = ${runId}
                  LIMIT 1
                ) END`
                } AS matched
              FROM orchestration_v2_projection_checkpoint_scopes s
              WHERE s.thread_id = ${threadId}
              ORDER BY s.ordinal_within_parent ASC, s.scope_id ASC
            `;
            const decoded = yield* decodeCheckpointRefreshRows(rows);
            return {
              scopes: decoded.map((scope) => ({
                id: scope.id,
                cwd: scope.cwd,
                hasCheckpointForRun: scope.matched !== null,
              })),
            };
          }),
        );
      },
      (effect, threadId, _runId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const getCheckpointCaptureContext: ProjectionStoreV2Shape["getCheckpointCaptureContext"] = (
      threadId,
      target,
      options,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const threadRows = yield* sql<{
              readonly side_chat: number | null;
              readonly project_id: ProjectId;
              readonly worktree_path: string | null;
            }>`
          SELECT json_extract(payload_json, '$.lineage.sideChat') AS side_chat,
            json_extract(payload_json, '$.projectId') AS project_id,
            json_extract(payload_json, '$.worktreePath') AS worktree_path
          FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId} LIMIT 1`;
            if (threadRows[0] === undefined) {
              return yield* new ProjectionStoreThreadNotFoundError({ threadId });
            }
            const runRows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${target.runId}`;
            const run =
              runRows[0] === undefined
                ? undefined
                : yield* decodeRunPayload(runRows[0].payload_json);
            const preservedCheckpoint = sql`(status = 'ready' OR (status IN ('missing', 'error') AND run_id IS NOT NULL))`;
            const [
              nodeRows,
              scopeRows,
              providerRows,
              preservedRows,
              repositoryScopeRows,
              repositoryBaselineRows,
            ] = yield* Effect.all([
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND node_id = ${run?.rootNodeId ?? null}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${run?.providerThreadId ?? null}
              AND (thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}))`,
              sql<{ readonly ordinal: number }>`SELECT ordinal_within_scope AS ordinal
            FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}
              AND ${preservedCheckpoint}
              ${
                options?.preservedCheckpoints === "baselines"
                  ? sql`AND ordinal_within_scope IN (0, ${run === undefined ? null : Math.max(0, run.ordinal - 1)})`
                  : sql``
              }`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND kind = 'manual' ORDER BY scope_id ASC`,
              sql<{ readonly scope_id: CheckpointScopeId }>`SELECT scope_id
            FROM orchestration_v2_projection_checkpoints
            WHERE +thread_id = ${threadId}
              AND ordinal_within_scope = ${Math.max(0, (run?.ordinal ?? 0) - 1)}
              AND scope_id IN (SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
                WHERE thread_id = ${threadId} AND kind = 'manual')
              AND ${preservedCheckpoint}`,
            ]);
            return {
              run,
              rootNode:
                nodeRows[0] === undefined
                  ? undefined
                  : yield* decodeNodePayload(nodeRows[0].payload_json),
              scope:
                scopeRows[0] === undefined
                  ? undefined
                  : yield* decodeCheckpointScopePayload(scopeRows[0].payload_json),
              providerThread:
                providerRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(providerRows[0].payload_json),
              preservedCheckpointOrdinals: preservedRows.map(({ ordinal }) => ordinal),
              sideChat: threadRows[0].side_chat === 1,
              thread: {
                projectId: threadRows[0].project_id,
                worktreePath: threadRows[0].worktree_path,
              },
              repositoryScopes: yield* decodeRows(
                decodeCheckpointScopePayload,
                threadId,
              )(repositoryScopeRows),
              repositoryScopesWithBaseline: repositoryBaselineRows.map((row) => row.scope_id),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getCheckpointRollbackContext: ProjectionStoreV2Shape["getCheckpointRollbackContext"] = (
      threadId,
      target,
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const thread = yield* getThread(threadId);
            const [providerRows, checkpointRows, scopeRows] = yield* Effect.all([
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE provider_thread_id = ${target.providerThreadId}
              AND (thread_id = ${threadId}
                OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                OR provider_thread_id IN (SELECT provider_thread_id FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}))`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND checkpoint_id = ${target.checkpointId}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId} AND scope_id = ${target.scopeId}`,
            ]);
            const providerThread =
              providerRows[0] === undefined
                ? undefined
                : yield* decodeProviderThreadPayload(providerRows[0].payload_json);
            const checkpoint =
              checkpointRows[0] === undefined
                ? undefined
                : yield* decodeCheckpointPayload(checkpointRows[0].payload_json);
            const scope =
              scopeRows[0] === undefined
                ? undefined
                : yield* decodeCheckpointScopePayload(scopeRows[0].payload_json);
            const context: ProjectionCheckpointRollbackContext = {
              thread,
              providerThread,
              checkpoint,
              scope,
              discardedInlineHandoffs: [],
              providerSession: undefined,
              targetAttempt: undefined,
              providerTurns: [],
              rolledBackAttemptIds: [],
              runsToRollback: [],
              rootNodes: [],
              staleCheckpoints: [],
            };
            if (
              providerThread === undefined ||
              providerThread.providerSessionId === null ||
              checkpoint === undefined ||
              scope === undefined ||
              checkpoint.scopeId !== scope.id ||
              checkpoint.status === "stale" ||
              providerThread.id !== thread.activeProviderThreadId ||
              providerThread.providerInstanceId !== thread.modelSelection.instanceId
            )
              return context;

            const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
            let rewindHandoff: ProjectionCheckpointRollbackContext["rewindHandoff"];
            if (scope.kind === "root_run" && isIntermediateCheckpointBaseline(checkpoint)) {
              const rows = yield* sql<{ source: string; handoff: string }>`
                SELECT source.payload_json AS source, handoff.payload_json AS handoff
                FROM orchestration_v2_projection_runs AS source
                JOIN orchestration_v2_projection_runs AS destination
                  ON destination.thread_id = source.thread_id AND destination.ordinal = source.ordinal + 1
                JOIN orchestration_v2_projection_context_handoffs AS handoff
                  ON handoff.context_handoff_id = json_extract(destination.payload_json, '$.contextHandoffId')
                WHERE source.thread_id = ${threadId} AND source.ordinal = ${targetOrdinal}
                  AND source.status = 'failed' AND handoff.thread_id = source.thread_id
                  AND json_extract(destination.payload_json, '$.rootNodeId') = ${checkpoint.nodeId}
              `;
              if (rows[0] !== undefined) {
                rewindHandoff = findProviderHandoffAtRewindBoundary(
                  providerThread,
                  yield* decodeRunPayload(rows[0].source),
                  [yield* decodeContextHandoffPayload(rows[0].handoff)],
                );
              }
            }
            const [
              attemptRows,
              runRows,
              activeRunRows,
              sessionRows,
              rolledBackAttempts,
              staleRows,
            ] = yield* Effect.all([
              sql`SELECT attempt.attempt_id AS id, attempt.provider_turn_id AS "providerTurnId"
            FROM orchestration_v2_projection_run_attempts AS attempt
            JOIN orchestration_v2_projection_runs AS run
              ON attempt.attempt_id = json_extract(run.payload_json, '$.activeAttemptId')
            WHERE run.thread_id = ${threadId} AND run.ordinal = ${targetOrdinal}
              AND run.status != 'rolled_back' AND attempt.thread_id = ${threadId}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId} AND ordinal > ${targetOrdinal}
              AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
            ORDER BY ordinal ASC`,
              sql<{ readonly active: number }>`SELECT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
              AND status IN ('running', 'waiting')
          ) AS active`,
              sql<PayloadRow>`SELECT session.payload_json
            FROM orchestration_v2_projection_provider_sessions AS session
            JOIN orchestration_v2_projection_provider_session_bindings AS binding
              ON binding.provider_session_id = session.provider_session_id
            WHERE binding.thread_id = ${threadId}
              AND session.provider_session_id = ${providerThread.providerSessionId}`,
              sql<{ readonly id: RunAttemptId }>`SELECT attempt.attempt_id AS id
            FROM orchestration_v2_projection_runs AS run
              INDEXED BY orchestration_v2_projection_runs_thread_status_idx
            CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
              ON attempt.run_id = run.run_id
            WHERE run.thread_id = ${threadId} AND run.status = 'rolled_back'
              AND attempt.thread_id = ${threadId}`,
              sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_checkpoints
            WHERE thread_id = ${threadId} AND status <> 'stale'
              -- Baselines carry no app run ordinal; theirs is the run's ordinal.
              AND ((scope_id = ${scope.id}
                  AND COALESCE(app_run_ordinal, ordinal_within_scope) > ${targetOrdinal})
                -- Repository checkpoints carry no app run ordinal; theirs is the run's ordinal.
                OR (ordinal_within_scope > ${targetOrdinal} AND scope_id IN (
                  SELECT scope_id FROM orchestration_v2_projection_checkpoint_scopes
                  WHERE thread_id = ${threadId} AND kind = 'manual')))
            ORDER BY scope_id = ${scope.id} DESC, scope_id ASC, ordinal_within_scope ASC`,
            ]);
            const targetAttempt = (yield* decodeRollbackTargetAttempts(attemptRows))[0];
            const runsToRollback = yield* decodeRows(decodeRunPayload, threadId)(runRows);
            const rolledBackRunIds = runsToRollback.map((run) => run.id);
            const [nodeRows, turnRows, discardedInlineHandoffRows, discardedPlanRows] =
              yield* Effect.all([
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_nodes
            WHERE thread_id = ${threadId} AND ${sql.in(
              "node_id",
              runsToRollback.map((run) => run.rootNodeId),
            )}
            ORDER BY node_id ASC`,
                sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE thread_id = ${threadId} AND (
              provider_thread_id = ${providerThread.id}
              OR provider_turn_id = ${targetAttempt?.providerTurnId ?? null}
              OR run_attempt_id = ${targetAttempt?.id ?? null})
            ORDER BY provider_thread_id ASC, ordinal ASC`,
                rolledBackRunIds.length === 0
                  ? Effect.succeed<ReadonlyArray<PayloadRow>>([])
                  : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_context_handoffs
            WHERE thread_id = ${threadId}
              AND to_provider_thread_id = ${providerThread.id}
              AND json_extract(payload_json, '$.delivery.status') = 'inline'
              AND (
                json_extract(payload_json, '$.delivery.runId') IN ${sql.in(rolledBackRunIds)}
                OR (
                  json_extract(payload_json, '$.delivery.runId') IS NULL
                  AND target_run_id IN ${sql.in(rolledBackRunIds)}
                )
              )
            ORDER BY rowid ASC`,
                rolledBackRunIds.length === 0
                  ? Effect.succeed<ReadonlyArray<PayloadRow>>([])
                  : sql<PayloadRow>`SELECT payload_json FROM orchestration_v2_projection_plans
            WHERE thread_id = ${threadId} AND status <> 'superseded'
              AND run_id IN ${sql.in(rolledBackRunIds)}
            ORDER BY plan_id ASC`,
              ]);
            return {
              ...context,
              rewindHandoff,
              discardedPlans: yield* decodeRows(decodePlanJson, threadId)(discardedPlanRows),
              discardedInlineHandoffs: yield* decodeRows(
                decodeContextHandoffPayload,
                threadId,
              )(discardedInlineHandoffRows),
              targetAttempt,
              runsToRollback,
              hasActiveRun: activeRunRows[0]?.active === 1,
              providerSession:
                sessionRows[0] === undefined
                  ? undefined
                  : yield* decodeProviderSessionPayload(sessionRows[0].payload_json),
              rolledBackAttemptIds: rolledBackAttempts.map(({ id }) => id),
              rootNodes: yield* decodeRows(decodeNodePayload, threadId)(nodeRows),
              providerTurns: yield* decodeRows(decodeProviderTurnPayload, threadId)(turnRows),
              staleCheckpoints: yield* decodeRows(decodeCheckpointPayload, threadId)(staleRows),
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRunMessage: ProjectionStoreV2Shape["getRunMessage"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json FROM orchestration_v2_projection_messages AS message
          JOIN orchestration_v2_projection_runs AS run
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
          WHERE run.thread_id = ${threadId} AND run.run_id = ${runId}
            AND message.thread_id = ${threadId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodeMessagePayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getDelegatedChildControls: ProjectionStoreV2Shape["getDelegatedChildControls"] = (
      threadId,
      { taskIds, windowSize },
    ) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const records = yield* getThreadRecords(
              threadId,
              ["messages", "subagents", "providerThreads", "turnItems"],
              {
                messageRoles: ["user"],
                delegatedTaskMessagesOnly: true,
                turnItemTypes: ["user_message", "notification"],
                turnItemStatuses: ["pending"],
              },
            );
            // Spells migration 84's order and predicate so the window walks that index.
            const windowRows = yield* sql<PayloadRow & { readonly completed_at: string | null }>`
              SELECT payload_json, completed_at FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status <> 'queued'
                AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
              ORDER BY (completed_at IS NULL) DESC, completed_at DESC, ordinal DESC, run_id DESC
              LIMIT ${windowSize}
            `;
            const window = yield* decodeRows(decodeRunPayload, threadId)(windowRows);
            const last = window.length < windowSize ? undefined : window.at(-1);
            const floorCompletedAt = windowRows.at(-1)?.completed_at ?? null;
            // A window ending in unfinished runs bounds nothing, so read the whole thread.
            const floor = floorCompletedAt === null ? undefined : last;
            const rest = yield* (
              last !== undefined && floor === undefined
                ? sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}`
                : sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              UNION
              SELECT payload_json FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND ${delegatedTaskRunsMatch(taskIds)}
              UNION
              -- Unstarted cancelled runs are outside the window's index.
              SELECT payload_json FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'cancelled'
                ${floor === undefined ? sql`` : sql`AND (completed_at IS NULL OR completed_at >= ${floorCompletedAt})`}`
            ).pipe(Effect.flatMap(decodeRows(decodeRunPayload, threadId)));
            const runs = new Map([...window, ...rest].map((run) => [run.id, run]));
            const requested = new Set<RunId>();
            for (;;) {
              const wakeRunIds = [
                ...new Set(
                  records.messages.flatMap((message) =>
                    message.runId !== null &&
                    message.delegatedCompletion !== undefined &&
                    runs.has(message.delegatedCompletion.parentRunId) &&
                    !runs.has(message.runId) &&
                    !requested.has(message.runId)
                      ? [message.runId]
                      : [],
                  ),
                ),
              ];
              if (wakeRunIds.length === 0) break;
              for (const id of wakeRunIds) requested.add(id);
              const wakes = yield* getThreadRecords(threadId, ["runs"], { runIds: wakeRunIds });
              for (const run of wakes.runs) runs.set(run.id, run);
            }
            return {
              ...records,
              runs: [...runs.values()].toSorted((a, b) => a.ordinal - b.ordinal),
              runsFloor: floor,
            };
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getRun: ProjectionStoreV2Shape["getRun"] = (threadId, runId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<PayloadRow>`
          SELECT payload_json FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND thread_id = ${threadId}`;
            return rows[0] === undefined
              ? undefined
              : yield* decodeRunPayload(rows[0].payload_json);
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const hasRunForDelegatedTask: ProjectionStoreV2Shape["hasRunForDelegatedTask"] = (
      threadId,
      taskId,
    ) =>
      sql`
        SELECT 1 FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_delegated_task_idx
        WHERE thread_id = ${threadId} AND json_valid(payload_json)
          AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
          AND json_extract(payload_json, '$.delegatedTaskId') = ${taskId}
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError(controlReadError(threadId)),
      );

    const canStartQueuedRun: ProjectionStoreV2Shape["canStartQueuedRun"] = (threadId) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* requireThread(threadId);
            const rows = yield* sql<{ readonly ready: number }>`
          SELECT 1 AS ready FROM orchestration_v2_projection_threads AS thread
          WHERE thread.thread_id = ${threadId} AND thread.archived_at IS NULL AND thread.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'queued'
                AND json_extract(payload_json, '$.queueHeld') IS NOT 1)
            AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId}
                AND status IN ('preparing', 'starting', 'running', 'waiting'))`;
            return rows.length > 0;
          }),
        )
        .pipe(Effect.mapError(controlReadError(threadId)));

    const getHeldQueuedRuns: ProjectionStoreV2Shape["getHeldQueuedRuns"] = (threadId) =>
      sql<PayloadRow>`
        SELECT payload_json FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
        WHERE thread_id = ${threadId} AND status = 'queued'
          AND json_extract(payload_json, '$.queueHeld') IS 1
        ORDER BY ordinal ASC
      `.pipe(
        Effect.flatMap(decodeRows(decodeRunPayload, threadId)),
        Effect.mapError(controlReadError(threadId)),
      );

    const getMessageCount: ProjectionStoreV2Shape["getMessageCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    // Settled tool output reaches the export unchanged, so its text bytes are a floor (active
    // commands are excluded because live-tail overlay can shorten them). Other stored bytes are not
    // a floor: decoding drops fields; rolled-back runs hide rows; inherited fork rows only add.
    // Payload parsing runs only when tool rows exceed `limit`.
    const getTranscriptByteFloor: ProjectionStoreV2Shape["getTranscriptByteFloor"] = (
      threadId,
      limit,
    ) =>
      sql<{ bytes: number }>`
        WITH tool_rows AS (
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND (
              type = 'dynamic_tool'
              OR (type = 'command_execution' AND status NOT IN ('pending', 'running', 'waiting'))
            )
            AND (run_id IS NULL OR run_id NOT IN (
              SELECT run_id FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status = 'rolled_back'
            ))
        )
        SELECT CASE
          WHEN (SELECT COALESCE(SUM(octet_length(payload_json)), 0) FROM tool_rows) <= ${limit}
            THEN 0
          -- A running total stops at the row that passes the limit instead of parsing every output.
          ELSE COALESCE((
            SELECT total FROM (
              SELECT SUM(bytes) OVER (ROWS UNBOUNDED PRECEDING) AS total FROM (
                -- json_valid is false past SQLite's nesting limit, where json_tree would fail.
                SELECT CASE WHEN json_valid(payload_json) THEN (
                  SELECT COALESCE(SUM(octet_length(leaf.value)), 0)
                  FROM json_tree(tool_rows.payload_json, '$.output') AS leaf
                  WHERE leaf.type = 'text'
                ) ELSE 0 END AS bytes
                FROM tool_rows
              )
            )
            WHERE total > ${limit}
            LIMIT 1
          ), 0)
        END AS bytes
      `.pipe(
        Effect.map((rows) => rows[0]?.bytes ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getRunCount: ProjectionStoreV2Shape["getRunCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const getSubagentCount: ProjectionStoreV2Shape["getSubagentCount"] = (threadId) =>
      sql<{
        count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => rows[0]?.count ?? 0),
        Effect.mapError(controlReadError(threadId)),
      );
    const listAppOwnedChildThreadIds: ProjectionStoreV2Shape["listAppOwnedChildThreadIds"] = (
      threadId,
    ) =>
      sql<{ readonly child_thread_id: string }>`SELECT child_thread_id
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ORDER BY COALESCE(started_at, ''), subagent_id ASC`.pipe(
        Effect.map((rows) => [...new Set(rows.map((row) => ThreadId.make(row.child_thread_id)))]),
        Effect.mapError(controlReadError(threadId)),
      );
    // Stricter than Stop's own check, which still decides for every child this leaves out. A child
    // with a missing or unreadable thread row is left out too.
    const listIdleAppOwnedChildThreadIds: ProjectionStoreV2Shape["listIdleAppOwnedChildThreadIds"] =
      (threadId) =>
        sql<{ readonly thread_id: string }>`
        SELECT t.thread_id
        FROM (
          SELECT DISTINCT child_thread_id FROM orchestration_v2_projection_subagents
          WHERE thread_id = ${threadId} AND origin = 'app_owned' AND child_thread_id IS NOT NULL
        ) AS child
        CROSS JOIN orchestration_v2_projection_threads AS t ON t.thread_id = child.child_thread_id
        WHERE CASE WHEN json_valid(t.payload_json)
            THEN COALESCE(json_type(t.payload_json, '$.limitRecovery'), 'null') = 'null'
              AND NOT EXISTS (
                SELECT 1 FROM json_each(t.payload_json, '$.pullRequests') AS link
                WHERE CASE WHEN link.type = 'object'
                  THEN json_type(link.value, '$.watch') IS NOT NULL
                  ELSE 1 END
              )
            ELSE 0 END
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_subagents AS nested
            WHERE nested.thread_id = t.thread_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs AS live
            WHERE live.thread_id = t.thread_id
              AND live.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
          )
          AND COALESCE((
            SELECT latest.status FROM orchestration_v2_projection_runs AS latest
            WHERE latest.thread_id = t.thread_id
            ORDER BY latest.ordinal DESC LIMIT 1
          ), '') NOT IN ('cancelled', 'failed')
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE thread_id = t.thread_id
              AND CASE WHEN json_valid(payload_json)
                THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                ELSE 0 END
          )
          AND NOT EXISTS (
            SELECT 1 FROM orchestration_v2_projection_turn_items AS item
              INDEXED BY orchestration_v2_projection_turn_items_active_ordinal_idx
            WHERE item.thread_id = t.thread_id
              AND item.status IN ('pending', 'running', 'waiting')
          )
          AND t.thread_id NOT IN (
            SELECT thread_id FROM orchestration_v2_projection_provider_threads
              INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
            WHERE thread_id IS NOT NULL AND ${providerThreadHasPendingBackgroundTasks}
          )
          AND t.thread_id NOT IN (
            SELECT owner.thread_id FROM orchestration_v2_projection_nodes AS owner
            WHERE owner.node_id IN (
              SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
              WHERE owner_node_id IS NOT NULL AND ${providerThreadHasPendingBackgroundTasks}
            )
          )`.pipe(
          Effect.map((rows) => rows.map((row) => ThreadId.make(row.thread_id))),
          Effect.mapError(controlReadError(threadId)),
        );
    // Subagents and side chats share their parent's root, so the root index bounds the read.
    const listLiveNestedThreads: ProjectionStoreV2Shape["listLiveNestedThreads"] = (threadId) =>
      sql<{ readonly thread_id: string; readonly parent_thread_id: string }>`SELECT
          t.thread_id,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id
        FROM orchestration_v2_projection_threads t
        WHERE CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = (
            SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
            FROM orchestration_v2_projection_threads member
            WHERE member.thread_id = ${threadId}
          )
          AND t.deleted_at IS NULL
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            OR json_extract(t.payload_json, '$.lineage.sideChat') = 1)
        ORDER BY t.thread_id`.pipe(
        Effect.map((rows) =>
          rows.map((row) => ({
            threadId: ThreadId.make(row.thread_id),
            parentThreadId: ThreadId.make(row.parent_thread_id),
          })),
        ),
        Effect.mapError(controlReadError(threadId)),
      );
    const listDelegatedDeliveryRunIds: ProjectionStoreV2Shape["listDelegatedDeliveryRunIds"] = (
      threadId,
    ) =>
      sql<{
        readonly run_id: string;
      }>`${delegatedDeliveryRunIds(threadId)} ORDER BY ordinal ASC`.pipe(
        Effect.map((rows) => rows.map((row) => RunId.make(row.run_id))),
        Effect.mapError(controlReadError(threadId)),
      );

    const hasPendingDelegatedCompletion: ProjectionStoreV2Shape["hasPendingDelegatedCompletion"] =
      Effect.fn("ProjectionStore.hasPendingDelegatedCompletion")((childThreadId) =>
        sql`SELECT 1 FROM orchestration_v2_projection_subagents AS task
        LEFT JOIN orchestration_v2_projection_runs AS owner ON owner.run_id = task.run_id
        WHERE task.child_thread_id = ${childThreadId} AND task.origin = 'app_owned'
          AND (json_extract(task.payload_json, '$.result') IS NULL
            OR (task.completion_delivery_state = 'claimed'
              AND json_extract(owner.payload_json, '$.delegatedCompletion.disposition') = 'open'
              AND json_type(owner.payload_json, '$.delegatedCompletion.delivery') = 'object'))
        LIMIT 1`.pipe(
          Effect.map((rows) => rows.length > 0),
          Effect.mapError(controlReadError(childThreadId)),
        ),
      );
    const getNextTurnItemOrdinal: ProjectionStoreV2Shape["getNextTurnItemOrdinal"] = (threadId) =>
      sql<{ ordinal: number | null }>`SELECT MAX(ordinal) AS ordinal
        FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}`.pipe(
        Effect.map((rows) => (rows[0]?.ordinal ?? 0) + 1),
        Effect.mapError(controlReadError(threadId)),
      );

    const getTurnItem: ProjectionStoreV2Shape["getTurnItem"] = ({ threadId, itemId }) =>
      sql<{ payload_json: string }>`SELECT payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId} AND thread_id = ${threadId}`.pipe(
        Effect.flatMap((rows) =>
          rows[0] === undefined
            ? Effect.succeed(null)
            : decodeTurnItemPayload(rows[0].payload_json),
        ),
        Effect.flatMap((item) => {
          if (item?.type !== "notification" || item.detail?.trim() || item.runId === null) {
            return Effect.succeed(item);
          }
          const prefix = truncatedCommandNotificationPrefix(item);
          if (prefix === undefined) return Effect.succeed(item);
          // The legacy notice has no command ID. A unique prefix within the same run is enough.
          return sql<{ command: string }>`
            SELECT DISTINCT trim(json_extract(payload_json, '$.input'), ${JAVASCRIPT_TRIM_WHITESPACE}) AS command
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND run_id = ${item.runId}
              AND ordinal < ${item.ordinal} AND type = 'command_execution'
              AND provider_thread_id IS ${item.providerThreadId}
              AND substr(ltrim(json_extract(payload_json, '$.input'), ${JAVASCRIPT_TRIM_WHITESPACE}), 1, length(${prefix})) = ${prefix}
            LIMIT 2
          `.pipe(
            Effect.map((commands) =>
              commands.length === 1 ? { ...item, detail: commands[0]!.command } : item,
            ),
          );
        }),
        Effect.mapError(controlReadError(threadId)),
      );

    const isRunShownByLiveFork: ProjectionStoreV2Shape["isRunShownByLiveFork"] = Effect.fn(
      "ProjectionStore.isRunShownByLiveFork",
    )(
      function* (threadId, runId) {
        const shown = yield* lastRunsShownByLiveForks(threadId, threadId);
        const rows = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND run_id = ${runId} AND ordinal <= ${shown.with_fork}
        `;
        return rows.length > 0;
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    // A row with no run predates every run (-1), so any live fork shows it.
    const runOrdinalBetween = (runIdColumn: string, from: number, through: number) => sql`
      COALESCE((
        SELECT run.ordinal FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = ${sql.literal(runIdColumn)}
      ), -1) BETWEEN ${from} AND ${through}
    `;

    const runAttachmentIds = Effect.fn("ProjectionStore.runAttachmentIds")(function* (
      threadId: ThreadId,
      from: number,
      through: number,
    ) {
      const hasRenderMarker = sql`(item.payload_json LIKE '%htmlRender%'
        OR item.payload_json LIKE ${`%${MCP_APP_OUTPUT_KEY}%`}
          OR item.payload_json LIKE ${`%${RECORDED_MCP_APP_OUTPUT_KEY}%`}
        OR item.payload_json LIKE '%preview_recording_stop%')`;
      const itemInRuns = runOrdinalBetween("item.run_id", from, through);
      // A window that skips early runs is usually a few runs, so check the run first and
      // skip reading the other runs' large tool outputs. CASE keeps SQLite to that order.
      const isRenderInRuns =
        from <= -1
          ? sql`${hasRenderMarker} AND ${itemInRuns}`
          : sql`CASE WHEN ${itemInRuns} THEN ${hasRenderMarker} ELSE 0 END`;
      const [messages, answerFiles] = yield* Effect.all([
        sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.thread_id = ${threadId}
        AND ${runOrdinalBetween("message.run_id", from, through)}
    `,
        sql<{ id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_turn_items AS item,
        json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
        json_each(question.value) AS attachment
      WHERE item.thread_id = ${threadId}
        AND item.type = 'user_input_request'
        AND ${runOrdinalBetween("item.run_id", from, through)}
    `,
      ]);
      // Any output that quotes a marker matches, such as source code an agent read, so the
      // matches can total gigabytes. Keep only the ids of each page.
      const renders: string[] = [];
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const keys = yield* sql<{ readonly rowid: number; readonly bytes: number }>`
            SELECT item.rowid AS rowid, octet_length(item.payload_json) AS bytes
            FROM orchestration_v2_projection_turn_items AS item
            WHERE item.thread_id = ${threadId}
              AND item.type = 'dynamic_tool'
              AND ${isRenderInRuns}
          `;
          yield* visitPayloadPages(keys, (_key, payload) =>
            Effect.sync(() => {
              if (payload === undefined) return;
              const { toolName, output } = parseEncodedPayload(payload);
              renders.push(
                ...threadHtmlRenderAttachmentIds(threadId, [
                  { toolName: typeof toolName === "string" ? toolName : null, output },
                ]),
              );
            }),
          );
        }),
      );
      return [...messages.map((row) => row.id), ...answerFiles.map((row) => row.id), ...renders];
    });

    const getThreadAttachmentIds: ProjectionStoreV2Shape["getThreadAttachmentIds"] = Effect.fn(
      "ProjectionStore.getThreadAttachmentIds",
    )(
      function* (threadId) {
        return [...new Set(yield* runAttachmentIds(threadId, -1, Number.MAX_SAFE_INTEGER))];
      },
      (effect, threadId) =>
        effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
    );

    const hasLiveForks: ProjectionStoreV2Shape["hasLiveForks"] = (threadId) =>
      sql<{ readonly found: number }>`
        WITH RECURSIVE forks(thread_id) AS (
          SELECT ${threadId}
          UNION
          SELECT child.thread_id
          FROM orchestration_v2_projection_threads AS child
          JOIN forks ON json_extract(child.payload_json, '$.forkedFrom.threadId') = forks.thread_id
          WHERE json_extract(child.payload_json, '$.forkedFrom.type') = 'run'
            AND json_extract(child.payload_json, '$.lineage.sideChat') IS NOT 1
        )
        SELECT 1 AS found FROM orchestration_v2_projection_threads
        WHERE thread_id IN (SELECT thread_id FROM forks WHERE thread_id <> ${threadId})
          AND deleted_at IS NULL
        LIMIT 1
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
      );

    const getThreadDeletionAttachmentIds: ProjectionStoreV2Shape["getThreadDeletionAttachmentIds"] =
      Effect.fn("ProjectionStore.getThreadDeletionAttachmentIds")(function* (threadId) {
        const attachments = new Set<string>();
        const seen = new Set<ThreadId>();
        let owner = yield* getThread(threadId);
        while (owner.deletedAt !== null && !seen.has(owner.id)) {
          seen.add(owner.id);
          // A surviving fork retains the owner's complete files, including its inherited ancestors.
          if (yield* hasLiveForks(owner.id)) break;
          for (const id of yield* getThreadAttachmentIds(owner.id)) attachments.add(id);
          const fork = inheritedRunFork(owner);
          if (fork === null) break;
          owner = yield* getThread(fork.threadId);
        }
        return [...attachments];
      });

    const getMessagesById = Effect.fn("ProjectionStore.getMessagesById")(
      function* (threadId: ThreadId, messageIds: ReadonlyArray<MessageId>) {
        if (messageIds.length === 0)
          return new Map<MessageId, OrchestrationV2ConversationMessage>();
        const rows = yield* sql<PayloadRow>`
          SELECT message.payload_json
          FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS requested
          CROSS JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = requested.value
          WHERE message.thread_id = ${threadId}
        `;
        const messages = yield* decodeRows(decodeMessagePayload, threadId)(rows);
        return new Map(messages.map((message) => [message.id, message]));
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

    const timeline = makeProjectionTimeline(sql, getThreadRecords, getForkSourceRunIds);

    const getPullRequestThreadContext: ProjectionStoreV2Shape["getPullRequestThreadContext"] =
      Effect.fn("ProjectionStore.getPullRequestThreadContext")(
        function* (threadId) {
          const index = yield* timeline.readTimelineIndex(threadId, new Set());
          const { thread, runs } = yield* getThreadRecords(threadId, ["runs"]);
          const eligible = new Set<string>(HANDOFF_HISTORY_ITEM_TYPES);
          const rows = index.visible.flatMap(({ item, synthetic }) =>
            synthetic === undefined && item.rowid !== undefined && eligible.has(item.type)
              ? [{ rowid: item.rowid, type: item.type }]
              : [],
          );
          const past = toolRowsPastHandoff(rows);
          const rowids = rows.flatMap((row) => (past.has(row) ? [] : [row.rowid]));
          const sizes =
            rowids.length === 0
              ? []
              : yield* sql<{ readonly rowid: number; readonly bytes: number }>`
                  SELECT item.rowid AS rowid, octet_length(item.payload_json) AS bytes
                  FROM json_each(${encodeRowIdList(rowids)}) AS wanted
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.rowid = wanted.value`;
          const bytes = new Map(sizes.map((row) => [row.rowid, row.bytes]));
          const history: OrchestrationV2TurnItem[] = [];
          // A key with no row has no payload, and its decode fails the read.
          yield* visitPayloadPages(
            rowids.map((rowid) => ({ rowid, bytes: bytes.get(rowid) ?? 0 })),
            (_key, payload) =>
              decodeTurnItemPayload(payload).pipe(
                Effect.map((item) => history.push(compactHandoffItem(item))),
              ),
          );
          return {
            thread,
            runs,
            visibleItems: index.visible.map(({ item }) => ({
              threadId: item.threadId,
              runId: item.runId,
            })),
            history,
            unreadItems: past.size,
          };
        },
        (effect, threadId) =>
          sql
            .withTransaction(effect)
            .pipe(
              Effect.mapError((cause) =>
                isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
                  ? cause
                  : new ProjectionStoreReadError({ threadId, cause }),
              ),
            ),
      );

    const { searchThread, searchThreadStream } = yield* makeThreadFind((threadId) =>
      timeline
        .readSnapshotTimelineIndex(threadId, false)
        .pipe(Effect.map((index) => index.visible)),
    );

    const { getThreadHistoryPage, getTimelinePage } = makeProjectionHistoryReads(
      sql,
      timeline,
      turnFolds,
      CONVERSATION_INDEX_EXCLUDED_TYPES,
    );

    const { apply, applyStoredEvents } = makeProjectionEventWriter(
      sql,
      getThread,
      timeline.invalidateTimeline,
    );

    const getRestoreIsolationThreads = Effect.fn("ProjectionStore.getRestoreIsolationThreads")(
      function* (threadId: ThreadId, worktreePath: string) {
        const { rows, peerRows } = yield* sql.withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{
              readonly thread_id: string;
              readonly worktree_path: unknown;
            }>`
              SELECT t.thread_id, t.project_id,
                json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
                json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
                json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent
              FROM orchestration_v2_projection_threads t
              WHERE t.deleted_at IS NULL
              ORDER BY t.archived_at IS NOT NULL, t.updated_at ASC, t.thread_id ASC
            `;
            const peerIds = rows
              .filter((row) => row.worktree_path === worktreePath && row.thread_id !== threadId)
              .map((row) => ThreadId.make(row.thread_id));
            const peerRows =
              peerIds.length === 0
                ? null
                : yield* readShellRows(
                    yield* selectShellThreadRows(undefined, { threadIds: peerIds }),
                  );
            return { rows, peerRows };
          }),
        );
        const threads = (yield* decodeRestoreIsolationThreadRows(rows)).map(
          (row): RestoreIsolationThread => ({
            id: row.thread_id,
            projectId: row.project_id,
            worktreePath: row.worktree_path,
            lineage: {
              parentThreadId: row.parent_thread_id,
              relationshipToParent: row.relationship_to_parent,
            },
          }),
        );
        return { threads, peers: yield* decodeShells(peerRows) };
      },
      Effect.mapError(shellSnapshotReadError),
    );

    const readOnReader =
      <Args extends ReadonlyArray<unknown>, A, E, R>(
        method: (...args: Args) => Effect.Effect<A, E, R>,
      ) =>
      (...args: Args): Effect.Effect<A, E, R> =>
        method(...args).pipe(NodeSqliteClient.readOnly);

    return {
      apply: (event) => apply(event),
      prepareProgress: Effect.fnUntraced(function* (event, payloadJson, ordinal) {
        const writes: Array<Statement.Statement<unknown>> = [];
        yield* apply(event, writes, ordinal, payloadJson);
        return writes;
      }),
      applyStoredEvents,
      getAgentAwarenessSnapshot: readOnReader(shell.getAgentAwarenessSnapshot),
      getShellSnapshot: readOnReader(shell.getShellSnapshot),
      getLiveSessionCwds: readOnReader(shell.getLiveSessionCwds),
      listLiveProjectThreadIds: readOnReader(shell.listLiveProjectThreadIds),
      getPendingHandoffSnapshot: readOnReader(shell.getPendingHandoffSnapshot),
      getPullRequestSnapshot: readOnReader(shell.getPullRequestSnapshot),
      listActiveSubagentThreadIds: readOnReader(shell.listActiveSubagentThreadIds),
      findWelcomeThreadId: readOnReader(shell.findWelcomeThreadId),
      countThreads: readOnReader(shell.countThreads),
      listActiveShellIndex: readOnReader(shell.listActiveShellIndex),
      listActiveThreads: readOnReader(shell.listActiveThreads),
      listActiveThreadPage: readOnReader(shell.listActiveThreadPage),
      readShellSnapshot: readOnReader(shell.readShellSnapshot),
      listOlderSettledThreads: readOnReader(shell.listOlderSettledThreads),
      getThreadShell: readOnReader(shell.getThreadShell),
      hasProviderThread: readOnReader(hasProviderThread),
      getThread: readOnReader(getThread),
      findThread: readOnReader(findThread),
      getSettlementCandidates: readOnReader(shell.getSettlementCandidates),
      getThreadsWithPullRequests: readOnReader(shell.getThreadsWithPullRequests),
      getThreadTitles: readOnReader(shell.getThreadTitles),
      getThreadLinkMetadata: readOnReader(shell.getThreadLinkMetadata),
      getThreadWorktreePaths: readOnReader(shell.getThreadWorktreePaths),
      getOpenRemoteDelegatedTasks: shell.getOpenRemoteDelegatedTasks.pipe(
        NodeSqliteClient.readOnly,
      ),
      getThreadProjection: readOnReader(getThreadProjection),
      getTurnStartContext: readOnReader(getTurnStartContext),
      getHandoffItems: readOnReader(getHandoffItems),
      getBoundedHandoffItems: readOnReader(getBoundedHandoffItems),
      getPullRequestThreadContext: readOnReader(getPullRequestThreadContext),
      sumTurnStartHistory: readOnReader(sumTurnStartHistory),
      getTurnStartHistory: readOnReader(getTurnStartHistory),
      getNodeErrorItems: readOnReader(getNodeErrorItems),
      getProviderSwitchHistory: readOnReader(getProviderSwitchHistory),
      getTurnItemTail: readOnReader(getTurnItemTail),
      getInheritedBackgroundTurnItems: readOnReader(getInheritedBackgroundTurnItems),
      getRuntimeRecoveryProjection: readOnReader(getRuntimeRecoveryProjection),
      getRunningTurnContext: readOnReader(getRunningTurnContext),
      getThreadProviderContext: readOnReader(getThreadProviderContext),
      getRuntimeResponseContext: readOnReader(getRuntimeResponseContext),
      getCheckpointContext: readOnReader(getCheckpointContext),
      getCheckpointScopeCwds: readOnReader(shell.getCheckpointScopeCwds),
      getRestoreIsolationThreads: readOnReader(getRestoreIsolationThreads),
      getCheckpointRefresh: readOnReader(getCheckpointRefresh),
      getCheckpointCaptureContext: readOnReader(getCheckpointCaptureContext),
      getCheckpointRollbackContext: readOnReader(getCheckpointRollbackContext),
      getRunMessage: readOnReader(getRunMessage),
      getDelegatedChildControls: readOnReader(getDelegatedChildControls),
      getRun: readOnReader(getRun),
      hasRunForDelegatedTask: readOnReader(hasRunForDelegatedTask),
      canStartQueuedRun: readOnReader(canStartQueuedRun),
      getHeldQueuedRuns: readOnReader(getHeldQueuedRuns),
      getPendingNativeRequests: readOnReader(getPendingNativeRequests),
      hasUnpairedRunInterruptRequest: readOnReader(hasUnpairedRunInterruptRequest),
      hasRunInterruptRequest: readOnReader(hasRunInterruptRequest),
      getRunProviderRecords: readOnReader(getRunProviderRecords),
      getRunCardRecords: readOnReader(getRunCardRecords),
      isNodeStored: readOnReader(isNodeStored),
      getMessageCount: readOnReader(getMessageCount),
      getTranscriptByteFloor: readOnReader(getTranscriptByteFloor),
      getSubagentCount: readOnReader(getSubagentCount),
      getRunCount: readOnReader(getRunCount),
      listAppOwnedChildThreadIds: readOnReader(listAppOwnedChildThreadIds),
      listIdleAppOwnedChildThreadIds: readOnReader(listIdleAppOwnedChildThreadIds),
      findAppOwnedTaskThreadId: readOnReader(shell.findAppOwnedTaskThreadId),
      listLiveNestedThreads: readOnReader(listLiveNestedThreads),
      listDelegatedDeliveryRunIds: readOnReader(listDelegatedDeliveryRunIds),
      hasPendingDelegatedCompletion: readOnReader(hasPendingDelegatedCompletion),
      getNextTurnItemOrdinal: readOnReader(getNextTurnItemOrdinal),
      getTurnItem: readOnReader(getTurnItem),
      getMessagesById: readOnReader(getMessagesById),
      getForkSourceRunIds: readOnReader(getForkSourceRunIds),
      getThreadRecords: (threadId, fields, filter) =>
        getThreadRecords(threadId, fields, filter).pipe(NodeSqliteClient.readOnly),
      getRuntimeRequest: readOnReader(getRuntimeRequest),
      getPlan: readOnReader(getPlan),
      getProviderControlContext: readOnReader(getProviderControlContext),
      getLimitRecoveryCandidates: readOnReader(getLimitRecoveryCandidates),
      getLimitRecoveryWakeAt: readOnReader(getLimitRecoveryWakeAt),
      getRecoveryThreadIds: readOnReader(getRecoveryThreadIds),
      endDeletedThreadProviderWork,
      getUnreadableThreadIds: readOnReader(getUnreadableThreadIds),
      getThreadSnapshot: readOnReader(getThreadSnapshot),
      getThreadSnapshotWindow: readOnReader(getThreadSnapshotWindow),
      getTimelinePage: readOnReader(getTimelinePage),
      getThreadHistoryPage: readOnReader(getThreadHistoryPage),
      searchThread: readOnReader(searchThread),
      searchThreadStream,
      hasLiveForks: readOnReader(hasLiveForks),
      getThreadDeletionAttachmentIds: readOnReader(getThreadDeletionAttachmentIds),
      getThreadAttachmentIds: readOnReader(getThreadAttachmentIds),
      isRunShownByLiveFork: readOnReader(isRunShownByLiveFork),
    } satisfies ProjectionStoreV2Shape;
  }),
);

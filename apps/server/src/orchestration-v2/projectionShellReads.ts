import { overlayThreadUpdatedAt } from "./projectionPayloads.ts";
import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "./pullRequestWatch.ts";
import {
  OPEN_REMOTE_DELEGATED_TASK,
  REMOTE_DELEGATED_TASK_CONDITION,
} from "./remoteDelegatedTask.ts";
import { type ThreadPayloadRow, decodeThreadRow } from "./projectionPayloads.ts";
import * as Digest from "effect/crypto/Digest";
import { threadErrorSummary } from "@liverary/shared/orchestrationV2ThreadError";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadProjection,
} from "@liverary/contracts";
import {
  IDLE_COMPACTION_TEXT,
  OrchestrationV2AppThreadJson as OrchestrationV2AppThreadJsonSchema,
  RunId,
  EnvironmentId,
  ThreadId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
} from "@liverary/contracts";
import {
  deriveBlockedOnThreadWait,
  derivePendingBackgroundWork,
  deriveRunningSubagentCount,
} from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { normalizeProjectPathForComparison } from "@liverary/shared/path";
import { ProjectionStoreReadError, ProjectionStoreSetupError } from "./ProjectionStoreErrors.ts";
import { isNativeSessionListed } from "./nativeSessionVisibility.ts";
import {
  decodeForkRunIds,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type PayloadRow,
  encodeIdList,
  decodeProviderThreadPayload,
  decodeRuntimeRequestPayload,
  decodeTurnItemPayload,
} from "./projectionPayloads.ts";
import type {
  ProjectionThreadPullRequests,
  ProjectionSettlementCandidate,
  ShellSnapshotOptions,
  ActiveShellIndexEntry,
  ActiveThreadListEntry,
  ProjectionStoreV2Shape,
  AgentAwarenessThread,
} from "./ProjectionStore.ts";
import {
  type ShellPendingTurnItem,
  pendingRuntimeRequestSummary,
  secretRequestAsPendingInput,
  linkCardStillAsks,
  runlessWorkActivityStatus,
  providerInstanceHistoryForShell,
  activeProviderGoalForShell,
  type ShellThreadState,
  shellStatusFromStoredRunStatus,
  isRolledBackBeforeFork,
  quietRunFromToolsJson,
  shellFromState,
} from "./projectionShell.ts";

type ShellPendingTurnItemRow = PayloadRow & {
  readonly thread_id: string;
  readonly owning_provider_instance_id: string | null;
  readonly owed_delivery: number;
};
type ShellThreadRow = {
  readonly thread_id: string;
  readonly payload_json: string;
  readonly updated_at: string;
  readonly inherits_history: number;
  readonly worktree_path: string | null;
  readonly latest_run_id: string | null;
  readonly latest_run_status: string | null;
  readonly latest_run_requested_at: string | null;
  readonly latest_run_started_at: string | null;
  readonly latest_run_completed_at: string | null;
  readonly latest_run_stop_requested: number;
  readonly latest_run_background_wake: number;
  readonly latest_run_quiet_tools_json: string | null;
  readonly active_run_id: string | null;
  readonly active_run_status: string | null;
  readonly handoff_blocked: number;
  readonly activity_run_status: string | null;
  readonly activity_run_started_at: string | null;
  readonly runless_work_status: string | null;
  readonly runless_work_started_at: string | null;
  readonly last_error: string | null;
  readonly terminal_failure_payload_json: string | null;
  readonly blocking_run_id: string | null;
  readonly blocking_run_requested_at: string | null;
  readonly blocking_run_started_at: string | null;
  readonly blocking_run_completed_at: string | null;
  readonly blocking_run_stop_requested: number;
  readonly blocking_run_background_wake: number;
  readonly blocking_failure_payload_json: string | null;
  readonly pending_request_payload_json: string | null;
  readonly pending_secret_request_payload_json: string | null;
  readonly pending_link_request_payload_json: string | null;
  readonly latest_user_message_at: string | null;
  readonly latest_user_authored_message_at: string | null;
  readonly has_actionable_proposed_plan: number;
};

type ShellForkRow = {
  readonly thread_id: string;
  readonly created_at: string;
  readonly fork_run_ids_json: string | null;
  readonly source_thread_id: string;
  readonly source_ordinal: number | null;
  readonly runless_item_count: number;
};

type ShellForkRunRow = {
  readonly thread_id: string;
  readonly run_id: string;
  readonly ordinal: number;
  readonly rolled_back_at: string | null;
  readonly item_count: number;
};

type SettlementThreadRow = Pick<
  ShellThreadRow,
  | "thread_id"
  | "payload_json"
  | "updated_at"
  | "latest_run_id"
  | "latest_run_status"
  | "latest_run_requested_at"
  | "latest_run_started_at"
  | "latest_run_completed_at"
  | "latest_run_quiet_tools_json"
  | "latest_user_message_at"
> & {
  readonly latest_resuming_message_at: string | null;
};

type ShellItemCountRow = {
  readonly thread_id: string;
  readonly item_count: number;
};

const shellIndexLineage = (row: {
  readonly relationship_to_parent: string | null;
  readonly parent_thread_id: string | null;
  readonly root_thread_id: string;
  readonly side_chat: number | null;
  readonly workflow_step: number | null;
}): OrchestrationV2ThreadShell["lineage"] => ({
  parentThreadId: row.parent_thread_id === null ? null : ThreadId.make(row.parent_thread_id),
  relationshipToParent:
    row.relationship_to_parent === "fork" || row.relationship_to_parent === "subagent"
      ? row.relationship_to_parent
      : null,
  rootThreadId: ThreadId.make(row.root_thread_id),
  ...(row.side_chat === null ? {} : { sideChat: row.side_chat === 1 }),
  ...(row.workflow_step === null ? {} : { workflowStep: row.workflow_step === 1 }),
});

const PullRequestThread = OrchestrationV2AppThreadJsonSchema.mapFields(
  ({
    id,
    projectId,
    lineage,
    createdAt,
    updatedAt,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }) => ({
    id,
    projectId,
    lineage,
    createdAt,
    updatedAt,
    branch,
    worktreePath,
    archivedAt,
    settledOverride,
    settledAt,
    linkedPullRequest,
    branchPullRequest,
    pullRequests,
  }),
);
export type PullRequestThread = typeof PullRequestThread.Type;
const decodePullRequestThread = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PullRequestThread),
);

const decodeSubagentThreadIds = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(ThreadId)),
);

const SweepThread = OrchestrationV2AppThreadJsonSchema.mapFields((fields) => ({
  ...PullRequestThread.fields,
  handoff: fields.handoff,
  activeProviderThreadId: fields.activeProviderThreadId,
  delegatedFrom: fields.delegatedFrom,
  guestShare: fields.guestShare,
  pinnedAt: fields.pinnedAt,
  autoSettleDisabledAt: fields.autoSettleDisabledAt,
  snoozedUntil: fields.snoozedUntil,
  snoozedAt: fields.snoozedAt,
  lastSnoozeWakeAt: fields.lastSnoozeWakeAt,
}));
const decodeSweepThread = Schema.decodeUnknownEffect(Schema.fromJsonString(SweepThread));

const decodePullRequestThreadRow = (row: ThreadPayloadRow) =>
  decodePullRequestThread(row.payload_json).pipe(
    Effect.map((thread) => overlayThreadUpdatedAt(thread, row.updated_at)),
  );
export function makeProjectionShellReads(
  sql: SqlClient.SqlClient,
  digests: Digest.Digest["Service"],
) {
  // A message's text trimmed of JavaScript trim whitespace.
  const trimmedMessageText = (alias: string) =>
    sql`trim(json_extract(${sql.literal(`${alias}.payload_json`)}, '$.text'),
      char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
        8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
    )`;
  // Mirror idleCompactionOf.
  const isIdleCompactionMessage = (alias: string) => {
    const payload = sql.literal(`${alias}.payload_json`);
    return sql`(
        ${sql.literal(`${alias}.role`)} = 'user'
        AND lower(${trimmedMessageText(alias)}) = ${IDLE_COMPACTION_TEXT}
        AND coalesce(json_array_length(${payload}, '$.attachments'), 0) = 0
        AND (
          json_extract(${payload}, '$.idleCompaction') IS NOT NULL
          OR (
            json_extract(${payload}, '$.createdBy') = 'agent'
            AND json_extract(${payload}, '$.creationSource') = 'server'
          )
        )
      )`;
  };
  // Mirrors isSilentRunForShell.
  const isSilentShellRun = (alias: string) => {
    const run = sql.literal(alias);
    return sql`(
        ${run}.status <> 'failed'
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
            AND ${isIdleCompactionMessage("prompt")}
        ) AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items compaction
          WHERE compaction.thread_id = ${run}.thread_id AND compaction.run_id = ${run}.run_id
            AND compaction.type = 'compaction'
            AND compaction.status = 'failed'
        )
      )`;
  };
  // The newest run not held or outlived before it started, matching latestUnheldRun.
  const presentedShellRunId = (threadId: Statement.Fragment) => sql`(
      SELECT candidate.run_id
      FROM orchestration_v2_projection_runs candidate
      WHERE candidate.thread_id = ${threadId}
        AND NOT (
          candidate.status = 'queued'
          AND json_extract(candidate.payload_json, '$.queueHeld') IS 1
        )
        AND NOT (
          candidate.status = 'cancelled'
          AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
          AND candidate.completed_at IS NOT NULL
          -- A scalar subquery keeps ORDER BY, so the walk starts at the nearest earlier run,
          -- which usually settles it; EXISTS would scan from the oldest.
          AND (
            SELECT 1 FROM orchestration_v2_projection_runs earlier
            WHERE earlier.thread_id = candidate.thread_id
              AND earlier.ordinal < candidate.ordinal
              AND earlier.status <> 'queued'
              AND NOT ${isSilentShellRun("earlier")}
              AND (
                earlier.completed_at IS NULL
                OR julianday(earlier.completed_at) >= julianday(candidate.completed_at)
              )
            ORDER BY earlier.ordinal DESC
            LIMIT 1
          ) IS NOT NULL
        )
        AND NOT ${isSilentShellRun("candidate")}
      ORDER BY candidate.ordinal DESC, candidate.run_id DESC
      LIMIT 1
    )`;

  // Mirrors isBackgroundWakeRunForShell. Stored sources keep the legacy encoding, where a
  // command is background_command and a subagent is background_task with work "subagent".
  const isBackgroundWakeShellRun = (alias: string) => {
    const run = sql.literal(alias);
    return sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages wake
        WHERE wake.message_id = json_extract(${run}.payload_json, '$.userMessageId')
          AND json_extract(wake.payload_json, '$.notification.source.kind')
            IN ('background_task', 'background_command', 'command', 'monitor')
          AND json_extract(wake.payload_json, '$.notification.source.work') IS NULL
          AND json_extract(wake.payload_json, '$.notification.outcome') = 'updated'
          AND json_extract(wake.payload_json, '$.delegatedCompletion') IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages steer
        WHERE steer.run_id = ${run}.run_id
          AND json_extract(steer.payload_json, '$.createdBy') = 'user'
      )`;
  };

  // Mirrors isQuietRunForShell up to the tool check, which quietRunFromToolsJson finishes.
  // NULL when the run is not a quiet candidate, else a JSON array of its possible tool replies.
  // A sent message or rendered page always sets inline_work_output, and the markers keep
  // ordinary tool bodies off this path.
  const quietShellRunTools = (alias: string) => {
    const run = sql.literal(alias);
    return sql`CASE
      WHEN NOT (
        ${run}.status = 'completed'
        AND json_extract(${run}.payload_json, '$.output') IS NULL
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages prompt
          WHERE prompt.message_id = json_extract(${run}.payload_json, '$.userMessageId')
            AND json_extract(prompt.payload_json, '$.scheduledTaskId') IS NOT NULL
        )
      ) THEN NULL
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages said
        WHERE said.run_id = ${run}.run_id
          AND said.message_id <> json_extract(${run}.payload_json, '$.userMessageId')
          AND (
            ${trimmedMessageText("said")} <> ''
            OR coalesce(json_array_length(said.payload_json, '$.attachments'), 0) > 0
          )
      ) THEN NULL
      ELSE (
        SELECT json_group_array(json_object(
          'toolName', json_extract(shown.payload_json, '$.toolName'),
          'output', json(shown.payload_json -> '$.output')
        ))
        FROM orchestration_v2_projection_turn_items shown
        WHERE shown.run_id = ${run}.run_id
          AND shown.inline_work_output = 1
          AND shown.type = 'dynamic_tool'
          AND shown.status = 'completed'
          AND (shown.payload_json LIKE '%sentMessage%' OR shown.payload_json LIKE '%htmlRender%')
      )
    END`;
  };

  // Migrations 98, 138 and 150 index these exact expressions, so reads take them from the index
  // instead of parsing every active thread's payload. Changing one here needs a matching index change.
  const indexedField = (path: string, read: "json_extract" | "json_type" = "json_extract") =>
    sql.literal(`CASE WHEN json_valid(t.payload_json) THEN ${read}(t.payload_json, '${path}') END`);

  // Mirrors threadShellFromProjection: a provider-native subagent's live runless root turn.
  const runlessWorkShellColumn = (column: "status" | "started_at") => {
    const value = sql.literal(`n.${column}`);
    return sql`CASE
        WHEN json_extract(t.payload_json, '$.creationSource') = 'provider'
          AND ${indexedField("$.lineage.relationshipToParent")} = 'subagent'
        THEN (
          SELECT ${value}
          FROM orchestration_v2_projection_nodes n
            INDEXED BY orchestration_v2_projection_nodes_live_idx
          WHERE n.thread_id = t.thread_id
            AND n.status IN ('pending', 'starting', 'running', 'waiting')
            AND n.kind = 'root_turn' AND n.run_id IS NULL
          ORDER BY n.started_at DESC, n.node_id DESC
          LIMIT 1
        )
      END`;
  };

  const inheritsShellHistory = sql`json_extract(t.payload_json, '$.forkedFrom.type') IS 'run'
    AND ${indexedField("$.lineage.sideChat")} IS NOT 1`;

  // Cover every activity_run_status and include queued to match the recovery index.
  const liveRunThreadIds = sql`
    SELECT r.thread_id FROM orchestration_v2_projection_runs r
    WHERE r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  `;
  // Provider-native subagents can work without a run, as in runlessWorkShellColumn.
  const runlessWorkThreadIds = sql`
    SELECT n.thread_id FROM orchestration_v2_projection_nodes n
      INDEXED BY orchestration_v2_projection_nodes_live_idx
    WHERE n.status IN ('pending', 'starting', 'running', 'waiting')
      AND n.kind = 'root_turn' AND n.run_id IS NULL
  `;

  const latestUserMessage = (authored: boolean) => sql`(
    SELECT message.updated_at
    FROM orchestration_v2_projection_messages message
    WHERE message.thread_id = t.thread_id
      AND message.role = 'user'
      ${
        authored
          ? sql`AND json_valid(message.payload_json)
                AND json_extract(message.payload_json, '$.createdBy') = 'user'
                AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL`
          : sql``
      }
      AND NOT ${isIdleCompactionMessage("message")}
    ORDER BY message.updated_at DESC, message.message_id DESC
    LIMIT 1
  )`;
  const latestUserMessageAt = latestUserMessage(false);
  const latestUserAuthoredMessageAt = latestUserMessage(true);
  const linkReplyAt = sql`CASE WHEN EXISTS (
    SELECT 1 FROM orchestration_v2_projection_turn_items link
      INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
    WHERE link.thread_id = t.thread_id
      AND link.type = 'link_request' AND link.status = 'waiting'
  ) THEN ${latestUserAuthoredMessageAt} END`;

  const selectShellThreadRows = (
    threadId?: ThreadId,
    {
      location,
      projectId,
      unsettledOnly = false,
      activityCandidatesOnly = false,
      familyOf,
      worktreePath,
      threadIds,
      groupId,
      listedOnly = false,
      includeCatalogExcluded = false,
      awarenessOnly = false,
    }: ShellSnapshotOptions & {
      readonly listedOnly?: boolean;
      readonly includeCatalogExcluded?: boolean;
      readonly awarenessOnly?: boolean;
    } = {},
  ) =>
    sql<ShellThreadRow>`
            SELECT
              t.thread_id,
              t.payload_json,
              t.updated_at,
              ${inheritsShellHistory} AS inherits_history,
              json_extract(t.payload_json, '$.worktreePath') AS worktree_path,
              presented.run_id AS latest_run_id,
              presented.status AS latest_run_status,
              presented.requested_at AS latest_run_requested_at,
              json_extract(presented.payload_json, '$.startedAt') AS latest_run_started_at,
              presented.completed_at AS latest_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                  INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = presented.run_id
                  AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
              ) AS latest_run_stop_requested,
              ${isBackgroundWakeShellRun("presented")} AS latest_run_background_wake,
              ${quietShellRunTools("presented")} AS latest_run_quiet_tools_json,
              active.run_id AS active_run_id,
              active.status AS active_run_status,
              -- Mirrors ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES over every run, held ones too.
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
              ) AS handoff_blocked,
              activity.status AS activity_run_status,
              -- Mirrors orchestrationV2RunWorkStartedAt.
              COALESCE(
                json_extract(activity.payload_json, '$.workStartedAt'),
                json_extract(activity.payload_json, '$.startedAt'),
                activity.requested_at
              ) AS activity_run_started_at,
              ${runlessWorkShellColumn("status")} AS runless_work_status,
              ${runlessWorkShellColumn("started_at")} AS runless_work_started_at,
              (
                SELECT json_extract(session.payload_json, '$.lastError')
                -- Keep bindings outermost: one provider instance can hold every session.
                FROM orchestration_v2_projection_provider_session_bindings binding
                CROSS JOIN orchestration_v2_projection_provider_sessions session
                  ON session.provider_session_id = binding.provider_session_id
                WHERE binding.thread_id = t.thread_id
                  AND session.provider_instance_id = t.provider_instance_id
                ORDER BY session.updated_at DESC, session.provider_session_id DESC
                LIMIT 1
              ) AS last_error,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE presented.status = 'failed'
                  AND item.thread_id = t.thread_id
                  AND item.run_id = presented.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(presented.payload_json, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS terminal_failure_payload_json,
              blocked.run_id AS blocking_run_id,
              blocked.requested_at AS blocking_run_requested_at,
              json_extract(blocked.payload_json, '$.startedAt') AS blocking_run_started_at,
              blocked.completed_at AS blocking_run_completed_at,
              EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items stop_request
                  INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
                WHERE stop_request.thread_id = t.thread_id AND stop_request.run_id = blocked.run_id
                  AND stop_request.type = 'run_interrupt_request' AND stop_request.status <> 'cancelled'
              ) AS blocking_run_stop_requested,
              ${isBackgroundWakeShellRun("blocked")} AS blocking_run_background_wake,
              (
                SELECT item.payload_json
                FROM orchestration_v2_projection_turn_items item
                WHERE item.thread_id = t.thread_id
                  AND item.run_id = blocked.run_id
                  AND item.type = 'error' AND item.status = 'failed'
                  AND item.node_id IS json_extract(blocked.payload_json, '$.rootNodeId')
                ORDER BY item.updated_at DESC, item.ordinal DESC, item.turn_item_id DESC
                LIMIT 1
              ) AS blocking_failure_payload_json,
              (
                SELECT request.payload_json
                FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id
                  AND request.status = 'pending'
                ORDER BY (request.kind = 'user_input') ASC,
                  request.created_at DESC, request.runtime_request_id DESC
                LIMIT 1
              ) AS pending_request_payload_json,
              (
                SELECT secret.payload_json
                -- Keep runs outermost and read only live items, so a running run's settled
                -- history is never fetched. The status IN term must match active_run_idx exactly.
                FROM orchestration_v2_projection_runs r
                  INDEXED BY orchestration_v2_projection_runs_thread_status_idx
                CROSS JOIN orchestration_v2_projection_turn_items secret
                  INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
                WHERE r.thread_id = t.thread_id
                  AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                  AND secret.thread_id = t.thread_id AND secret.run_id = r.run_id
                  AND secret.status IN ('pending', 'running', 'waiting')
                  AND secret.type = 'secret_request' AND secret.status = 'waiting'
                ORDER BY secret.updated_at DESC, secret.turn_item_id DESC
                LIMIT 1
              ) AS pending_secret_request_payload_json,
              (
                SELECT link.payload_json
                FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  -- linkCardStillAsks: a later completed run has moved past the card.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs later
                    WHERE later.thread_id = t.thread_id AND later.status = 'completed'
                      AND later.requested_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                      AND NOT ${isSilentShellRun("later")}
                  )
                ORDER BY link.updated_at DESC, link.turn_item_id DESC
                LIMIT 1
              ) AS pending_link_request_payload_json,
              ${awarenessOnly ? sql`NULL` : latestUserMessageAt} AS latest_user_message_at,
              ${awarenessOnly ? linkReplyAt : latestUserAuthoredMessageAt} AS latest_user_authored_message_at,
              EXISTS (
                SELECT 1
                FROM orchestration_v2_projection_plans plan
                WHERE plan.thread_id = t.thread_id
                  AND plan.kind = 'proposed_plan'
                  AND plan.status = 'active'
              ) AS has_actionable_proposed_plan
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs active ON active.run_id = (
              SELECT r.run_id
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running')
                AND NOT ${isSilentShellRun("r")}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs activity ON activity.rowid = (
              SELECT r.rowid
              FROM orchestration_v2_projection_runs r
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE r.thread_id = t.thread_id
                AND r.status IN ('preparing', 'starting', 'running', 'waiting')
                AND NOT ${isSilentShellRun("r")}
              ORDER BY r.ordinal DESC, r.run_id DESC
              LIMIT 1
            )
            LEFT JOIN orchestration_v2_projection_runs presented
              ON presented.run_id = ${presentedShellRunId(sql.literal("t.thread_id"))}
            LEFT JOIN orchestration_v2_projection_runs blocked ON blocked.run_id = (
              SELECT candidate.run_id
              FROM orchestration_v2_projection_runs candidate
              WHERE candidate.thread_id = t.thread_id
                AND candidate.status <> 'queued'
                AND NOT (
                  candidate.status = 'cancelled'
                  AND json_extract(candidate.payload_json, '$.startedAt') IS NULL
                )
              -- latestExecutedRun: the run that ended last (runRanAfter).
              ORDER BY candidate.completed_at IS NULL DESC, candidate.completed_at DESC,
                candidate.ordinal DESC, candidate.run_id DESC
              LIMIT 1
            ) AND blocked.status = 'failed'
            WHERE t.deleted_at IS NULL${
              includeCatalogExcluded ? sql`` : sql` AND ${isNativeSessionListed(sql, "t")}`
            }${
              listedOnly
                ? sql` AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                    AND ${indexedField("$.lineage.sideChat")} IS NOT 1`
                : sql``
            }${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}${
              projectId === undefined ? sql`` : sql` AND t.project_id = ${projectId}`
            }${
              activityCandidatesOnly
                ? sql` AND t.thread_id IN (${liveRunThreadIds} UNION ALL ${runlessWorkThreadIds})`
                : sql``
            }${
              location === "active"
                ? sql` AND t.archived_at IS NULL`
                : location === "archive"
                  ? sql` AND t.archived_at IS NOT NULL`
                  : sql``
            }${
              unsettledOnly
                ? sql` AND ${indexedField("$.settledAt")} IS NULL AND ${indexedField("$.settledOverride")} IS NOT 'settled'`
                : sql``
            }${
              familyOf === undefined
                ? sql``
                : sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN json_extract(t.payload_json, '$.lineage.rootThreadId') END = (
                    SELECT json_extract(member.payload_json, '$.lineage.rootThreadId')
                    FROM orchestration_v2_projection_threads member
                    WHERE member.thread_id = ${familyOf}
                  )`
            }${
              worktreePath === undefined
                ? sql``
                : // Matches orchestration_v2_projection_threads_worktree_path_key_idx, so this never
                  // scans. SQLite lower() folds only ASCII: Windows paths differing only in the case
                  // of another letter are not found. readShellSnapshotRows keeps the exact comparison.
                  sql` AND CASE WHEN json_valid(t.payload_json)
                    THEN lower(rtrim(replace(trim(json_extract(t.payload_json, '$.worktreePath')), '\\', '/'), '/'))
                  END = lower(rtrim(replace(trim(${worktreePath}), '\\', '/'), '/'))`
            }${threadIds === undefined ? sql`` : sql` AND t.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}${
              groupId === undefined ? sql`` : sql` AND ${indexedField("$.group.id")} = ${groupId}`
            }
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;

  // A retained fork includes even a deleted source. UNION visits shared ancestors once
  // and stops cycles without loading the source's current work or later history.
  const selectShellForkRows = (forkIds: ReadonlyArray<ThreadId>) =>
    sql<ShellForkRow>`
      WITH RECURSIVE ancestry(thread_id) AS (
        SELECT value FROM json_each(${encodeIdList(forkIds)})
        UNION
        SELECT json_extract(t.payload_json, '$.forkedFrom.threadId')
        FROM ancestry
        CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = ancestry.thread_id
        WHERE ${inheritsShellHistory}
      )
      SELECT t.thread_id, t.fork_run_ids_json,
        json_extract(t.payload_json, '$.createdAt') AS created_at,
        source.thread_id AS source_thread_id, cut.ordinal AS source_ordinal,
        CASE WHEN json_extract(source.payload_json, '$.historyOrigin') = 'v1_import'
          THEN COALESCE((
            SELECT item_count FROM orchestration_v2_projection_turn_item_counts
            WHERE thread_id = source.thread_id AND run_key = ''
          ), 0) ELSE 0 END AS runless_item_count
      FROM ancestry
      CROSS JOIN orchestration_v2_projection_threads t ON t.thread_id = ancestry.thread_id
      CROSS JOIN orchestration_v2_projection_threads source
        ON source.thread_id = json_extract(t.payload_json, '$.forkedFrom.threadId')
      LEFT JOIN orchestration_v2_projection_runs cut
        ON cut.thread_id = source.thread_id
        AND cut.run_id = json_extract(t.payload_json, '$.forkedFrom.runId')
      WHERE ${inheritsShellHistory}
    `;

  // A started run delivered its queued input. Only held rows need the run payload.
  const undeliveredInputCount = sql`(
    SELECT COUNT(*)
    FROM orchestration_v2_projection_turn_items held
      INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
    WHERE held.run_id = counts.run_key
      AND held.type = 'user_message'
      AND json_valid(held.payload_json)
      AND json_extract(held.payload_json, '$.inputIntent') = 'queued_turn'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS started
        WHERE started.run_id = held.run_id
          AND started.status <> 'queued'
          AND json_extract(started.payload_json, '$.startedAt') IS NOT NULL
      )
  )`;

  // Siblings share one range read, through the last run any of them inherits.
  const selectShellForkRuns = (forks: ReadonlyArray<ShellForkRow>) => {
    const limits = new Map<string, number>();
    for (const { source_thread_id: id, source_ordinal: ordinal } of forks) {
      if (ordinal !== null) {
        limits.set(id, Math.max(limits.get(id) ?? 0, ordinal));
      }
    }
    return sql<ShellForkRunRow>`
      SELECT r.thread_id, r.run_id, r.ordinal,
        CASE WHEN r.status = 'rolled_back' THEN r.completed_at END AS rolled_back_at,
        counts.item_count - CASE
          -- A cancelled run can still hold queued input after rollback.
          WHEN r.status IN ('queued', 'cancelled') OR (
            r.status = 'rolled_back' AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_run_attempts attempt
              WHERE attempt.run_id = r.run_id AND attempt.status = 'cancelled'
            )
          ) THEN ${undeliveredInputCount} ELSE 0 END AS item_count
      FROM json_each(${JSON.stringify(Object.fromEntries(limits))}) AS limits
      CROSS JOIN orchestration_v2_projection_runs r
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
        ON r.thread_id = limits.key AND r.ordinal <= limits.value
      CROSS JOIN orchestration_v2_projection_turn_item_counts counts
        ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id AND counts.run_key <> ''
      `;
  };

  const selectShellItemCounts = (threadIds: ReadonlyArray<ThreadId>) =>
    sql<ShellItemCountRow>`
        -- Only the thread's hidden runs are visited, so settled history costs nothing here.
        SELECT totals.thread_id,
          totals.item_count - COALESCE((
            SELECT SUM(CASE WHEN r.status = 'rolled_back' THEN counts.item_count
              ELSE ${undeliveredInputCount} END)
            FROM orchestration_v2_projection_runs r
              INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
            JOIN orchestration_v2_projection_turn_item_counts counts
              ON counts.thread_id = r.thread_id AND counts.run_key = r.run_id
            WHERE r.thread_id = totals.thread_id
              AND r.status IN ('rolled_back', 'queued', 'cancelled')
          ), 0) AS item_count
        FROM orchestration_v2_projection_thread_item_counts totals
        WHERE totals.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
      `;

  const selectShellProviderThreadRows = (threadIds?: ReadonlyArray<ThreadId>) =>
    threadIds === undefined
      ? sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IS NOT NULL
          `
      : sql<PayloadRow & { readonly thread_id: string }>`
            SELECT thread_id, payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))
          `;

  const selectShellPendingTurnItemRows = (
    threadIds?: ReadonlyArray<ThreadId>,
    activeRunIds: ReadonlyArray<string> = [],
  ) => sql<ShellPendingTurnItemRow>`
      SELECT i.thread_id, i.payload_json, p.provider_instance_id AS owning_provider_instance_id,
        0 AS owed_delivery
      FROM orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx
      LEFT JOIN orchestration_v2_projection_provider_threads p
        ON p.provider_thread_id = i.provider_thread_id
      LEFT JOIN orchestration_v2_projection_runs r
        ON r.run_id = i.run_id
      WHERE i.type IN ('command_execution', 'dynamic_tool', 'subagent')
        AND i.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND (i.run_id IS NULL OR r.status <> 'rolled_back')
        ${threadIds === undefined ? sql`` : sql`AND i.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
      -- A finished delegate's result commits before its wake run exists, and a delivery run ends
      -- before the next delivery is claimed, so an owed task holds the parent while its open
      -- cohort has a delivery reserved. Without an owning instance it holds completion, not
      -- caller access.
      UNION ALL
      SELECT i.thread_id, json_set(i.payload_json, '$.status', 'waiting') AS payload_json,
        NULL AS owning_provider_instance_id,
        1 AS owed_delivery
      -- Pinned: without stats the planner walks every turn item of the thread instead.
      FROM orchestration_v2_projection_subagents task
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      CROSS JOIN orchestration_v2_projection_runs r ON r.run_id = task.run_id
      CROSS JOIN orchestration_v2_projection_turn_items i
        INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        ON i.node_id = task.subagent_id AND i.thread_id = task.thread_id AND i.type = 'subagent'
      WHERE task.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND r.status <> 'rolled_back'
        AND task.completion_delivery_state IN ('claimed', 'pending')
        AND task.origin = 'app_owned'
        ${threadIds === undefined ? sql`` : sql`AND task.thread_id IN (SELECT value FROM json_each(${encodeIdList(threadIds)}))`}
        AND i.status IN ('completed', 'interrupted', 'failed', 'cancelled')
        AND json_extract(r.payload_json, '$.delegatedCompletion.disposition') = 'open'
        AND json_extract(r.payload_json, '$.delegatedCompletion.delivery.messageId') IS NOT NULL
      ${
        activeRunIds.length === 0
          ? sql``
          : sql`
        -- Preserve the pending-item partial index; read other work only from running runs.
        -- The run lookup supplies thread_id so live items seek active_run_idx instead of
        -- walking every settled item of the run. Its status IN term must match the index exactly.
        UNION ALL
        SELECT i.thread_id, i.payload_json, NULL AS owning_provider_instance_id,
          0 AS owed_delivery
        FROM (SELECT DISTINCT value FROM json_each(${encodeIdList(activeRunIds)})) active
        CROSS JOIN orchestration_v2_projection_runs active_run ON active_run.run_id = active.value
        CROSS JOIN orchestration_v2_projection_turn_items i
          INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
          ON i.thread_id = active_run.thread_id AND i.run_id = active_run.run_id
        WHERE i.status IN ('pending', 'running', 'waiting')
          AND i.type IN ('file_change', 'file_search', 'web_search', 'compaction')
          AND i.status IN ('running', 'waiting')
      `
      }
    `;

  const shellForkCounts = Effect.fn("ProjectionStore.shellForkCounts")(function* (
    forks: ReadonlyArray<ShellForkRow>,
    runs: ReadonlyArray<ShellForkRunRow>,
  ) {
    const bySource = Map.groupBy(runs, (run) => run.thread_id);
    for (const source of bySource.values()) {
      source.sort((a, b) => a.ordinal - b.ordinal);
    }
    const counts = new Map<string, { readonly sourceId: string; readonly count: number }>();
    for (const fork of forks) {
      // A fork still has a marker if its source exists but the chosen run is empty or missing.
      let count = 1;
      if (fork.source_ordinal !== null) {
        count += fork.runless_item_count;
        const createdAt = DateTime.makeUnsafe(fork.created_at);
        const membership =
          fork.fork_run_ids_json === null
            ? null
            : new Set<string>(yield* decodeForkRunIds(fork.fork_run_ids_json));
        for (const run of bySource.get(fork.source_thread_id) ?? []) {
          if (run.ordinal > fork.source_ordinal) break;
          const inherited =
            membership?.has(run.run_id) ??
            (run.rolled_back_at === null ||
              !isRolledBackBeforeFork(DateTime.makeUnsafe(run.rolled_back_at), createdAt));
          if (inherited) count += run.item_count;
        }
      }
      counts.set(fork.thread_id, { sourceId: fork.source_thread_id, count });
    }
    return counts;
  });

  const pendingBackgroundDataByThreadId = Effect.fn(
    "ProjectionStore.pendingBackgroundDataByThreadId",
  )(function* (input: {
    readonly providerThreadRows: ReadonlyArray<PayloadRow & { readonly thread_id: string }>;
    readonly pendingTurnItemRows: ReadonlyArray<ShellPendingTurnItemRow>;
  }) {
    const providerThreadsByThreadId = new Map<
      ThreadId,
      Array<OrchestrationV2ThreadProjection["providerThreads"][number]>
    >();
    for (const row of input.providerThreadRows) {
      const providerThread = yield* decodeProviderThreadPayload(row.payload_json);
      const threadId =
        row.thread_id.length > 0 ? ThreadId.make(row.thread_id) : providerThread.appThreadId;
      if (threadId === null) {
        continue;
      }
      const existing = providerThreadsByThreadId.get(threadId) ?? [];
      existing.push(providerThread);
      providerThreadsByThreadId.set(threadId, existing);
    }

    const pendingTurnItemsByThreadId = new Map<ThreadId, Array<ShellPendingTurnItem>>();
    for (const row of input.pendingTurnItemRows) {
      const turnItem: ShellPendingTurnItem = {
        ...(yield* decodeTurnItemPayload(row.payload_json)),
        ...(row.owning_provider_instance_id === null
          ? {}
          : {
              owningProviderInstanceId: ProviderInstanceId.make(row.owning_provider_instance_id),
            }),
        ...(row.owed_delivery === 1 ? { owedDelivery: true } : {}),
      };
      const threadId = ThreadId.make(row.thread_id);
      const existing = pendingTurnItemsByThreadId.get(threadId) ?? [];
      existing.push(turnItem);
      pendingTurnItemsByThreadId.set(threadId, existing);
    }

    return { providerThreadsByThreadId, pendingTurnItemsByThreadId };
  });

  // Settlement and PR sweeps hold all matching rows. Drop unused fields before the
  // SQLite worker copies them to the server, using only keys from the stored schema.
  const unusedSweepPaths = sql.literal(
    Object.keys(OrchestrationV2AppThreadJsonSchema.fields)
      .filter((key) => !Object.hasOwn(SweepThread.fields, key))
      .map((key) => `'$.${key}'`)
      .join(", "),
  );
  const getSettlementCandidates: ProjectionStoreV2Shape["getSettlementCandidates"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<SettlementThreadRow>`
            SELECT t.thread_id, json_remove(t.payload_json, ${unusedSweepPaths}) AS payload_json,
              t.updated_at,
              r.run_id AS latest_run_id,
              r.status AS latest_run_status,
              r.requested_at AS latest_run_requested_at,
              json_extract(r.payload_json, '$.startedAt') AS latest_run_started_at,
              r.completed_at AS latest_run_completed_at,
              ${quietShellRunTools("r")} AS latest_run_quiet_tools_json,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_user_message_at,
              (
                SELECT message.updated_at
                FROM orchestration_v2_projection_messages message
                WHERE message.thread_id = t.thread_id AND message.role = 'user'
                  AND NOT ${isIdleCompactionMessage("message")}
                  AND (
                    json_extract(message.payload_json, '$.createdBy') = 'user'
                    OR (
                      json_extract(message.payload_json, '$.createdBy') = 'agent'
                      AND json_extract(message.payload_json, '$.creationSource') = 'mcp'
                    )
                  )
                ORDER BY message.updated_at DESC, message.message_id DESC
                LIMIT 1
              ) AS latest_resuming_message_at
            FROM orchestration_v2_projection_threads t
            LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = (
              SELECT latest.run_id FROM orchestration_v2_projection_runs latest
              WHERE latest.thread_id = t.thread_id
                AND NOT ${isSilentShellRun("latest")}
              ORDER BY latest.ordinal DESC, latest.run_id DESC
              LIMIT 1
            )
            WHERE t.deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND t.thread_id = ${threadId}`}
              AND t.archived_at IS NULL
              AND (
                ${indexedField("$.settledOverride")} IS NULL
                OR (
                  ${indexedField("$.settledOverride")} = 'active'
                  AND ${indexedField("$.snoozedUntil")} IS NOT NULL
                )
              )
              AND ${indexedField("$.pinnedAt")} IS NULL
              AND json_extract(t.payload_json, '$.autoSettleDisabledAt') IS NULL
              AND (
                ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                OR NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads parent
                  WHERE parent.thread_id = ${indexedField("$.lineage.parentThreadId")}
                    AND parent.deleted_at IS NULL
                    AND parent.archived_at IS NULL
                    AND json_extract(parent.payload_json, '$.settledOverride') IS NOT 'settled'
                )
                -- A pinned or long-lived parent may never settle, so a child also settles once
                -- its own run has ended and its parent holds every result it produced. A
                -- provider-native child has no run of its own; its task record carries its state.
                OR (
                  (
                    r.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                    OR (
                      r.run_id IS NULL
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_subagents task
                        WHERE task.child_thread_id = t.thread_id
                      )
                    )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_subagents task
                    WHERE task.child_thread_id = t.thread_id
                      AND (
                        (
                          task.status NOT IN ('completed', 'failed', 'cancelled', 'interrupted')
                          -- A native task that went idle with a completion time has reported back.
                          AND NOT (
                            task.origin = 'provider_native' AND task.status = 'idle'
                            AND task.completed_at IS NOT NULL
                          )
                        )
                        OR task.completion_delivery_state IN ('pending', 'claimed')
                      )
                  )
                )
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs active
                WHERE active.thread_id = t.thread_id
                  AND active.status IN ('preparing', 'starting', 'running', 'waiting')
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runtime_requests request
                WHERE request.thread_id = t.thread_id AND request.status = 'pending'
              )
              AND NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_turn_items link
                  INDEXED BY orchestration_v2_projection_turn_items_waiting_link_idx
                WHERE link.thread_id = t.thread_id
                  AND link.type = 'link_request' AND link.status = 'waiting'
                  -- linkCardStillAsks: once the user writes or a later run completes after the
                  -- card, it stops asking.
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs later
                    WHERE later.thread_id = t.thread_id AND later.status = 'completed'
                      AND later.requested_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                      AND NOT ${isSilentShellRun("later")}
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_messages message
                    WHERE message.thread_id = t.thread_id AND message.role = 'user'
                      AND json_extract(message.payload_json, '$.createdBy') = 'user'
                      AND json_extract(message.payload_json, '$.scheduledTaskId') IS NULL
                      AND NOT ${isIdleCompactionMessage("message")}
                      AND message.updated_at > COALESCE(
                        json_extract(link.payload_json, '$.startedAt'), link.updated_at
                      )
                  )
              )
            ORDER BY t.updated_at ASC, t.thread_id ASC
          `;
          if (rows.length === 0) return [];
          const threadIds = rows.map((row) => ThreadId.make(row.thread_id));
          const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
            yield* pendingBackgroundDataByThreadId({
              providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
              pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds),
            });
          return yield* Effect.forEach(rows, (row) =>
            Effect.gen(function* () {
              const thread = overlayThreadUpdatedAt(
                yield* decodeSweepThread(row.payload_json),
                row.updated_at,
              );
              const status = shellStatusFromStoredRunStatus(row.latest_run_status);
              const latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
              return {
                ...thread,
                pinnedAt: thread.pinnedAt ?? null,

                autoSettleDisabledAt: thread.autoSettleDisabledAt ?? null,
                snoozedUntil: thread.snoozedUntil ?? null,
                snoozedAt: thread.snoozedAt ?? null,
                status,
                latestRunId,
                latestRunRequestedAt:
                  row.latest_run_requested_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_requested_at),
                latestRunStartedAt:
                  row.latest_run_started_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_started_at),
                latestRunCompletedAt:
                  row.latest_run_completed_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_run_completed_at),
                latestRunQuiet: yield* quietRunFromToolsJson(row.latest_run_quiet_tools_json),
                latestUserMessageAt:
                  row.latest_user_message_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_user_message_at),
                latestResumingMessageAt:
                  row.latest_resuming_message_at === null
                    ? null
                    : DateTime.makeUnsafe(row.latest_resuming_message_at),
                activityRunStatus: null,
                activityRunStartedAt: null,
                pendingRuntimeRequest: null,
                pendingBackgroundTasks: derivePendingBackgroundWork({
                  latestRun:
                    latestRunId === null || status === "idle"
                      ? null
                      : { id: latestRunId, ordinal: 0, status },
                  providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
                  turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
                  activeProviderThreadId: thread.activeProviderThreadId,
                  hasActiveRun: false,
                  pullRequests: thread.pullRequests,
                }),
              } satisfies ProjectionSettlementCandidate;
            }),
          );
        }),
      )
      .pipe(Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })));

  const getOpenRemoteDelegatedTasks: ProjectionStoreV2Shape["getOpenRemoteDelegatedTasks"] = sql<{
    readonly thread_id: string;
    readonly subagent_id: string;
  }>`
      SELECT thread_id, subagent_id FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_remote_idx
      WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
        AND ${sql.literal(OPEN_REMOTE_DELEGATED_TASK)} = 1
    `.pipe(
    Effect.map((rows) =>
      rows.map((row) => ({
        parentThreadId: ThreadId.make(row.thread_id),
        taskId: NodeId.make(row.subagent_id),
      })),
    ),
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  // The minute sweeps reread mostly unchanged rows; reuse a thread's decode while its payload digest matches.
  const textEncoder = new TextEncoder();
  const decodedPullRequestThreads = new Map<
    string,
    { readonly digest: string; readonly thread: ProjectionThreadPullRequests }
  >();
  const pullRequestSweepIds = {
    active: new Set<string>(),
    includeArchived: new Set<string>(),
  };
  const getThreadsWithPullRequests: ProjectionStoreV2Shape["getThreadsWithPullRequests"] =
    Effect.fn("ProjectionStore.getThreadsWithPullRequests")(
      function* (threadId, options) {
        // Keep the pull request filter identical to migration 123's WHERE so sweeps walk that index.
        const rows = yield* sql<PayloadRow & { readonly thread_id: string }>`
          SELECT thread_id, json_remove(payload_json, ${unusedSweepPaths}) AS payload_json
          FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`}
            ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
            AND (CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END) IS NOT NULL
          ORDER BY updated_at ASC, thread_id ASC
        `;
        let cacheHits = 0;
        const threads = yield* Effect.forEach(rows, (row) =>
          Effect.gen(function* () {
            const digest = yield* digests.digestHex(
              Digest.sha256,
              textEncoder.encode(row.payload_json),
            );
            const cached = decodedPullRequestThreads.get(row.thread_id);
            if (cached?.digest === digest) {
              cacheHits++;
              return cached.thread;
            }
            return yield* decodeSweepThread(row.payload_json).pipe(
              Effect.map((thread): ProjectionThreadPullRequests => ({
                id: thread.id,
                projectId: thread.projectId,
                lineage: thread.lineage,
                settledOverride: thread.settledOverride,
                settledAt: thread.settledAt,
                ...(thread.handoff === undefined ? {} : { handoff: thread.handoff }),
                pullRequests: thread.pullRequests ?? [],
              })),
              Effect.tap((thread) =>
                Effect.sync(() => decodedPullRequestThreads.set(row.thread_id, { digest, thread })),
              ),
            );
          }),
        );
        yield* Effect.annotateCurrentSpan({
          "orchestration_v2.projection_row_count": rows.length,
          "orchestration_v2.decode_cache_hit_count": cacheHits,
          "orchestration_v2.decode_cache_miss_count": rows.length - cacheHits,
        });
        if (threadId === undefined) {
          pullRequestSweepIds[options?.includeArchived === true ? "includeArchived" : "active"] =
            new Set(rows.map((row) => row.thread_id));
          for (const id of decodedPullRequestThreads.keys()) {
            if (
              !pullRequestSweepIds.active.has(id) &&
              !pullRequestSweepIds.includeArchived.has(id)
            ) {
              decodedPullRequestThreads.delete(id);
            }
          }
        }
        return threads;
      },
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const getThreadWorktreePaths: ProjectionStoreV2Shape["getThreadWorktreePaths"] = (options) =>
    sql<{ readonly thread_id: string; readonly worktree_path: string }>`
        SELECT thread_id,
          CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END AS worktree_path
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          ${options?.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
          AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.worktreePath') END IS NOT NULL
      `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          threadId: ThreadId.make(row.thread_id),
          worktreePath: row.worktree_path,
        })),
      ),
      Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    );

  const shellThreadStateFromRow =
    /* Runs once per shell row; the enclosing snapshot or thread read owns the span. */
    Effect.fnUntraced(function* (input: {
      readonly row: ShellThreadRow;
      readonly itemCount: number;
      readonly providerThreadsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<OrchestrationV2ThreadProjection["providerThreads"][number]>
      >;
      readonly pendingTurnItemsByThreadId: ReadonlyMap<
        ThreadId,
        ReadonlyArray<ShellPendingTurnItem>
      >;
    }) {
      const { row, itemCount, providerThreadsByThreadId, pendingTurnItemsByThreadId } = input;
      const thread = yield* decodeThreadRow(row);
      const latestUserAuthoredMessageAt =
        row.latest_user_authored_message_at === null
          ? null
          : DateTime.makeUnsafe(row.latest_user_authored_message_at);
      const waitingCards = [
        row.pending_secret_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_secret_request_payload_json),
        row.pending_link_request_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.pending_link_request_payload_json),
      ]
        .filter((item) => item !== null)
        .filter(
          (item) =>
            item.type !== "link_request" || linkCardStillAsks(item, latestUserAuthoredMessageAt),
        );
      let pendingRuntimeRequest =
        row.pending_request_payload_json !== null
          ? pendingRuntimeRequestSummary(
              yield* decodeRuntimeRequestPayload(row.pending_request_payload_json),
            )
          : null;
      if (
        (pendingRuntimeRequest === null || pendingRuntimeRequest.kind === "user_input") &&
        waitingCards.length > 0
      ) {
        const waitingCard = secretRequestAsPendingInput(
          waitingCards.toSorted(
            (left, right) =>
              DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
          )[0] ?? null,
        );
        if (
          waitingCard !== null &&
          (pendingRuntimeRequest === null ||
            DateTime.toEpochMillis(waitingCard.createdAt) >=
              DateTime.toEpochMillis(pendingRuntimeRequest.createdAt))
        ) {
          pendingRuntimeRequest = waitingCard;
        }
      }
      let terminalFailureItem =
        row.terminal_failure_payload_json === null
          ? null
          : yield* decodeTurnItemPayload(row.terminal_failure_payload_json);
      let latestRunId = row.latest_run_id === null ? null : RunId.make(row.latest_run_id);
      let latestRunStatus = shellStatusFromStoredRunStatus(row.latest_run_status);
      let latestRunRequestedAt =
        row.latest_run_requested_at === null
          ? null
          : DateTime.makeUnsafe(row.latest_run_requested_at);
      let latestRunStartedAt =
        row.latest_run_started_at === null ? null : DateTime.makeUnsafe(row.latest_run_started_at);
      let latestRunCompletedAt =
        row.latest_run_completed_at === null
          ? null
          : DateTime.makeUnsafe(row.latest_run_completed_at);
      let latestRunStopRequested = row.latest_run_stop_requested === 1;
      let latestRunBackgroundWake = row.latest_run_background_wake === 1;
      let latestRunQuiet = yield* quietRunFromToolsJson(row.latest_run_quiet_tools_json);
      if (row.blocking_run_id !== null && row.blocking_failure_payload_json !== null) {
        const blockingFailure = yield* decodeTurnItemPayload(
          row.blocking_failure_payload_json,
        ).pipe(Effect.orElseSucceed(() => null));
        const blocksQueue =
          threadErrorSummary(
            blockingFailure?.type === "error" ? blockingFailure.failure : null,
            row.last_error,
          ).lastErrorClass === "usage_limit";
        if (blocksQueue && blockingFailure !== null) {
          terminalFailureItem = blockingFailure;
          latestRunId = RunId.make(row.blocking_run_id);
          latestRunStopRequested = row.blocking_run_stop_requested === 1;
          latestRunBackgroundWake = row.blocking_run_background_wake === 1;
          latestRunQuiet = false;
          latestRunStatus = "failed";
          latestRunRequestedAt =
            row.blocking_run_requested_at === null
              ? null
              : DateTime.makeUnsafe(row.blocking_run_requested_at);
          latestRunStartedAt =
            row.blocking_run_started_at === null
              ? null
              : DateTime.makeUnsafe(row.blocking_run_started_at);
          latestRunCompletedAt =
            row.blocking_run_completed_at === null
              ? null
              : DateTime.makeUnsafe(row.blocking_run_completed_at);
        }
      }
      const providerThreads = providerThreadsByThreadId.get(thread.id) ?? [];
      const pendingTurnItems = pendingTurnItemsByThreadId.get(thread.id) ?? [];
      const latestRunForBackground =
        latestRunId === null || latestRunStatus === "idle"
          ? null
          : {
              id: latestRunId,
              ordinal: 0,
              status: latestRunStatus,
            };
      const pendingBackgroundTasks = [
        ...derivePendingBackgroundWork({
          latestRun: latestRunForBackground,
          providerThreads,
          turnItems: pendingTurnItems,
          activeProviderThreadId: thread.activeProviderThreadId,
          hasActiveRun: row.active_run_id !== null,
          pullRequests: thread.pullRequests,
        }),
      ];
      const runningSubagentCount = deriveRunningSubagentCount({
        latestRun: latestRunForBackground,
        providerThreads,
        turnItems: pendingTurnItems.filter((item) => item.owedDelivery !== true),
        activeProviderThreadId: thread.activeProviderThreadId,
      });
      return {
        thread,
        latestRunId,
        latestRunStatus,
        latestRunRequestedAt,
        latestRunStartedAt,
        latestRunCompletedAt,
        latestRunStopRequested,
        latestRunBackgroundWake,
        latestRunQuiet,
        activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
        blockedOnThreadWait: deriveBlockedOnThreadWait({
          activeRun:
            row.active_run_id === null || row.active_run_status !== "running"
              ? null
              : { id: RunId.make(row.active_run_id), status: "running" },
          turnItems: pendingTurnItemsByThreadId.get(thread.id) ?? [],
        }),
        handoffBlocked: row.handoff_blocked === 1,
        ...shellActivity(row),
        ...threadErrorSummary(
          terminalFailureItem?.type === "error" ? terminalFailureItem.failure : null,
          row.last_error,
        ),
        pendingRuntimeRequest,
        latestUserMessageAt:
          row.latest_user_message_at === null
            ? null
            : DateTime.makeUnsafe(row.latest_user_message_at),
        latestUserAuthoredMessageAt,
        hasActionableProposedPlan: row.has_actionable_proposed_plan === 1,
        pendingBackgroundTasks,
        runningSubagentCount,
        providerInstanceHistory: providerInstanceHistoryForShell({
          threadId: thread.id,
          providerThreads: providerThreadsByThreadId.get(thread.id) ?? [],
        }),
        goal: activeProviderGoalForShell(
          providerThreadsByThreadId.get(thread.id) ?? [],
          thread.activeProviderThreadId,
        ),
        itemCount,
        updatedAt: thread.updatedAt,
      } satisfies ShellThreadState;
    });

  const shellActivity = (row: ShellThreadRow) => {
    const runStatus =
      row.activity_run_status === "preparing" ||
      row.activity_run_status === "starting" ||
      row.activity_run_status === "running" ||
      row.activity_run_status === "waiting"
        ? row.activity_run_status
        : null;
    const runlessStatus =
      runStatus === null ? runlessWorkActivityStatus(row.runless_work_status) : null;
    const startedAt =
      runlessStatus === null ? row.activity_run_started_at : row.runless_work_started_at;
    return {
      activityRunStatus: runStatus ?? runlessStatus,
      activityRunStartedAt: startedAt === null ? null : DateTime.makeUnsafe(startedAt),
    };
  };

  const shellSnapshotReadError = (cause: unknown) =>
    new ProjectionStoreReadError({ threadId: ThreadId.make("thread:shell"), cause });

  const getLiveSessionCwds: ProjectionStoreV2Shape["getLiveSessionCwds"] = () =>
    sql<{ readonly thread_id: ThreadId; readonly cwd: string }>`
      SELECT binding.thread_id, json_extract(session.payload_json, '$.cwd') AS cwd
      FROM orchestration_v2_projection_provider_sessions AS session
      JOIN orchestration_v2_projection_provider_session_bindings AS binding
        ON binding.provider_session_id = session.provider_session_id
      WHERE session.rowid IN (
        SELECT rowid FROM orchestration_v2_projection_provider_sessions
          INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
        WHERE status <> 'stopped'
      ) AND json_extract(session.payload_json,
        '$.capabilities.sessions.supportsMultipleProviderThreadsPerSession') = 0
    `.pipe(
      Effect.map((rows) => Map.groupBy(rows, (row) => row.thread_id)),
      Effect.mapError(shellSnapshotReadError),
    );

  const readShellRows = Effect.fn("ProjectionStore.readShellRows")(function* (
    threadRows: ReadonlyArray<ShellThreadRow>,
  ) {
    if (threadRows.length === 0) return null;
    const threadIds: Array<ThreadId> = [];
    const forkIds: Array<ThreadId> = [];
    const activeRunIds: Array<string> = [];
    for (const row of threadRows) {
      const id = ThreadId.make(row.thread_id);
      threadIds.push(id);
      if (row.inherits_history === 1) forkIds.push(id);
      if (row.active_run_id !== null && row.active_run_status === "running") {
        activeRunIds.push(row.active_run_id);
      }
    }
    const forkRows = forkIds.length === 0 ? [] : yield* selectShellForkRows(forkIds);
    return {
      threadRows,
      forkRows,
      runRows: forkRows.length === 0 ? [] : yield* selectShellForkRuns(forkRows),
      shellItemCountRows: yield* selectShellItemCounts(threadIds),
      providerThreadRows: yield* selectShellProviderThreadRows(threadIds),
      pendingTurnItemRows: yield* selectShellPendingTurnItemRows(threadIds, activeRunIds),
    };
  });

  const decodeShells = Effect.fn("ProjectionStore.decodeShells")(function* (
    rows: Effect.Success<ReturnType<typeof readShellRows>>,
  ) {
    if (rows === null) return [];
    const forkCounts = yield* shellForkCounts(rows.forkRows, rows.runRows);
    const itemCounts = new Map(
      rows.shellItemCountRows.map((row) => [row.thread_id, row.item_count]),
    );
    const background = yield* pendingBackgroundDataByThreadId(rows);
    const shells: Array<OrchestrationV2ThreadShell> = [];
    for (const row of rows.threadRows) {
      const state = yield* shellThreadStateFromRow({
        row,
        itemCount: itemCounts.get(row.thread_id) ?? 0,
        ...background,
      });
      let visibleItemCount = state.itemCount;
      if (row.inherits_history === 1) {
        const seen = new Set<string>();
        let id = row.thread_id;
        while (!seen.has(id)) {
          const fork = forkCounts.get(id);
          if (fork === undefined) break;
          seen.add(id);
          visibleItemCount += fork.count;
          id = fork.sourceId;
        }
      }
      shells.push(shellFromState({ state, visibleItemCount }));
    }
    return shells;
  });

  const readShellSnapshotRows = Effect.fn("ProjectionStore.readShellSnapshotRows")(function* (
    options: ShellSnapshotOptions | undefined,
  ) {
    const worktreePath = options?.worktreePath;
    const worktreeKey =
      worktreePath === undefined ? undefined : normalizeProjectPathForComparison(worktreePath);
    const targetThreadRows = (yield* selectShellThreadRows(undefined, options)).filter(
      (row) =>
        worktreePath === undefined ||
        (row.worktree_path !== null &&
          normalizeProjectPathForComparison(row.worktree_path) === worktreeKey),
    );
    const rows = yield* readShellRows(targetThreadRows);
    const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
        SELECT MAX(sequence) AS snapshot_sequence
        FROM orchestration_events
        WHERE application_event_version = 2
          AND aggregate_kind = 'thread'
      `;
    return { rows, snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0 };
  });

  const decodeShellSnapshot = Effect.fn("ProjectionStore.decodeShellSnapshot")(function* ({
    rows,
    snapshotSequence,
  }: Effect.Success<ReturnType<typeof readShellSnapshotRows>>) {
    const shells = yield* decodeShells(rows);
    return {
      schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
      snapshotSequence,
      threads: shells.filter((thread) => thread.archivedAt === null),
      archivedThreads: shells.filter((thread) => thread.archivedAt !== null),
    };
  }, Effect.mapError(shellSnapshotReadError));

  const readShellSnapshot: ProjectionStoreV2Shape["readShellSnapshot"] = (options) =>
    readShellSnapshotRows(options).pipe(
      Effect.mapError(shellSnapshotReadError),
      Effect.map(decodeShellSnapshot),
    );

  const getPullRequestSnapshot: ProjectionStoreV2Shape["getPullRequestSnapshot"] = Effect.fn(
    "ProjectionStore.getPullRequestSnapshot",
  )(function* ({ threadId, settled, excludeSubagents = false }) {
    const visible = sql`t.deleted_at IS NULL AND ${isNativeSessionListed(sql, "t")} AND ${
      threadId === undefined ? sql`t.archived_at IS NULL` : sql`t.thread_id = ${threadId}`
    }${
      threadId === undefined && excludeSubagents
        ? sql` AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'`
        : sql``
    }`;
    const unsettled = sql`(${indexedField("$.settledAt")} IS NULL
      AND ${indexedField("$.settledOverride")} IS NOT 'settled')`;
    // The cutoff takes the lowest thread ids first on ties, as in the stable newest-first sort.
    const backfill =
      settled === undefined || settled === "none"
        ? sql``
        : "recent" in settled
          ? sql` OR t.thread_id IN (
          SELECT t.thread_id FROM orchestration_v2_projection_threads t
          WHERE ${visible} AND NOT ${unsettled}
            AND json_extract(t.payload_json, '$.branch') IS NOT NULL
            AND json_extract(t.payload_json, '$.branchPullRequest') IS NULL
          ORDER BY t.updated_at DESC, t.thread_id ASC LIMIT ${settled.recent}
        )`
          : sql` OR t.thread_id IN (SELECT value FROM json_each(${encodeIdList(settled.threadIds)}))`;
    const { rows, sequenceRows } = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<ThreadPayloadRow>`
        SELECT t.payload_json, t.updated_at FROM orchestration_v2_projection_threads t
          WHERE ${visible}${settled === undefined ? sql`` : sql` AND (${unsettled}${backfill})`}
          ORDER BY t.updated_at ASC, t.thread_id ASC
        `;
        const sequenceRows = yield* sql<{ readonly snapshot_sequence: number | null }>`
          SELECT MAX(sequence) AS snapshot_sequence FROM orchestration_events
          WHERE application_event_version = 2 AND aggregate_kind = 'thread'
        `;
        return { rows, sequenceRows };
      }),
    );
    // Decode after releasing the reader, keeping rows and sequence from the same transaction.
    const threads = yield* Effect.forEach(rows, (row) =>
      decodePullRequestThreadRow(row).pipe(
        Effect.map((thread) => ({ ...thread, pullRequests: threadPullRequestsOf(thread) })),
      ),
    );
    return { snapshotSequence: sequenceRows[0]?.snapshot_sequence ?? 0, threads };
  }, Effect.mapError(shellSnapshotReadError));

  // The planner otherwise scans the whole (thread_id, type, status) index for this list.
  const PENDING_ITEMS_INDEX = sql.literal(
    "INDEXED BY orchestration_v2_projection_turn_items_shell_pending_idx",
  );
  // Matches migration 098's partial index on provider threads with pending background tasks.
  const providerThreadHasPendingTasksSql = sql`
      CASE WHEN json_valid(provider_thread.payload_json)
        THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
        ELSE 0 END
    `;
  const mayBeLiveSql = sql`
      t.thread_id IN (${liveRunThreadIds})
      -- Matches migration 079's partial index: an open delegated completion delivery can hold a
      -- completed parent in running until its wake run starts.
      OR t.thread_id IN (
        SELECT r.thread_id FROM orchestration_v2_projection_runs r
        WHERE CASE WHEN json_valid(r.payload_json)
          THEN json_type(r.payload_json, '$.delegatedCompletion.delivery') = 'object'
          ELSE 0 END
      )
      OR t.thread_id IN (
        SELECT request.thread_id FROM orchestration_v2_projection_runtime_requests request
        WHERE request.status = 'pending'
      )
      -- Same predicates as the shell's pending item and link reads, for their partial indexes.
      OR t.thread_id IN (
        SELECT item.thread_id
        FROM orchestration_v2_projection_turn_items item ${PENDING_ITEMS_INDEX}
        WHERE item.type IN ('command_execution', 'dynamic_tool', 'subagent')
          AND item.status NOT IN ('completed', 'interrupted', 'failed', 'cancelled')
      )
      OR t.thread_id IN (
        SELECT link_request.thread_id FROM orchestration_v2_projection_turn_items link_request
        WHERE link_request.type = 'link_request' AND link_request.status = 'waiting'
      )
      OR t.thread_id IN (${runlessWorkThreadIds})
      OR t.thread_id IN (
        SELECT provider_thread.thread_id
        FROM orchestration_v2_projection_provider_threads provider_thread
        WHERE ${providerThreadHasPendingTasksSql}
      )
      -- One list for the whole read: only watch candidates parse their links. CASE, not AND:
      -- SQLite 3.50 evaluates both AND operands here.
      OR t.thread_id IN (
        SELECT w.thread_id FROM orchestration_v2_projection_threads w
          INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
        WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
          AND CASE WHEN (CASE WHEN json_valid(w.payload_json)
              THEN json_type(w.payload_json, '$.pullRequests[0]') END) IS NOT NULL
            THEN EXISTS (
              SELECT 1 FROM json_each(w.payload_json, '$.pullRequests') link
              WHERE json_type(link.value, '$.watch') IS NOT NULL
            )
            ELSE 0 END
      )
    `;

  const activeListedShellSql = sql`
    t.deleted_at IS NULL
    AND t.archived_at IS NULL
    AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
    AND ${indexedField("$.lineage.sideChat")} IS NOT 1
    AND ${indexedField("$.lineage.workflowStep")} IS NOT 1
  `;

  const getAgentAwarenessSnapshot = Effect.fn("ProjectionStore.getAgentAwarenessSnapshot")(
    function* (
      threadId?: ThreadId,
      options?: {
        readonly completedAfter?: string;
      },
    ) {
      const { threadRows, providerThreadRows, pendingTurnItemRows } = yield* sql.withTransaction(
        Effect.gen(function* () {
          let threadRows: ReadonlyArray<ShellThreadRow>;
          if (threadId === undefined && options?.completedAfter !== undefined) {
            const completedAfter = options.completedAfter;
            const candidates = yield* sql<{
              readonly thread_id: string;
              readonly is_child: number;
            }>`
                -- One active index walk for listed threads, subagents, and recently completed
                -- side chats, so the live-work lists are built once.
                SELECT t.thread_id, ${indexedField("$.lineage.relationshipToParent")} IS 'subagent' AS is_child
                FROM orchestration_v2_projection_threads t
                  INDEXED BY orchestration_v2_projection_threads_active_shell_idx
                WHERE t.deleted_at IS NULL
                  AND t.archived_at IS NULL
                  AND (
                    (
                      (
                        ${indexedField("$.lineage.relationshipToParent")} IS 'subagent'
                        OR ${indexedField("$.lineage.sideChat")} IS NOT 1
                      )
                      AND (${mayBeLiveSql})
                    )
                    OR (
                      ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_runs r
                        WHERE r.thread_id = t.thread_id
                          AND r.status <> 'queued'
                          AND NOT (
                            r.status = 'cancelled'
                            AND json_extract(r.payload_json, '$.startedAt') IS NULL
                          )
                          AND (r.completed_at IS NULL) = 0
                          AND r.completed_at > ${completedAfter}
                      )
                    )
                  )
                UNION ALL
                -- A side chat also reaches its parent through a wait that needs the user.
                SELECT t.thread_id, 1 AS is_child
                FROM orchestration_v2_projection_threads t
                WHERE t.deleted_at IS NULL
                  AND t.archived_at IS NULL
                  AND ${indexedField("$.lineage.relationshipToParent")} IS NOT 'subagent'
                  AND ${indexedField("$.lineage.sideChat")} = 1
                  AND t.thread_id IN (
                    SELECT provider_thread.thread_id
                    FROM orchestration_v2_projection_provider_threads provider_thread,
                      json_each(CASE WHEN json_valid(provider_thread.payload_json)
                        THEN provider_thread.payload_json ELSE '{}' END,
                        '$.pendingBackgroundTasks') task
                    WHERE ${providerThreadHasPendingTasksSql}
                      AND json_extract(task.value, '$.needsUserAction') = 1
                  )
              `;
            if (candidates.length === 0) {
              return { threadRows: [], providerThreadRows: [], pendingTurnItemRows: [] };
            }
            const candidateIds = candidates.map((row) => ThreadId.make(row.thread_id));
            const childIds = new Set(
              candidates.flatMap((row) => (row.is_child === 1 ? [row.thread_id] : [])),
            );
            const fetchedRows = yield* selectShellThreadRows(undefined, {
              location: "active",
              threadIds: candidateIds,
              awarenessOnly: true,
            });
            threadRows =
              childIds.size === 0
                ? fetchedRows
                : [
                    ...fetchedRows.filter((row) => !childIds.has(row.thread_id)),
                    ...fetchedRows.filter((row) => childIds.has(row.thread_id)),
                  ];
          } else {
            threadRows = yield* selectShellThreadRows(
              threadId,
              threadId === undefined
                ? { location: "active", listedOnly: true, awarenessOnly: true }
                : { awarenessOnly: true },
            );
          }
          const ids = threadRows.map((row) => ThreadId.make(row.thread_id));
          const providerThreadRows =
            ids.length === 0 ? [] : yield* selectShellProviderThreadRows(ids);
          const pendingTurnItemRows =
            ids.length === 0
              ? []
              : yield* selectShellPendingTurnItemRows(
                  ids,
                  threadRows.flatMap((row) =>
                    row.active_run_id !== null && row.active_run_status === "running"
                      ? [row.active_run_id]
                      : [],
                  ),
                );
          return { threadRows, providerThreadRows, pendingTurnItemRows };
        }),
      );
      const { providerThreadsByThreadId, pendingTurnItemsByThreadId } =
        yield* pendingBackgroundDataByThreadId({ providerThreadRows, pendingTurnItemRows });
      const threads = yield* Effect.forEach(threadRows, (row) =>
        shellThreadStateFromRow({
          row,
          // Awareness never consumes timeline counts or inherited fork history.
          itemCount: 0,
          providerThreadsByThreadId,
          pendingTurnItemsByThreadId,
        }).pipe(
          Effect.map((state): AgentAwarenessThread => ({
            id: state.thread.id,
            projectId: state.thread.projectId,
            creationSource: state.thread.creationSource,
            archivedAt: state.thread.archivedAt,
            snoozedUntil: state.thread.snoozedUntil ?? null,
            snoozedAt: state.thread.snoozedAt ?? null,
            activeRunId: state.activeRunId,
            latestRunId: state.latestRunId,
            hasActionableProposedPlan: state.hasActionableProposedPlan,
            title: state.thread.title,
            lineage: state.thread.lineage,
            ...(state.thread.delegatedFrom == null
              ? {}
              : { delegatedFrom: state.thread.delegatedFrom }),
            modelSelection: state.thread.modelSelection,
            settledOverride: state.thread.settledOverride,
            updatedAt: state.updatedAt,
            status: state.latestRunStatus,
            activityRunStatus: state.activityRunStatus,
            latestRunCompletedAt: state.latestRunCompletedAt,
            latestRunStopRequested: state.latestRunStopRequested,
            latestRunBackgroundWake: state.latestRunBackgroundWake,
            latestRunQuiet: state.latestRunQuiet,
            pendingRuntimeRequest: state.pendingRuntimeRequest,
            pendingBackgroundTasks: state.pendingBackgroundTasks,
            runningSubagentCount: state.runningSubagentCount,
          })),
        ),
      );
      return { threads };
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const getShellSnapshot: ProjectionStoreV2Shape["getShellSnapshot"] = (options) =>
    sql
      .withTransaction(readShellSnapshotRows(options))
      .pipe(Effect.mapError(shellSnapshotReadError), Effect.flatMap(decodeShellSnapshot));

  const listLiveProjectThreadIds = Effect.fn("ProjectionStore.listLiveProjectThreadIds")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE project_id = ${projectId} AND deleted_at IS NULL
          ORDER BY created_at ASC, thread_id ASC
        `;
    return rows.map((row) => ThreadId.make(row.thread_id));
  }, Effect.mapError(shellSnapshotReadError));

  const getPendingHandoffSnapshot = Effect.fn("ProjectionStore.getPendingHandoffSnapshot")(
    function* () {
      const rows = yield* sql<{ readonly thread_id: string }>`
        SELECT t.thread_id FROM orchestration_v2_projection_threads t
          INDEXED BY orchestration_v2_projection_threads_pending_handoff_idx
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
          AND ${indexedField("$.handoff.state")} IN ('pending', 'departing')
        ORDER BY t.updated_at, t.thread_id
      `;
      // Replay from the same snapshot, including turns that end while recovery is running.
      const [latest] = yield* sql<{ readonly sequence: number | null }>`
        SELECT MAX(sequence) AS sequence FROM orchestration_events
          INDEXED BY idx_orchestration_events_application_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
      `;
      return {
        threadIds: rows.map((row) => ThreadId.make(row.thread_id)),
        snapshotSequence: latest?.sequence ?? 0,
      };
    },
    sql.withTransaction,
    Effect.mapError(shellSnapshotReadError),
  );

  const listActiveSubagentThreadIds = Effect.fn("ProjectionStore.listActiveSubagentThreadIds")(
    function* () {
      // A shell resume can have thousands of children. Send one string from the SQLite
      // worker and keep the inner scan ordered by the active shell index.
      const [row] = yield* sql<{ readonly ids: string }>`
        SELECT json_group_array(thread_id) AS ids FROM (
          SELECT thread_id
          FROM orchestration_v2_projection_threads t
          WHERE deleted_at IS NULL
            AND archived_at IS NULL
            AND ${indexedField("$.lineage.relationshipToParent")} = 'subagent'
          ORDER BY updated_at
        )
      `;
      return yield* decodeSubagentThreadIds(row?.ids ?? "[]");
    },
    Effect.mapError(shellSnapshotReadError),
  );

  const findAppOwnedTaskThreadId: ProjectionStoreV2Shape["findAppOwnedTaskThreadId"] = (taskId) =>
    sql<{ readonly thread_id: string }>`SELECT thread_id
        FROM orchestration_v2_projection_subagents
        WHERE subagent_id = ${taskId} AND origin = 'app_owned'`.pipe(
      Effect.map((rows) => (rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id))),
      Effect.mapError(shellSnapshotReadError),
    );

  const countThreads = Effect.fn("ProjectionStore.countThreads")(function* () {
    const rows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL AND ${isNativeSessionListed(sql, "t")}
      `;
    return rows[0]?.count ?? 0;
  }, Effect.mapError(shellSnapshotReadError));

  const findWelcomeThreadId = Effect.fn("ProjectionStore.findWelcomeThreadId")(function* (
    projectId: ProjectId,
  ) {
    const rows = yield* sql<{ readonly thread_id: string }>`
      SELECT t.thread_id
      FROM orchestration_v2_projection_threads t
        INDEXED BY orchestration_v2_projection_threads_active_shell_idx
      WHERE t.project_id = ${projectId} AND ${activeListedShellSql}
        -- Seek past unrelated history, or skip the active index entirely for an empty project.
        AND t.updated_at >= (
          SELECT MIN(updated_at) FROM orchestration_v2_projection_threads
          WHERE project_id = ${projectId}
        )
      ORDER BY t.updated_at ASC, t.thread_id ASC
      LIMIT 1
    `;
    return rows[0] === undefined ? null : ThreadId.make(rows[0].thread_id);
  }, Effect.mapError(shellSnapshotReadError));

  const listActiveShellIndex = Effect.fn("ProjectionStore.listActiveShellIndex")(function* () {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: string | null;
      readonly root_thread_id: string;
      readonly side_chat: number | null;
      readonly workflow_step: number | null;
      readonly delegated_from_environment_id: string | null;
      readonly delegated_from_thread_id: string | null;
      readonly delegated_from_title: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
      readonly pinned_at: string | null;
      readonly pin_order_key: string | null;
      readonly snoozed_until: string | null;
      readonly may_be_live: number;
      readonly has_remote_tasks: number;
    }>`
        SELECT
          t.thread_id,
          t.project_id,
          ${indexedField("$.lineage.relationshipToParent")} AS relationship_to_parent,
          ${indexedField("$.lineage.parentThreadId")} AS parent_thread_id,
          ${indexedField("$.lineage.rootThreadId")} AS root_thread_id,
          ${indexedField("$.lineage.sideChat")} AS side_chat,
          ${indexedField("$.lineage.workflowStep")} AS workflow_step,
          ${indexedField("$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${indexedField("$.delegatedFrom.threadId")} AS delegated_from_thread_id,
          ${indexedField("$.delegatedFrom.title")} AS delegated_from_title,
          ${indexedField("$.settledOverride")} AS settled_override,
          ${indexedField("$.settledAt")} AS settled_at,
          ${indexedField("$.pinnedAt")} AS pinned_at,
          ${indexedField("$.pinOrderKey")} AS pin_order_key,
          ${indexedField("$.snoozedUntil")} AS snoozed_until,
          -- A superset of isLiveSubagentShell: the sources of its run status, pending request,
          -- and pending background work. Each source is one list for the whole read, found
          -- through its partial index, so finished threads cost no lookups.
          (${mayBeLiveSql}) AS may_be_live,
          -- One list for the whole read, from the partial index alone. Pinned: SQLite otherwise
          -- picks child_thread_idx and parses every remote task's payload.
          t.thread_id IN (
            SELECT thread_id FROM orchestration_v2_projection_subagents
              INDEXED BY orchestration_v2_projection_subagents_remote_idx
            WHERE ${sql.literal(REMOTE_DELEGATED_TASK_CONDITION)}
          ) AS has_remote_tasks
        FROM orchestration_v2_projection_threads t
        WHERE t.deleted_at IS NULL
          AND ${isNativeSessionListed(sql, "t")}
          AND t.archived_at IS NULL
        ORDER BY t.updated_at ASC, t.thread_id ASC
      `;
    return rows.map((row): ActiveShellIndexEntry => ({
      id: ThreadId.make(row.thread_id),
      projectId: ProjectId.make(row.project_id),
      lineage: shellIndexLineage(row),
      ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
        ? {}
        : {
            delegatedFrom: {
              environmentId: EnvironmentId.make(row.delegated_from_environment_id),
              threadId: ThreadId.make(row.delegated_from_thread_id),
              title: row.delegated_from_title ?? "",
            },
          }),
      settledOverride:
        row.settled_override === "settled" || row.settled_override === "active"
          ? row.settled_override
          : null,
      settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
      pinnedAt: row.pinned_at === null ? null : DateTime.makeUnsafe(row.pinned_at),
      pinOrderKey: row.pin_order_key,
      snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
      mayBeLive: row.may_be_live === 1,
      hasRemoteTasks: row.has_remote_tasks === 1,
    }));
  }, Effect.mapError(shellSnapshotReadError));

  const listActiveThreadPage: ProjectionStoreV2Shape["listActiveThreadPage"] = Effect.fn(
    "ProjectionStore.listActiveThreadPage",
  )(function* ({ projectId, cursor, limit }) {
    const projectFilter =
      projectId === null
        ? sql``
        : sql`
      AND t.project_id = ${projectId}
      AND t.updated_at BETWEEN
        (SELECT MIN(updated_at) FROM orchestration_v2_projection_threads WHERE project_id = ${projectId})
        AND (SELECT MAX(updated_at) FROM orchestration_v2_projection_threads WHERE project_id = ${projectId})`;
    // Read whole timestamp ties at both page edges. SQLite's binary id order differs
    // from localeCompare, so only JavaScript can decide which tied ids belong on the page.
    const rows = yield* sql<{
      readonly id: ThreadId | null;
      readonly updated_at: string | null;
      readonly total: number;
      readonly skipped: number;
    }>`
      WITH active AS NOT MATERIALIZED (
        SELECT t.thread_id, t.updated_at FROM orchestration_v2_projection_threads t
          INDEXED BY orchestration_v2_projection_threads_active_shell_idx
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
          AND ${indexedField("$.lineage.sideChat")} IS NOT 1
          AND ${indexedField("$.lineage.workflowStep")} IS NOT 1
          ${projectFilter}
      ), page AS MATERIALIZED (
        SELECT updated_at FROM active ORDER BY updated_at DESC LIMIT ${limit} OFFSET ${cursor}
      ), counts AS (
        SELECT COUNT(*) AS total,
          COUNT(*) FILTER (WHERE updated_at > (SELECT MAX(updated_at) FROM page)) AS skipped
        FROM active
      ), tied AS MATERIALIZED (
        SELECT thread_id AS id, updated_at FROM active
        WHERE updated_at BETWEEN (SELECT MIN(updated_at) FROM page) AND (SELECT MAX(updated_at) FROM page)
      )
      SELECT counts.*, tied.* FROM counts LEFT JOIN tied ON TRUE
    `;
    const total = rows[0]?.total ?? 0;
    const start = cursor - (rows[0]?.skipped ?? 0);
    const threads = rows.flatMap(({ id, updated_at }) =>
      id === null || updated_at === null ? [] : [{ id, updatedAt: updated_at }],
    );
    threads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    return { total, threads: threads.slice(start, start + limit) };
  }, Effect.mapError(shellSnapshotReadError));

  const listActiveThreads = Effect.fn("ProjectionStore.listActiveThreads")(function* (
    projectId?: ProjectId,
    liveCandidatesOnly?: boolean,
    threadId?: ThreadId,
    archived?: boolean,
  ) {
    // After ANALYZE SQLite can scan the table and parse every payload for PR links.
    // The active shell index stores whether a thread has links.
    const index =
      liveCandidatesOnly && threadId === undefined
        ? sql`INDEXED BY orchestration_v2_projection_threads_active_shell_idx`
        : sql``;
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly project_id: string;
      readonly title: string;
      readonly updated_at: string;
      readonly relationship_to_parent: string | null;
      readonly parent_thread_id: string | null;
      readonly root_thread_id: string;
      readonly side_chat: number | null;
      readonly workflow_step: number | null;
      readonly delegated_from_environment_id: string | null;
      readonly delegated_from_thread_id: string | null;
      readonly delegated_from_title: string | null;
      readonly settled_override: string | null;
      readonly settled_at: string | null;
      readonly snoozed_until: string | null;
    }>`
        SELECT
          t.thread_id,
          t.project_id,
          t.title,
          t.updated_at,
          json_extract(t.payload_json, '$.lineage.relationshipToParent') AS relationship_to_parent,
          json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
          json_extract(t.payload_json, '$.lineage.rootThreadId') AS root_thread_id,
          json_extract(t.payload_json, '$.lineage.sideChat') AS side_chat,
          json_extract(t.payload_json, '$.lineage.workflowStep') AS workflow_step,
          json_extract(t.payload_json, '$.delegatedFrom.environmentId') AS delegated_from_environment_id,
          json_extract(t.payload_json, '$.delegatedFrom.threadId') AS delegated_from_thread_id,
          json_extract(t.payload_json, '$.delegatedFrom.title') AS delegated_from_title,
          json_extract(t.payload_json, '$.settledOverride') AS settled_override,
          json_extract(t.payload_json, '$.settledAt') AS settled_at,
          json_extract(t.payload_json, '$.snoozedUntil') AS snoozed_until
        FROM orchestration_v2_projection_threads t ${index}
        WHERE t.deleted_at IS NULL
          ${archived ? sql`AND t.archived_at IS NOT NULL` : sql`AND t.archived_at IS NULL`}
          ${projectId === undefined ? sql`` : sql`AND t.project_id = ${projectId}`}
          ${threadId === undefined ? sql`` : sql`AND t.thread_id = ${threadId}`}
          ${liveCandidatesOnly ? sql`AND (${mayBeLiveSql})` : sql``}
      `;
    return rows.map((row): ActiveThreadListEntry => ({
      id: ThreadId.make(row.thread_id),
      projectId: ProjectId.make(row.project_id),
      title: row.title,
      lineage: shellIndexLineage(row),
      ...(row.delegated_from_environment_id === null || row.delegated_from_thread_id === null
        ? {}
        : {
            delegatedFrom: {
              environmentId: EnvironmentId.make(row.delegated_from_environment_id),
              threadId: ThreadId.make(row.delegated_from_thread_id),
              title: row.delegated_from_title ?? "",
            },
          }),
      settledOverride:
        row.settled_override === "settled" || row.settled_override === "active"
          ? row.settled_override
          : null,
      settledAt: row.settled_at === null ? null : DateTime.makeUnsafe(row.settled_at),
      snoozedUntil: row.snoozed_until === null ? null : DateTime.makeUnsafe(row.snoozed_until),
      updatedAt: DateTime.makeUnsafe(row.updated_at),
    }));
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadLinkMetadata = Effect.fn("ProjectionStore.getThreadLinkMetadata")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{
      readonly thread_id: ThreadId;
      readonly title: string;
      readonly project_id: ProjectId;
    }>`
        SELECT thread_id, title, project_id
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
    return Object.fromEntries(
      rows.map((row) => [row.thread_id, { title: row.title, projectId: row.project_id }]),
    );
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadTitles = Effect.fn("ProjectionStore.getThreadTitles")(function* (
    threadIds: ReadonlyArray<ThreadId>,
  ) {
    if (threadIds.length === 0) return {};
    const rows = yield* sql<{ readonly thread_id: ThreadId; readonly title: string }>`
        SELECT thread_id, title
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL AND thread_id IN ${sql.in(threadIds)}
      `;
    return Object.fromEntries(rows.map((row) => [row.thread_id, row.title]));
  }, Effect.mapError(shellSnapshotReadError));

  const listOlderSettledThreads: ProjectionStoreV2Shape["listOlderSettledThreads"] = Effect.fn(
    "ProjectionStore.listOlderSettledThreads",
  )(function* ({ before, projectIds, limit }) {
    // Both indexes cover every field read here, so neither path seeks thread payloads.
    const index =
      projectIds === undefined
        ? sql`INDEXED BY orchestration_v2_projection_threads_active_shell_idx`
        : sql`INDEXED BY orchestration_v2_projection_threads_project_settled_idx`;
    const field = (path: string) => {
      const raw = sql.literal(`json_extract(t.payload_json, '${path}')`);
      // An indexed root id proves json_valid. Otherwise let json_extract handle legacy
      // payloads and raise the same error for malformed JSON.
      return sql`CASE WHEN ${indexedField("$.lineage.rootThreadId")} IS NULL
        THEN ${raw} ELSE ${indexedField(path)} END`;
    };
    // ISO strings in one format, so string order is time order.
    const older = sql`
        SELECT t.thread_id, t.project_id,
          ${field("$.settledAt")} AS settled_at,
          ${field("$.delegatedFrom.environmentId")} AS delegated_from_environment_id,
          ${field("$.delegatedFrom.threadId")} AS delegated_from_thread_id
        FROM orchestration_v2_projection_threads t ${index}
        WHERE t.deleted_at IS NULL
          AND ${isNativeSessionListed(sql, "t")}
          AND t.archived_at IS NULL
          AND ${field("$.lineage.relationshipToParent")} IS NOT 'subagent'
          AND ${field("$.lineage.sideChat")} IS NOT 1
          AND ${field("$.lineage.workflowStep")} IS NOT 1
          AND ${field("$.settledOverride")} = 'settled'
          ${projectIds === undefined ? sql`` : sql`AND t.project_id IN ${sql.in(projectIds)}`}
      `;
    const belowCursor =
      before.threadId === undefined
        ? sql`older.settled_at < ${before.settledAt}`
        : sql`(older.settled_at < ${before.settledAt}
              OR (older.settled_at = ${before.settledAt} AND older.thread_id > ${before.threadId}))`;
    const listed = sql`${belowCursor}
      AND (older.delegated_from_environment_id IS NULL OR older.delegated_from_thread_id IS NULL)`;
    const pageRows =
      limit === 0
        ? []
        : yield* sql<{ readonly thread_id: string }>`
              WITH older AS (${older})
              SELECT older.thread_id FROM older
              WHERE ${listed}
              ORDER BY older.settled_at DESC, older.thread_id ASC
              LIMIT ${limit}
            `;
    const countRows =
      limit !== 0
        ? []
        : yield* sql<{ readonly project_id: string; readonly count: number }>`
              WITH older AS (${older})
              SELECT older.project_id, COUNT(*) AS count FROM older
              WHERE ${listed}
              GROUP BY older.project_id
            `;
    return {
      threadIds: pageRows.map((row) => ThreadId.make(row.thread_id)),
      counts: countRows.map((row) => ({
        projectId: ProjectId.make(row.project_id),
        count: row.count,
      })),
    };
  }, Effect.mapError(shellSnapshotReadError));

  const getThreadShell: ProjectionStoreV2Shape["getThreadShell"] = (threadId) =>
    sql.withTransaction(selectShellThreadRows(threadId).pipe(Effect.flatMap(readShellRows))).pipe(
      Effect.flatMap(decodeShells),
      Effect.map((shells) => shells[0] ?? null),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );

  const getCheckpointScopeCwds: ProjectionStoreV2Shape["getCheckpointScopeCwds"] = () =>
    sql<{ readonly thread_id: ThreadId; readonly cwd: string }>`
        SELECT thread_id, json_extract(payload_json, '$.cwd') AS cwd
        FROM orchestration_v2_projection_checkpoint_scopes
      `.pipe(
      Effect.map((rows) => Map.groupBy(rows, (row) => row.thread_id)),
      Effect.mapError(shellSnapshotReadError),
    );
  return {
    getLiveSessionCwds,
    getPendingHandoffSnapshot,
    findWelcomeThreadId,
    getCheckpointScopeCwds,
    presentedShellRunId,
    getSettlementCandidates,
    getOpenRemoteDelegatedTasks,
    getThreadsWithPullRequests,
    getThreadWorktreePaths,
    readShellSnapshot,
    getPullRequestSnapshot,
    getAgentAwarenessSnapshot,
    getShellSnapshot,
    listLiveProjectThreadIds,
    listActiveSubagentThreadIds,
    findAppOwnedTaskThreadId,
    countThreads,
    listActiveShellIndex,
    listActiveThreads,
    listActiveThreadPage,
    readShellRows,
    decodeShells,
    selectShellThreadRows,
    shellSnapshotReadError,
    getThreadLinkMetadata,
    getThreadTitles,
    listOlderSettledThreads,
    getThreadShell,
  };
}

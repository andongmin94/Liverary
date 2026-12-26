import { withStepNodes, PROVIDER_TURN_USAGE_UPDATED_AT } from "./projectionPayloads.ts";
import {
  OrchestrationV2Subagent as OrchestrationV2SubagentSchema,
  OrchestrationV2DelegatedCompletionTaskDeliveryState as OrchestrationV2DelegatedCompletionTaskDeliveryStateSchema,
  type OrchestrationV2ThreadForkSourcePoint,
  type OrchestrationV2Subagent,
  type OrchestrationV2DelegatedCompletionTaskDeliveryState,
} from "@liverary/contracts";
import { type ThreadPayloadRow, decodeThreadRow } from "./projectionPayloads.ts";
import { THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES } from "./threadHistoryPaging.ts";
import { runRanAfter } from "@liverary/shared/orchestrationV2ThreadError";
import {
  anchorsModelSwitch,
  isModelSwitchCandidate,
  isShownUserMessageItem,
} from "./modelSwitch.ts";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@liverary/contracts";
import {
  isProviderNativeSubagentThread,
  RunId,
  MessageId,
  ThreadId,
  TurnItemId,
  NodeId,
} from "@liverary/contracts";
import { buildVisibleTurnItems, inheritedRunFork } from "./projectionTimeline.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { DELEGATED_TASK_MESSAGE_CONDITION } from "./delegatedTaskMessage.ts";
import {
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
  controlReadError,
  snapshotReadError,
} from "./ProjectionStoreErrors.ts";
import {
  isThreadHistoryUserTurn,
  encodeThreadHistoryCursor,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { activeLocalTurnItems, withLocalVisibleTurnItems } from "./projectionEvents.ts";
import {
  decodeForkRunIds,
  encodeForkRunIds,
  ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
  type PayloadRow,
  encodeIdList,
  decodeRunPayload,
  decodeRunAttemptPayload,
  decodeNodePayload,
  decodeSubagentPayload,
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
  nullableStringField,
  decodeRows,
} from "./projectionPayloads.ts";
import type {
  ProjectionRecordFilter,
  ProjectionRecordField,
  ProjectionRecords,
  ProjectionStoreV2Shape,
} from "./ProjectionStore.ts";
import type { makeProjectionWindowReader, ProjectionWindow } from "./projectionWindow.ts";

const PROMPT_NARROWING_BLOCKING_FILTERS = [
  "runIds",
  "includeUnfinishedRuns",
  "runDelegatedTaskIds",
  "runForMessageId",
  "scheduledRunMessageId",
  "runStatuses",
  "latestRunLimit",
  "latestStartedRunOnly",
  "forkSource",
  "delegatedDeliveriesOnly",
  "mailboxDelivery",
  "turnItemRunId",
  "turnItemRunIds",
  "turnItemNodeIds",
  "turnItemId",
  "turnItemRequestIds",
  "turnItemStatuses",
  "firstUserMessageItemForMessageId",
] as const satisfies ReadonlyArray<keyof ProjectionRecordFilter>;

// Empty filters still scan SQLite rows; short-circuit them, including turnItemTypes: [].
const matchesNothing = (...filters: ReadonlyArray<ReadonlyArray<unknown> | undefined>) =>
  filters.some((values) => values?.length === 0);

function messageIdForTurnItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
      return item.messageId;
    default:
      return null;
  }
}

function sortMessagesByTurnItemOrder(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  messageOrdinals = new Map<string, number>(),
): Array<OrchestrationV2ConversationMessage> {
  for (const turnItem of turnItems) {
    const messageId = messageIdForTurnItem(turnItem);
    if (messageId === null) {
      continue;
    }
    const existing = messageOrdinals.get(messageId);
    if (existing === undefined || turnItem.ordinal < existing) {
      messageOrdinals.set(messageId, turnItem.ordinal);
    }
  }

  return messages.toSorted((left, right) => {
    const leftOrdinal = messageOrdinals.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightOrdinal = messageOrdinals.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) {
      return leftOrdinal - rightOrdinal;
    }

    const leftCreatedAt = DateTime.toEpochMillis(left.createdAt);
    const rightCreatedAt = DateTime.toEpochMillis(right.createdAt);
    if (leftCreatedAt !== rightCreatedAt) {
      return leftCreatedAt - rightCreatedAt;
    }

    return left.id.localeCompare(right.id);
  });
}

const ENDED_SUBAGENT_STATUSES: ReadonlyArray<OrchestrationV2Subagent["status"]> = [
  "completed",
  "failed",
  "cancelled",
  "interrupted",
];
const OPEN_SUBAGENT_STATUSES = OrchestrationV2SubagentSchema.fields.status.literals.filter(
  (status) => !ENDED_SUBAGENT_STATUSES.includes(status),
);
const SETTLED_DELIVERY_STATES: ReadonlyArray<OrchestrationV2DelegatedCompletionTaskDeliveryState> =
  ["acknowledged", "delivered", "disposed"];
const OWED_DELIVERY_STATES =
  OrchestrationV2DelegatedCompletionTaskDeliveryStateSchema.literals.filter(
    (state) => !SETTLED_DELIVERY_STATES.includes(state),
  );

export function makeProjectionThreadReads(
  sql: SqlClient.SqlClient,
  liveNodesIndex: Statement.Fragment,
  presentedShellRunId: (threadId: Statement.Fragment) => Statement.Fragment,
  retainedWindowRows: ReturnType<typeof makeProjectionWindowReader>,
) {
  // Every task except the settled ones: ended, with the completion acknowledged, delivered or
  // disposed, outside an active run. Each branch seeks the tasks it keeps; a NOT over the thread
  // checks every settled task instead. A task's run is always a run of its own thread.
  const unsettledSubagentRowids = (threadId: ThreadId) => sql`
      SELECT rowid FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE thread_id = ${threadId} AND ${sql.in("status", OPEN_SUBAGENT_STATUSES)}
      UNION ALL
      SELECT rowid FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE thread_id = ${threadId} AND ${sql.in("status", ENDED_SUBAGENT_STATUSES)}
        AND completion_delivery_state IS NULL
      UNION ALL
      SELECT rowid FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
      WHERE thread_id = ${threadId} AND ${sql.in("status", ENDED_SUBAGENT_STATUSES)}
        AND ${sql.in("completion_delivery_state", OWED_DELIVERY_STATES)}
      UNION ALL
      SELECT task.rowid
      FROM orchestration_v2_projection_runs AS run
        INDEXED BY orchestration_v2_projection_runs_recovery_idx
      CROSS JOIN orchestration_v2_projection_subagents AS task
        INDEXED BY orchestration_v2_projection_subagents_settled_idx
        ON task.run_id = run.run_id
      WHERE run.thread_id = ${threadId}
        AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
        AND task.thread_id = ${threadId} AND ${sql.in("task.status", ENDED_SUBAGENT_STATUSES)}
        AND ${sql.in("task.completion_delivery_state", SETTLED_DELIVERY_STATES)}
    `;

  // A todo list is never closed when its run ends, so a long thread holds an active one per
  // old run. Counting those as live work drags each run's nodes and subagents into every window.
  const todoListOfSettledRun = (row: Statement.Fragment) => sql`(
      ${row}.kind = 'todo_list' AND ${row}.run_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS todo_run
          INDEXED BY orchestration_v2_projection_runs_run_status_idx
        WHERE todo_run.run_id = ${row}.run_id
          AND todo_run.status IN ('queued','preparing','starting','running','waiting')
      ))`;

  const providerThreadHasPendingBackgroundTasks = sql`CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END`;

  // Start from the few owned provider threads; a thread can have a large settled node history.
  const nodesOwningProviderThreads = (threadId: ThreadId) => sql`
      SELECT owner.node_id
      FROM orchestration_v2_projection_provider_threads AS owned
        INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
      CROSS JOIN orchestration_v2_projection_nodes AS owner
        ON owner.node_id = owned.owner_node_id
      WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
    `;

  const turnItemPredicates = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) =>
    sql`
        ${
          filter?.archiveWorkOnly
            ? sql`AND (type <> 'command_execution' OR run_id IN (
                SELECT run_id FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND status = 'preparing'
              ))`
            : sql``
        }
        ${filter?.turnItemId === undefined ? sql`` : sql`AND turn_item_id = ${filter.turnItemId}`}
        ${filter?.turnItemRequestIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.requestId') IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemRequestIds)}))`}
        ${filter?.turnItemTypes === undefined ? sql`` : sql`AND type IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemTypes)}))`}
        ${filter?.turnItemStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemStatuses)}))`}
        ${filter?.turnItemRunId === undefined ? sql`` : sql`AND run_id = ${filter.turnItemRunId}`}
        ${filter?.turnItemNodeIds === undefined ? sql`` : sql`AND node_id IN (SELECT value FROM json_each(${encodeIdList(filter.turnItemNodeIds)}))`}
        ${filter?.turnItemRunIds === undefined ? sql`` : ownerRunIdsMatch("orchestration_v2_projection_turn_items", threadId, filter.turnItemRunIds)}
      `;

  const turnItemMatch = (threadId: ThreadId, filter: ProjectionRecordFilter | undefined) => sql`
      ${threadColumn(filter?.turnItemNodeIds)} = ${threadId}
        ${turnItemPredicates(threadId, filter)}
    `;

  // SQLite seeks no OR of `run_id IN (...)` and `run_id IS NULL` on the run index and walks the
  // whole thread instead, so a mixed list seeks each part on its own.
  const ownerRunIdsMatch = (
    table: "orchestration_v2_projection_turn_items" | "orchestration_v2_projection_subagents",
    threadId: ThreadId,
    runIds: ReadonlyArray<RunId | null>,
  ) => {
    const ids = runIds.filter((id): id is RunId => id !== null);
    const inRuns = sql`run_id IN (SELECT value FROM json_each(${encodeIdList(ids)}))`;
    if (!runIds.includes(null)) return sql`AND ${inRuns}`;
    if (ids.length === 0) return sql`AND run_id IS NULL`;
    return sql`AND rowid IN (
        SELECT rowid FROM ${sql.literal(table)}
        WHERE thread_id = ${threadId} AND ${inRuns}
        UNION ALL
        SELECT rowid FROM ${sql.literal(table)}
        WHERE thread_id = ${threadId} AND run_id IS NULL
      )`;
  };

  /** The unary + keeps SQLite on the ordinal index, which stops at the first match. */
  const forkSourceRunId = (threadId: ThreadId, point: OrchestrationV2ThreadForkSourcePoint) => {
    switch (point.type) {
      case "run":
        return sql`SELECT run_id FROM orchestration_v2_projection_runs
          WHERE run_id = ${point.runId} AND +thread_id = ${threadId}`;
      case "checkpoint":
        return sql`SELECT run_id FROM orchestration_v2_projection_checkpoints
          WHERE checkpoint_id = ${point.checkpointId} AND +thread_id = ${threadId}`;
      case "latest_stable":
        return sql`SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND +status = 'completed'
            AND json_extract(payload_json, '$.checkpointId') IS NOT NULL
          ORDER BY ordinal DESC LIMIT 1`;
    }
  };

  // An id filter reads by primary key. `+` keeps SQLite off the thread index, which walks
  // every row of the thread to find the few ids.
  const threadColumn = (ids: ReadonlyArray<unknown> | undefined, column = "thread_id") =>
    sql.literal(ids === undefined ? column : `+${column}`);

  // Match the partial index from migration 104 for both completion and Stop.
  const delegatedTaskRunsMatch = (taskIds: ReadonlyArray<NodeId>) => sql`
      json_valid(payload_json) AND json_extract(payload_json, '$.delegatedTaskId') IS NOT NULL
      AND json_extract(payload_json, '$.delegatedTaskId') IN (SELECT value FROM json_each(${encodeIdList(taskIds)}))`;

  const unfinishedRunIds = (threadId: ThreadId) => sql`
        SELECT run_id
        FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_recovery_idx
        WHERE thread_id = ${threadId}
          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')`;

  const delegatedDeliveryRunIds = (threadId: ThreadId) => sql`
      SELECT run_id FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_delegated_delivery_idx
      WHERE thread_id = ${threadId}
        AND CASE WHEN json_valid(payload_json)
          THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
          ELSE 0 END`;

  const pendingRestartRunIds = (threadId: ThreadId) => sql`
        SELECT substr(effect_id, length('effect:restart-continuation:') + 1)
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND status IN ('pending', 'running')
          AND effect_type = 'provider-runtime.continue'
          AND effect_id GLOB 'effect:restart-continuation:*'`;

  const runIdsMatch = (
    threadId: ThreadId,
    ids: ReadonlyArray<RunId>,
    filter: ProjectionRecordFilter | undefined,
  ) => {
    const knownIds = sql`
        SELECT value FROM json_each(${encodeIdList(ids)})
        ${
          filter?.includeUnfinishedRuns
            ? sql`UNION ${unfinishedRunIds(threadId)} UNION ${pendingRestartRunIds(threadId)}`
            : sql``
        }
        ${
          filter?.runDelegatedTaskIds === undefined
            ? sql``
            : sql`
          UNION SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} AND ${delegatedTaskRunsMatch(filter.runDelegatedTaskIds)}`
        }
      `;
    if (filter?.includeRestartContinuations !== true) return sql`AND run_id IN (${knownIds})`;
    // Full run reads are in ordinal order, so the first continuation wins if a run has two.
    // The unary + removes the CTE column's TEXT affinity so SQLite seeks both index keys.
    return sql`AND run_id IN (
        WITH RECURSIVE run_chain(run_id) AS (
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE +thread_id = ${threadId} AND run_id IN (${knownIds})
          UNION
          SELECT (
            SELECT continuation.run_id
            FROM orchestration_v2_projection_runs AS continuation
              INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
            WHERE continuation.thread_id = ${threadId} AND json_valid(continuation.payload_json)
              AND json_extract(continuation.payload_json, '$.restartContinuationOfRunId') = +run_chain.run_id
            ORDER BY continuation.ordinal ASC LIMIT 1
          ) FROM run_chain WHERE run_chain.run_id IS NOT NULL
        )
        SELECT run_id FROM run_chain WHERE run_id IS NOT NULL
      )`;
  };

  /**
   * The runs whose records a dispatch or queued start reads. Index seeks only, so it stays
   * bounded on long threads whether or not they were ever compacted.
   */
  const recentCommandRunIds = Effect.fn("ProjectionStore.recentCommandRunIds")(function* (
    threadId: ThreadId,
    keep: NonNullable<ProjectionRecordFilter["recentCommandRuns"]>,
    forStop = false,
  ) {
    const recent = yield* sql<{ readonly run_id: RunId }>`
        ${unfinishedRunIds(threadId)}
        UNION
        SELECT run_id
        FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_last_executed_idx
        WHERE thread_id = ${threadId}
          AND (completed_at IS NULL) = 1
          AND status <> 'queued'
          AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
        UNION
        SELECT run_id FROM (
          SELECT run_id
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId} ${forStop ? sql`AND status <> 'queued'` : sql``}
          ORDER BY ordinal DESC
          LIMIT 1
        )
        UNION
        SELECT run_id FROM (
          SELECT run_id
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND status <> 'queued'
            AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
          ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC, run_id DESC
          LIMIT 1
        )
        ${
          keep.keepMessageId === undefined
            ? sql``
            : sql`
        UNION
        SELECT message.run_id
        FROM orchestration_v2_projection_messages AS message
        WHERE message.message_id = ${keep.keepMessageId}
          AND message.thread_id = ${threadId} AND message.run_id IS NOT NULL`
        }
        ${
          forStop
            ? sql`
        UNION
              ${delegatedDeliveryRunIds(threadId)}
        UNION
              ${pendingRestartRunIds(threadId)}`
            : sql``
        }
      `;
    return [...new Set([...recent.map((row) => row.run_id), ...keep.keepRunIds])];
  });

  // The fold index holds each row's type. Reject tool output before fetching its payload page.
  // The inline flag is always nonnegative; its predicate makes migration 139's index eligible.
  const readCommandPrompts = (threadId: ThreadId, runIds: ReadonlyArray<string>) =>
    sql<PayloadRow>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
        WHERE thread_id = ${threadId} AND type = 'user_message' AND inline_work_output >= 0
          AND run_id IN (SELECT value FROM json_each(${encodeIdList(runIds)}))
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));

  // Must match migration 172. Even a completed run can carry work owed to the next prompt.
  const turnStartExceptions = sql`(status <> 'completed' OR (json_valid(payload_json) AND (
      json_extract(payload_json, '$.freshContext') = 1
      OR json_extract(payload_json, '$.restartCancelledBackgroundWork') IS NOT NULL
      OR json_extract(payload_json, '$.delegatedCompletion.disposition') = 'stopped'
      OR json_extract(payload_json, '$.delegatedCompletion.reopenedAfterStop') = 1
    )))`;

  // Completion, ordinal and wall-clock start order can all differ for held queues.
  const dispatchRunIds = Effect.fn("ProjectionStore.dispatchRunIds")(function* (
    threadId: ThreadId,
    recent: ReadonlyArray<RunId>,
  ) {
    const rows = yield* sql<{ run_id: RunId }>`
        SELECT run_id FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_turn_start_idx
        WHERE thread_id = ${threadId} AND ${turnStartExceptions}
        UNION
        SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} AND ordinal = 1
        UNION
        SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
          WHERE thread_id = ${threadId} AND status = 'completed'
          ORDER BY ordinal DESC LIMIT 1
        )
        UNION
        SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_started_idx
          WHERE thread_id = ${threadId} AND status = 'completed' AND json_valid(payload_json)
          ORDER BY json_extract(payload_json, '$.startedAt') DESC, ordinal DESC LIMIT 1
        )
        UNION
        SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_model_anchor_idx
          WHERE thread_id = ${threadId} AND status = 'completed' AND model_anchor = 1
          ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC LIMIT 1
        )
        UNION
        SELECT json_extract(payload_json, '$.delegatedCompletion.parentRunId')
        FROM orchestration_v2_projection_messages INDEXED BY orchestration_v2_projection_messages_run_idx
        WHERE thread_id = ${threadId} AND run_id IN (SELECT value FROM json_each(${encodeIdList(recent)}))
          AND role = 'user' AND json_extract(payload_json, '$.delegatedCompletion.parentRunId') IS NOT NULL
      `;
    return [...recent, ...rows.map((row) => row.run_id)];
  });

  // One index seek per reason to keep a run: as a single OR these read every run of the thread.
  const runIdsFromFloor = (
    threadId: ThreadId,
    floor: {
      readonly keep_from_ordinal: number;
      readonly completed_at: string;
      readonly started_at: string;
    },
  ) => sql`
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_turn_start_idx
      WHERE thread_id = ${threadId} AND ${turnStartExceptions}
        AND (status <> 'completed' OR json_extract(payload_json, '$.freshContext') IS 1)
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
      WHERE thread_id = ${threadId} AND ordinal = 1
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
      WHERE thread_id = ${threadId} AND ordinal >= ${floor.keep_from_ordinal}
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_last_executed_idx
      WHERE thread_id = ${threadId} AND (completed_at IS NULL) = 1
        AND status <> 'queued'
        AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_last_executed_idx
      WHERE thread_id = ${threadId} AND (completed_at IS NULL) = 0
        AND completed_at > ${floor.completed_at}
        AND status <> 'queued'
        AND NOT (status = 'cancelled' AND json_extract(payload_json, '$.startedAt') IS NULL)
      UNION
      SELECT run_id FROM orchestration_v2_projection_runs
        INDEXED BY orchestration_v2_projection_runs_started_idx
      WHERE thread_id = ${threadId} AND status = 'completed' AND json_valid(payload_json)
        AND json_extract(payload_json, '$.startedAt') > ${floor.started_at}`;
  const completedCommandRunFloor = Effect.fn("ProjectionStore.completedCommandRunFloor")(function* (
    threadId: ThreadId,
  ) {
    const [floor] = yield* sql<{
      readonly run_id: RunId;
      readonly user_message_id: MessageId;
      readonly keep_from_ordinal: number;
      readonly completed_at: string;
      readonly started_at: string;
    }>`
          WITH latest AS (
            SELECT run_id, ordinal, completed_at, provider_instance_id,
              json_extract(payload_json, '$.userMessageId') AS user_message_id,
              json_extract(payload_json, '$.startedAt') AS started_at
            FROM orchestration_v2_projection_runs
              INDEXED BY orchestration_v2_projection_runs_thread_ordinal_idx
            WHERE thread_id = ${threadId} AND status = 'completed'
            ORDER BY ordinal DESC
            LIMIT 1
          )
          -- A queued run needs every later run to detect whether it was overtaken.
          SELECT run_id, user_message_id, completed_at, started_at,
            MIN(ordinal, COALESCE((
              SELECT MIN(ordinal) FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE thread_id = ${threadId} AND status = 'queued'
            ), ordinal)) AS keep_from_ordinal
          FROM latest
          WHERE completed_at IS NOT NULL AND started_at IS NOT NULL
            AND provider_instance_id = (
              SELECT json_extract(payload_json, '$.modelSelection.instanceId')
              FROM orchestration_v2_projection_threads
              WHERE thread_id = ${threadId}
            )
            -- A send can resolve to a steer or restart when there is an active run.
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status IN ('preparing', 'starting', 'running', 'waiting')
            )
            -- Every run used this instance when the first and last in index order did; NULL sorts first.
            AND provider_instance_id = (
              SELECT run.provider_instance_id FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_thread_instance_idx
              WHERE run.thread_id = ${threadId}
                ORDER BY run.provider_instance_id LIMIT 1
            )
            AND provider_instance_id = (
              SELECT run.provider_instance_id FROM orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_thread_instance_idx
              WHERE run.thread_id = ${threadId}
              ORDER BY run.provider_instance_id DESC LIMIT 1
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.thread_id = ${threadId}
                AND provider_thread.owner_node_id IS NULL
                AND provider_thread.provider_instance_id IS NOT latest.provider_instance_id
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runs AS queued
              LEFT JOIN orchestration_v2_projection_messages AS message
                ON message.message_id = json_extract(queued.payload_json, '$.userMessageId')
              WHERE queued.thread_id = ${threadId} AND queued.status = 'queued'
                AND (
                  json_extract(queued.payload_json, '$.modelSelection.instanceId') IS NOT latest.provider_instance_id OR
                  json_extract(message.payload_json, '$.delegatedCompletion') IS NOT NULL OR
                  json_extract(message.payload_json, '$.notification') IS NOT NULL
                )
            )
        `;
    if (floor === undefined) return undefined;
    const prompts = yield* readCommandPrompts(threadId, [floor.run_id]);
    return prompts.some(
      (item) =>
        item.type === "user_message" &&
        item.messageId === floor.user_message_id &&
        isShownUserMessageItem(item),
    )
      ? floor
      : undefined;
  });

  /**
   * What a command reads of prompts and errors: the failed errors of every run, and the prompts
   * of the recent runs, of fresh-context runs and the first run, and of the newest runs back to the one
   * `modelSwitchSince` measures from. That one can be older than the recent runs.
   */
  const commandTurnItems = Effect.fn("ProjectionStore.commandTurnItems")(function* (
    threadId: ThreadId,
    runs: ReadonlyArray<OrchestrationV2Run>,
    recentRunIds: ReadonlyArray<RunId>,
  ) {
    const errors = yield* sql<PayloadRow>`
        SELECT payload_json
        FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_failed_error_idx
        WHERE thread_id = ${threadId} AND type = 'error' AND status = 'failed'
      `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
    const read = new Set<string>(recentRunIds);
    for (const run of runs) if (run.freshContext === true || run.ordinal === 1) read.add(run.id);
    const readPromotedPrompts = (candidates: ReadonlyArray<OrchestrationV2Run>) => {
      const messageIds = candidates.flatMap((run) =>
        run.status === "cancelled" && run.startedAt === null ? [run.userMessageId] : [],
      );
      return messageIds.length === 0
        ? Effect.succeed([])
        : sql<PayloadRow>`
              SELECT payload_json
              FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
              WHERE thread_id = ${threadId}
                AND type IN ('user_message', 'assistant_message')
                AND json_valid(payload_json)
                AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(messageIds)}))
                AND type = 'user_message'
            `.pipe(Effect.flatMap(decodeRows(decodeTurnItemPayload, threadId)));
    };
    const prompts = yield* readCommandPrompts(threadId, [...read]);
    const seenPromptIds = new Set<string>(prompts.map((item) => item.id));
    const appendPrompts = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
      for (const item of items) {
        if (seenPromptIds.has(item.id)) continue;
        seenPromptIds.add(item.id);
        prompts.push(item);
      }
    };
    appendPrompts(yield* readPromotedPrompts(runs.filter((run) => read.has(run.id))));
    const shownMessageIds = new Set<string>();
    const showPrompts = (items: ReadonlyArray<OrchestrationV2TurnItem>) => {
      for (const item of items) {
        if (item.type === "user_message" && isShownUserMessageItem(item)) {
          shownMessageIds.add(item.messageId);
        }
      }
    };
    showPrompts(prompts);
    const newestFirst = runs
      .filter(isModelSwitchCandidate)
      .toSorted((left, right) => (runRanAfter(left, right) ? -1 : 1));
    // The batches double, so a thread with no such run takes few queries.
    for (let start = 0, size = 1; start < newestFirst.length; start += size, size *= 2) {
      const batch = newestFirst.slice(start, start + size);
      const unread = batch.filter((run) => !read.has(run.id));
      if (unread.length > 0) {
        for (const run of unread) read.add(run.id);
        const more = [
          ...(yield* readCommandPrompts(
            threadId,
            unread.map((run) => run.id),
          )),
          ...(yield* readPromotedPrompts(unread)),
        ];
        showPrompts(more);
        appendPrompts(more);
      }
      if (batch.some((run) => anchorsModelSwitch(run, shownMessageIds))) break;
    }
    return [...errors, ...prompts].toSorted(
      (left, right) =>
        left.ordinal - right.ordinal || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  });

  const getForkSourceRunIds = Effect.fn("ProjectionStore.getForkSourceRunIds")(
    function* (threadId: ThreadId) {
      const rows = yield* sql<{ readonly run_ids: string }>`
          SELECT COALESCE(fork.fork_run_ids_json, (
            SELECT json_group_array(run.run_id)
            FROM orchestration_v2_projection_runs AS run
            WHERE run.thread_id = json_extract(fork.payload_json, '$.forkedFrom.threadId')
              AND run.ordinal <= (
                SELECT ordinal FROM orchestration_v2_projection_runs
                WHERE run_id = json_extract(fork.payload_json, '$.forkedFrom.runId')
              )
              AND NOT COALESCE(
                run.status = 'rolled_back' AND julianday(run.completed_at) < julianday(fork.created_at), 0
              )
          )) AS run_ids
          FROM orchestration_v2_projection_threads AS fork WHERE fork.thread_id = ${threadId}
        `;
      return yield* decodeForkRunIds(rows[0]?.run_ids ?? "[]");
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const readCanonicalProjection = Effect.fn("ProjectionStore.readCanonicalProjection")(
    function* (
      threadId: ThreadId,
      window?: ProjectionWindow,
      fields?: ReadonlyArray<ProjectionRecordField>,
      filter?: ProjectionRecordFilter,
    ) {
      const threadRows = yield* sql<
        ThreadPayloadRow & { readonly fork_source_run_id?: RunId | null }
      >`
        SELECT payload_json, updated_at${
          filter?.forkSource === undefined
            ? sql``
            : sql`, (${forkSourceRunId(threadId, filter.forkSource.point)}) AS fork_source_run_id`
        }
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
      const threadRow = threadRows[0];
      if (!threadRow) {
        return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      }
      const recentRuns =
        window === undefined && filter?.recentCommandRuns !== undefined
          ? yield* recentCommandRunIds(threadId, filter.recentCommandRuns)
          : null;
      const recentRunIds = recentRuns === null ? null : encodeIdList(recentRuns);
      const delivery = filter?.mailboxDelivery;
      const deliveryRun = sql`SELECT run_id FROM orchestration_v2_projection_messages
        WHERE message_id = ${delivery?.messageId ?? null} AND +thread_id = ${threadId}`;
      const selectedRunIds =
        recentRuns !== null && filter?.recentCommandRuns?.omitOlderCompletedRuns === "dispatch"
          ? yield* dispatchRunIds(threadId, recentRuns)
          : delivery !== undefined
            ? [
                delivery.parentRunId,
                ...(yield* sql<{ run_id: RunId }>`${deliveryRun} AND run_id IS NOT NULL`).map(
                  (row) => row.run_id,
                ),
              ]
            : window === undefined && filter?.stopRunIds !== undefined
              ? yield* recentCommandRunIds(threadId, { keepRunIds: filter.stopRunIds }, true)
              : filter?.runIds;
      const addsRuns =
        filter?.includeUnfinishedRuns === true || filter?.runDelegatedTaskIds !== undefined;
      const readsWholeHistory =
        (fields === undefined || fields.includes("runs")) &&
        PROMPT_NARROWING_BLOCKING_FILTERS.every((key) => filter?.[key] === undefined);
      const promptRuns = readsWholeHistory ? recentRuns : null;
      const completedRunFloor =
        promptRuns !== null && filter?.recentCommandRuns?.omitOlderCompletedRuns === true
          ? yield* completedCommandRunFloor(threadId)
          : undefined;
      const latestExecutedRunId = sql`SELECT run_id FROM (
          SELECT run_id FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND status <> 'queued'
            AND NOT (
              status = 'cancelled'
              AND json_extract(payload_json, '$.startedAt') IS NULL
            )
          -- latestExecutedRun: the run that ended last (runRanAfter).
          ORDER BY completed_at IS NULL DESC, completed_at DESC, ordinal DESC,
            run_id DESC
          LIMIT 1
        )`;
      const forkSource = filter?.forkSource;
      const sourceRunId = threadRow.fork_source_run_id ?? null;
      const sourceRun = (column: string) =>
        sql`(SELECT ${sql.literal(column)} FROM orchestration_v2_projection_runs
          WHERE run_id = ${sourceRunId})`;
      const sourceAttemptId = sourceRun("json_extract(payload_json, '$.activeAttemptId')");
      // A steered run's attempt can point at a provider turn that another attempt started.
      const sourceTurn = (column: string) =>
        sql`(SELECT ${sql.literal(column)} FROM orchestration_v2_projection_provider_turns
          WHERE provider_turn_id = COALESCE(
            (SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns
              WHERE run_attempt_id = ${sourceAttemptId} ORDER BY ordinal DESC LIMIT 1),
            (SELECT provider_turn_id FROM orchestration_v2_projection_run_attempts
              WHERE attempt_id = ${sourceAttemptId})))`;
      const turnNotRolledBack = sql`NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts AS attempt
          CROSS JOIN orchestration_v2_projection_runs AS run ON run.run_id = attempt.run_id
          WHERE attempt.attempt_id = turn.run_attempt_id AND run.status = 'rolled_back')`;
      const inRecentRuns = (column: string) =>
        recentRunIds === null
          ? sql``
          : sql`AND ${sql.literal(column)} IN (SELECT value FROM json_each(${recentRunIds}))`;
      // Without the hint SQLite reads every row of the thread to find the recent runs' rows.
      const recentRunIndex = (index: string) =>
        recentRunIds === null
          ? sql``
          : sql`INDEXED BY ${sql.literal(`orchestration_v2_projection_${index}`)}`;

      type WindowPayloadRow = PayloadRow & {
        readonly work_last_id?: string | null;
        readonly work_last_ordinal?: number | null;
        readonly work_item_count?: number | null;
      };
      const windowPlan =
        window === undefined ||
        (fields !== undefined && !fields.includes("turnItems")) ||
        promptRuns !== null
          ? undefined
          : yield* retainedWindowRows(threadId, window);
      const boundedTurnItemRows: ReadonlyArray<WindowPayloadRow> =
        (fields !== undefined && !fields.includes("turnItems")) ||
        // A command read loads its items once its runs are known.
        promptRuns !== null ||
        (window === undefined &&
          matchesNothing(
            filter?.turnItemRequestIds,
            filter?.turnItemTypes,
            filter?.turnItemStatuses,
            filter?.turnItemRunIds,
            filter?.turnItemNodeIds,
          ))
          ? []
          : window === undefined
            ? filter?.firstUserMessageItemForMessageId !== undefined
              ? yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_turn_items
                  INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
                WHERE thread_id = ${threadId}
                  AND type IN ('user_message', 'assistant_message')
                  AND json_valid(payload_json)
                  AND json_extract(payload_json, '$.messageId') = ${filter.firstUserMessageItemForMessageId}
                  AND type = 'user_message'
                  ${turnItemPredicates(threadId, filter)}
                ORDER BY ordinal ASC, turn_item_id ASC
                LIMIT 1
              `
              : yield* sql<PayloadRow>`
                SELECT payload_json
                FROM orchestration_v2_projection_turn_items
                ${
                  filter?.turnItemTypes === undefined &&
                  filter?.turnItemStatuses === undefined &&
                  filter?.turnItemRunId === undefined &&
                  filter?.turnItemRunIds === undefined
                    ? sql`WHERE ${turnItemMatch(threadId, filter)}`
                    : // Matches on the type/status or run index and fetches only those payloads. Sorted, SQLite would walk the thread by ordinal instead.
                      sql`WHERE rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_turn_items
                    WHERE ${turnItemMatch(threadId, filter)}
                  )`
                }
                ORDER BY ordinal ASC, turn_item_id ASC
              `
            : yield* sql<PayloadRow>`
                ${windowPlan!.query}
                -- CROSS JOIN keeps the sorted IDs as the outer loop, so SQLite
                -- skips sorting again once the payloads are attached. Carry the
                -- rowid through selection to avoid a second string-key index lookup.
                SELECT item.payload_json, tail.turn_item_id AS work_last_id,
                  deferred.last_ordinal AS work_last_ordinal, deferred.item_count AS work_item_count
                FROM retained
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.rowid = retained.item_rowid
                LEFT JOIN deferred_work deferred ON deferred.run_id = item.run_id
                  AND deferred.first_ordinal = item.ordinal
                LEFT JOIN orchestration_v2_projection_turn_items tail
                  ON tail.turn_item_id = (
                    SELECT turn_item_id FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = item.thread_id AND ordinal = deferred.last_ordinal
                    ORDER BY turn_item_id DESC LIMIT 1
                  )
                ORDER BY retained.ordinal ASC, retained.turn_item_id ASC
              `;
      // Decode items once for cohort ids and projection; repeated parsing duplicates retained tool output.
      const decodedTurnItems = yield* decodeRows(
        decodeTurnItemPayload,
        threadId,
      )(boundedTurnItemRows);
      const storedTurnItems: ReadonlyArray<OrchestrationV2TurnItem> = decodedTurnItems.map(
        (item, index) => {
          const turnDeferredWork = windowPlan?.turnDeferredWorkByAnchorId?.get(String(item.id));
          if (turnDeferredWork !== undefined) {
            return { ...item, deferredWork: turnDeferredWork };
          }
          const row = boundedTurnItemRows[index]!;
          return row.work_last_id == null ||
            row.work_item_count == null ||
            row.work_last_ordinal == null
            ? item
            : {
                ...item,
                deferredWork: {
                  cursor: encodeThreadHistoryCursor({
                    snapshotSequence: 0,
                    sourceThreadId: threadId,
                    sourceItemId: TurnItemId.make(row.work_last_id),
                    position: row.work_last_ordinal,
                    inclusive: true,
                  }),
                  itemCount: row.work_item_count,
                  lastOrdinal: row.work_last_ordinal,
                },
              };
        },
      );
      const cohortJson = (field: string) => {
        if (window === undefined) return "[]";
        const ids = new Set<string>();
        for (const item of storedTurnItems) {
          const value = nullableStringField(item, field);
          if (value !== null) ids.add(value);
        }
        return JSON.stringify([...ids]);
      };
      const cohortRunIds = cohortJson("runId");
      const cohortNodeIds =
        window === undefined ||
        (fields !== undefined &&
          fields.every(
            (field) => field === "runs" || field === "attempts" || field === "turnItems",
          ))
          ? cohortJson("nodeId")
          : encodeIdList(
              (yield* sql<{ readonly node_id: string }>`
            WITH RECURSIVE retained(node_id) AS (
              SELECT value FROM json_each(${cohortJson("nodeId")})
              UNION
              SELECT node_id FROM orchestration_v2_projection_nodes AS live
                ${liveNodesIndex}
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
                AND NOT ${todoListOfSettledRun(sql`live`)}
              UNION
              -- A subagent's own turns have no run, and its status is read from the last one's root.
              -- No item is sure to lead there once StepRetention dropped the steps' nodes.
              SELECT node_id FROM (
                SELECT node_id FROM orchestration_v2_projection_nodes
                  INDEXED BY orchestration_v2_projection_nodes_thread_run_idx
                WHERE thread_id = ${threadId} AND run_id IS NULL AND kind = 'root_turn'
                ORDER BY COALESCE(started_at, '') DESC, node_id DESC LIMIT 1
              )
              UNION
              -- One OR over these checks the status of every attempt the thread ever made.
              SELECT root_node_id FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
SELECT root_node_id FROM orchestration_v2_projection_run_attempts
INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
WHERE thread_id = ${threadId}
AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
${
  window.requiredRunId === undefined
    ? sql``
    : sql`UNION
SELECT root_node_id FROM orchestration_v2_projection_run_attempts
INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
WHERE thread_id = ${threadId} AND run_id = ${window.requiredRunId}`
}
UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE thread_id = ${threadId}
                AND status IN ('queued','preparing','starting','running','waiting')
              UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                AND +thread_id = ${threadId}
              ${
                window.requiredRunId === undefined
                  ? sql``
                  : sql`UNION
              SELECT json_extract(payload_json, '$.rootNodeId') FROM orchestration_v2_projection_runs
              WHERE run_id = ${window.requiredRunId} AND +thread_id = ${threadId}`
              }
              UNION
              SELECT node_id FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status IN ('pending','waiting')
              UNION
              SELECT parent_node_id FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION
              SELECT node_id FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION
              SELECT parent.parent_node_id FROM orchestration_v2_projection_nodes AS parent
              INNER JOIN retained ON parent.node_id = retained.node_id
              WHERE parent.thread_id = ${threadId} AND parent.parent_node_id IS NOT NULL
            )
            -- Sort IDs before fetching bodies, so large payloads never enter
            -- SQLite's temporary sort. The node read restores this order by key.
            SELECT retained.node_id
            FROM retained
            LEFT JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.node_id AND node.thread_id = ${threadId}
            WHERE retained.node_id IS NOT NULL
            ORDER BY COALESCE(node.started_at, ''), retained.node_id ASC
          `).map((row) => row.node_id),
            );
      const cohortProviderThreadIds = cohortJson("providerThreadId");
      const cohortProviderTurnIds = cohortJson("providerTurnId");
      const cohortMessageIds = cohortJson("messageId");
      const cohortPlanIds = cohortJson("planId");
      const cohortCheckpointIds = cohortJson("checkpointId");
      const cohortHandoffIds = cohortJson("contextHandoffId");
      const activeOrShownTransfer = sql`status IN ('pending','running','waiting')
        ${
          cohortHandoffIds === "[]"
            ? sql``
            : sql`OR json_extract(payload_json, '$.contextHandoffId') IN
                (SELECT value FROM json_each(${cohortHandoffIds}))`
        }`;
      // A newer completion must keep an older active list from resurfacing after paging.
      const [latestTodoList] =
        window === undefined ||
        (fields !== undefined &&
          !fields.some(
            (field) => field === "plans" || field === "runs" || field === "providerThreads",
          ))
          ? []
          : yield* sql<{
              readonly plan_id: string;
              readonly run_id: string;
              readonly provider_thread_id: string | null;
              readonly last_plan_id: string;
            }>`
                WITH latest_owner AS MATERIALIZED (
                  SELECT plan.plan_id, owner.run_id, owner.provider_thread_id
                  FROM orchestration_v2_projection_plans AS plan
                  INNER JOIN orchestration_v2_projection_runs AS owner
                    ON owner.thread_id = plan.thread_id AND owner.run_id = plan.run_id
                  WHERE plan.thread_id = ${threadId}
                    AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                  ORDER BY owner.ordinal DESC, plan.plan_id DESC
                  LIMIT 1
                )
                SELECT COALESCE(CASE WHEN EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_plans
                  WHERE thread_id = ${threadId} AND run_id = owner.run_id
                    AND kind = 'todo_list' AND status <> 'superseded'
                    AND plan_id <> owner.plan_id
                ) THEN (
                  -- Plan UUIDs cannot order replacements within a run.
                  SELECT plan.plan_id
                  FROM orchestration_v2_projection_turn_items AS item
                  CROSS JOIN orchestration_v2_projection_plans AS plan
                    ON plan.plan_id = json_extract(item.payload_json, '$.planId')
                  WHERE item.run_id = owner.run_id AND item.thread_id = ${threadId}
                    AND item.type = 'todo_list'
                    AND plan.run_id = owner.run_id AND plan.thread_id = ${threadId}
                    AND plan.kind = 'todo_list' AND plan.status <> 'superseded'
                  ORDER BY item.ordinal DESC
                  LIMIT 1
                ) END, owner.plan_id) AS plan_id, owner.run_id, owner.provider_thread_id,
                (
                  SELECT MAX(plan_id) FROM orchestration_v2_projection_plans
                  WHERE thread_id = ${threadId} AND run_id = owner.run_id
                ) AS last_plan_id
                FROM latest_owner AS owner
              `;

      const thread = yield* decodeThreadRow(threadRow);
      const pruneWindowMessages =
        window?.pruneOffWindowMessages === true &&
        (fields === undefined || fields.includes("messages"));
      const [
        runRows,
        attemptRows,
        nodeRows,
        subagentRows,
        providerSessionRows,
        providerThreadRows,
        providerTurnRows,
        runtimeRequestRows,
        messageRows,
        planRows,
        checkpointScopeRows,
        checkpointRows,
        contextHandoffRows,
        contextTransferRows,
      ] = yield* Effect.all([
        (fields !== undefined && !fields.includes("runs")) ||
        (window === undefined &&
          ((!addsRuns && matchesNothing(selectedRunIds)) ||
            (matchesNothing(filter?.runStatuses) &&
              filter?.includeLatestRun !== true &&
              filter?.includeLatestExecutedRun !== true &&
              filter?.latestRunLimit === undefined)))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runs
            ${
              filter?.delegatedDeliveriesOnly &&
              selectedRunIds === undefined &&
              filter.runForMessageId === undefined &&
              filter.latestRunLimit === undefined &&
              filter.latestStartedRunOnly !== true &&
              forkSource === undefined &&
              filter.includeLatestExecutedRun !== true &&
              !(filter.runStatuses !== undefined && filter.includeLatestRun === true)
                ? sql`INDEXED BY orchestration_v2_projection_runs_delegated_delivery_idx`
                : sql``
            }
            WHERE ${threadColumn(
              completedRunFloor === undefined &&
                filter?.latestRunLimit === undefined &&
                filter?.latestStartedRunOnly !== true &&
                (forkSource === undefined || forkSource.withLaterWork === true) &&
                filter?.includeLatestExecutedRun !== true &&
                !(filter?.runStatuses !== undefined && filter.includeLatestRun === true)
                ? (selectedRunIds ??
                    (!addsRuns && filter?.runForMessageId === undefined ? undefined : []))
                : [],
            )} = ${threadId}
              ${
                filter?.forThreadClosure
                  ? sql`AND (
                status IN ('preparing','queued','starting','running','waiting')
                OR json_type(payload_json, '$.delegatedCompletion') = 'object'
                OR run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND origin = 'app_owned' AND run_id IS NOT NULL
                )
              )`
                  : sql``
              }
              ${
                completedRunFloor === undefined
                  ? sql``
                  : sql`AND run_id IN (${runIdsFromFloor(threadId, completedRunFloor)}
                    UNION SELECT value FROM json_each(${recentRunIds})
                  )`
              }
              ${selectedRunIds === undefined && !addsRuns ? sql`` : runIdsMatch(threadId, selectedRunIds ?? [], filter)}
              ${
                filter?.throughRunId === undefined
                  ? sql``
                  : sql`AND ordinal <= (
SELECT ordinal
FROM orchestration_v2_projection_runs
WHERE thread_id = ${threadId} AND run_id = ${filter.throughRunId}
)`
              }
${
  filter?.delegatedDeliveriesOnly
    ? sql`AND CASE WHEN json_valid(payload_json)
THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
ELSE 0 END`
    : sql``
}
${
  filter?.runForMessageId === undefined
    ? sql``
    : sql`AND run_id = (
                      SELECT run_id FROM orchestration_v2_projection_messages
                      WHERE +thread_id = ${threadId} AND message_id = ${filter.runForMessageId}
                      LIMIT 1
                    )`
}
              ${
                filter?.scheduledRunMessageId === undefined
                  ? sql``
                  : sql`AND json_valid(payload_json)
                    AND json_extract(payload_json, '$.userMessageId') GLOB 'scheduled-task-message:*'
                    AND json_extract(payload_json, '$.userMessageId') = ${filter.scheduledRunMessageId}`
              }
              ${
                forkSource?.withLaterWork === true
                  ? sql`AND ordinal >= ${sourceRun("ordinal")}`
                  : forkSource !== undefined
                    ? sql`AND run_id IN (
                      SELECT ${sourceRunId}
                      ${
                        filter?.includeLatestExecutedRun === true
                          ? sql`UNION ${latestExecutedRunId}`
                          : sql``
                      }
                    )`
                    : filter?.latestStartedRunOnly === true
                      ? sql`AND run_id = (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND +status <> 'queued'
                        -- cancelledBeforeStart
                        AND NOT (
                          +status = 'cancelled'
                          AND json_extract(payload_json, '$.startedAt') IS NULL
                          AND json_extract(payload_json, '$.restartContinuationOfRunId') IS NULL
                        )
                      ORDER BY ordinal DESC LIMIT 1
                    )`
                      : sql``
              }
              ${
                filter?.latestRunLimit !== undefined
                  ? sql`AND run_id IN (
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                        ORDER BY ordinal DESC
                        LIMIT ${filter.latestRunLimit}
                      )
                      ${
                        filter.runStatuses === undefined
                          ? sql``
                          : sql`UNION
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))`
                      }
                    )
                    ORDER BY ordinal ASC`
                  : filter?.runStatuses === undefined
                    ? sql`ORDER BY ordinal ASC`
                    : filter.includeLatestRun !== true && filter.includeLatestExecutedRun !== true
                      ? // `+ordinal` stops SQLite from walking every run in the (thread_id, ordinal)
                        // index to skip a sort; a status index reads only matching runs.
                        sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                    ORDER BY +ordinal ASC`
                      : filter.includeLatestExecutedRun === true
                        ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                      UNION
                      ${latestExecutedRunId}
                    )
                    ORDER BY ordinal ASC`
                        : sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId}
                        AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runStatuses)}))
                      UNION
                      SELECT run_id FROM (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NOT NULL)
                        ORDER BY ordinal DESC
                        LIMIT 1
                      )
                    )
                    ORDER BY ordinal ASC`
              }
              ${filter?.scheduledRunMessageId === undefined ? sql`` : sql`LIMIT 1`}
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runs
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_runs
                INDEXED BY orchestration_v2_projection_runs_thread_status_idx
              WHERE thread_id = ${threadId}
                AND status IN ('queued','preparing','starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                AND +thread_id = ${threadId}
              ${
                window.requiredRunId === undefined
                  ? sql``
                  : sql`UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id = ${window.requiredRunId} AND +thread_id = ${threadId}`
              }
              ${
                // Keep the shell's latest run even when its items are outside the newest window.
                window.anchorItemId === undefined && window.requiredRunId === undefined
                  ? sql`UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id = ${presentedShellRunId(sql`${threadId}`)} AND +thread_id = ${threadId}`
                  : sql``
              }
              ${
                latestTodoList?.run_id === undefined
                  ? sql``
                  : sql`UNION ALL
              SELECT rowid FROM orchestration_v2_projection_runs
              WHERE run_id = ${latestTodoList.run_id} AND +thread_id = ${threadId}`
              }
              ${
                // Queued or cancelled turns must not hide the latest actual session.
                latestTodoList?.plan_id === undefined
                  ? sql``
                  : sql`UNION ALL
              SELECT rowid FROM (
                SELECT rowid FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId}
                  AND provider_thread_id IS NOT NULL
                  AND json_extract(payload_json, '$.startedAt') IS NOT NULL
                ORDER BY ordinal DESC
                LIMIT 1
              )`
              }
            )
            ORDER BY ordinal ASC
          `,
        (fields !== undefined && !fields.includes("attempts")) ||
        (window === undefined && matchesNothing(filter?.attemptIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_run_attempts
${
  filter?.supersededAttemptsOnly === true &&
  filter.attemptIds === undefined &&
  forkSource === undefined &&
  recentRuns === null
    ? sql`INDEXED BY orchestration_v2_projection_run_attempts_superseded_idx`
    : sql``
}
WHERE ${threadColumn(filter?.attemptIds ?? recentRuns ?? (forkSource && []))} = ${threadId}
${filter?.supersededAttemptsOnly === true ? sql`AND status = 'superseded'` : sql``}
              ${filter?.forThreadClosure ? sql`AND status IN ('pending', 'running')` : sql``}
              ${filter?.attemptIds === undefined ? sql`` : sql`AND attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.attemptIds)}))`}
              ${
                forkSource === undefined
                  ? sql``
                  : forkSource.withLaterWork === true
                    ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId} AND ordinal >= ${sourceRun("ordinal")})`
                    : sql`AND attempt_id = ${sourceAttemptId}`
              }
              ${
                filter?.archiveWorkOnly
                  ? sql`AND run_id IN (
                      SELECT run_id FROM orchestration_v2_projection_runs
                      WHERE thread_id = ${threadId} AND status IN ('queued', 'preparing')
                    ) AND status IN ('pending', 'running')`
                  : sql``
              }
              ${filter?.stopRunIds === undefined || selectedRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(selectedRunIds)}))`}
              ${inRecentRuns("run_id")}
            ORDER BY run_id ASC, attempt_ordinal ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_run_attempts
            -- Each branch seeks; one OR reads every attempt the thread ever made.
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_run_attempts
                INDEXED BY orchestration_v2_projection_run_attempts_thread_idx
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
            ORDER BY run_id ASC, attempt_ordinal ASC
          `,
        (fields !== undefined && !fields.includes("nodes")) ||
        (window === undefined && matchesNothing(filter?.nodeIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_nodes AS node
              ${filter?.archiveWorkOnly || filter?.forThreadClosure ? liveNodesIndex : sql``}
            WHERE ${
              filter?.omitSettledLeafNodes === true
                ? // Seeks the kept nodes. One filter over the thread reads every settled leaf to
                  // drop it. The first predicate must match migration 083's index expression. A
                  // node's run is always a run of its own thread, and an active run is recent.
                  sql`node.rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_nodes AS candidate
                      ${recentRunIndex("nodes_thread_run_idx")}
                    WHERE thread_id = ${threadId}
                      ${filter.nodeRunId === undefined ? sql`` : sql`AND run_id IS ${filter.nodeRunId}`}
                      AND (kind IN ('tool_call', 'assistant_message', 'reasoning')
                        AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                        AND run_id IS NOT NULL) = 0
                      ${inRecentRuns("run_id")}
                    ${
                      filter.omitSettledSubagentRecords !== true
                        ? sql``
                        : recentRunIds !== null
                          ? // Checks only the recent runs' nodes, not every settled subagent.
                            sql`AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_subagents AS settled
                      WHERE settled.subagent_id = candidate.node_id
                        AND +settled.thread_id = ${threadId}
                        AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})
                    )`
                          : // A subagent's node shares its id. Both indexes hold every column
                            // read here, so no settled subagent or node row is fetched.
                            sql`EXCEPT
                    SELECT settled_node.rowid
                    FROM orchestration_v2_projection_subagents AS settled
                      INDEXED BY orchestration_v2_projection_subagents_thread_idx
                    CROSS JOIN orchestration_v2_projection_nodes AS settled_node
                      ON settled_node.node_id = settled.subagent_id
                    WHERE settled.thread_id = ${threadId}
                      AND settled.rowid NOT IN (${unsettledSubagentRowids(threadId)})`
                    }
                    UNION ALL
                    SELECT rowid FROM orchestration_v2_projection_nodes
                    WHERE thread_id = ${threadId}
                      ${filter.nodeRunId === undefined ? sql`` : sql`AND run_id IS ${filter.nodeRunId}`}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
                      )
                      AND kind IN ('tool_call', 'assistant_message', 'reasoning')
                      AND status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  )`
                : sql`${threadColumn(filter?.nodeIds, "node.thread_id")} = ${threadId}
                    ${inRecentRuns("node.run_id")}`
            }
              ${filter?.forThreadClosure ? sql`AND node.status IN ('pending','starting','running','waiting')` : sql``}
              ${filter?.nodeIds === undefined ? sql`` : sql`AND node.node_id IN (SELECT value FROM json_each(${encodeIdList(filter.nodeIds)}))`}
              ${filter?.archiveWorkOnly ? sql`AND node.status IN ('pending', 'starting', 'running', 'waiting')` : sql``}
              ${filter?.nodeRunId === undefined || filter.omitSettledLeafNodes === true ? sql`` : sql`AND node.run_id IS ${filter.nodeRunId}`}
            ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
              `
            : sql<PayloadRow & { readonly position: number }>`
            -- Keep retained IDs outermost so SQLite looks up each node by its
            -- primary key instead of scanning every historical node in the thread.
            SELECT node.payload_json, retained.key AS position
            FROM json_each(${cohortNodeIds}) AS retained
            CROSS JOIN orchestration_v2_projection_nodes AS node
              ON node.node_id = retained.value
            WHERE node.thread_id = ${threadId}
          `.pipe(
                Effect.map((rows) =>
                  rows.toSorted((left, right) => left.position - right.position),
                ),
              ),
        (fields !== undefined && !fields.includes("subagents")) ||
        (window === undefined &&
          matchesNothing(
            filter?.subagentIds,
            filter?.subagentRunIds,
            filter?.subagentStatuses,
            filter?.subagentChildThreadIds,
          ))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_subagents AS subagent
              ${
                // This index holds run_id, so other runs' tasks are skipped without loading them.
                // SQLite prefers thread_idx, which loads every task of the thread.
                filter?.subagentRunIds !== undefined &&
                filter.subagentIds === undefined &&
                filter.subagentChildThreadIds === undefined &&
                filter.subagentRemoteResult === undefined &&
                filter.omitSettledSubagents === undefined
                  ? sql`INDEXED BY orchestration_v2_projection_subagents_settled_idx`
                  : sql``
              }
            WHERE ${threadColumn(filter?.subagentIds ?? filter?.subagentChildThreadIds ?? (filter?.omitSettledSubagents && []))} = ${threadId}
              ${filter?.subagentStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.subagentStatuses)}))`}
              ${filter?.forThreadClosure ? sql`AND origin = 'app_owned'` : sql``}
              ${filter?.subagentIds === undefined ? sql`` : sql`AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentIds)}))`}
              ${filter?.subagentChildThreadIds === undefined ? sql`` : sql`AND child_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.subagentChildThreadIds)}))`}
              ${filter?.subagentRunIds === undefined ? sql`` : ownerRunIdsMatch("orchestration_v2_projection_subagents", threadId, filter.subagentRunIds)}
              ${
                filter?.subagentRemoteResult === undefined
                  ? sql``
                  : sql`
AND json_valid(payload_json)
AND json_extract(payload_json, '$.remoteResultRunId') = ${filter.subagentRemoteResult.runId}
AND json_extract(payload_json, '$.remoteChild.environmentId') = ${filter.subagentRemoteResult.environmentId}
AND json_extract(payload_json, '$.remoteChild.threadId') = ${filter.subagentRemoteResult.threadId}
${
  filter.subagentRemoteResult.shared
    ? sql`AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') = 1`
    : sql`AND json_extract(payload_json, '$.completionDelivery.sharedRemoteResult') IS NULL
AND completion_delivery_state IS NOT 'disposed'`
}
`
              }
${
  filter?.omitSettledSubagents === true
    ? sql`AND subagent.rowid IN (${unsettledSubagentRowids(threadId)})`
    : filter?.omitSettledSubagents !== undefined
      ? sql`AND subagent.rowid IN (
                      SELECT rowid FROM orchestration_v2_projection_subagents
                      WHERE subagent_id IN (SELECT value FROM json_each(${encodeIdList(filter.omitSettledSubagents.except)}))
                      UNION ALL
                      ${unsettledSubagentRowids(threadId)}
                    )`
      : sql``
}
              ${filter?.archiveWorkOnly ? sql`AND origin = 'app_owned'` : sql``}
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            -- Skip the parent node probes entirely on threads without tasks.
            WHERE EXISTS (
              SELECT 1 FROM orchestration_v2_projection_subagents WHERE thread_id = ${threadId}
            ) AND rowid IN (
              -- Covering indexes let us skip the prompts of unrelated tasks.
              SELECT rowid FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId}
                AND status IN ('pending','starting','running','waiting','idle')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_subagents
              WHERE thread_id = ${threadId}
                AND run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_subagents
              WHERE parent_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              -- Unary + keeps the thread check on the selected rows instead of the whole thread.
              AND +thread_id = ${threadId}
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `,
        fields !== undefined && !fields.includes("providerSessions")
          ? Effect.succeed([])
          : sql<PayloadRow>`
            SELECT sessions.payload_json
            FROM orchestration_v2_projection_provider_sessions AS sessions
            INNER JOIN orchestration_v2_projection_provider_session_bindings AS bindings
              ON bindings.provider_session_id = sessions.provider_session_id
            WHERE bindings.thread_id = ${threadId}
            ${
              window === undefined
                ? forkSource === undefined
                  ? sql``
                  : sql`AND bindings.provider_session_id = (
                    SELECT provider_session_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${sourceRun("provider_thread_id")})`
                : sql`AND (
                  sessions.status IN ('starting','running','waiting')
                  OR sessions.provider_session_id IN (
                    SELECT threads.provider_session_id
                    FROM json_each(${cohortProviderThreadIds}) AS wanted
                    CROSS JOIN orchestration_v2_projection_provider_threads AS threads
                      ON threads.provider_thread_id = wanted.value
                  )
                )`
            }
            ORDER BY sessions.updated_at ASC, sessions.provider_session_id ASC
          `,
        (fields !== undefined && !fields.includes("providerThreads")) ||
        (window === undefined && matchesNothing(filter?.providerThreadIds))
          ? Effect.succeed([])
          : window === undefined
            ? filter?.providerThreadsWithPendingBackgroundTasksOnly === true
              ? // Matches migration 98's partial index on direct rows while preserving
                // owner-node and subagent-linked provider threads; CROSS JOIN forces
                // rowid lookups instead of letting SQLite scan the outer table.
                sql<PayloadRow>`
            SELECT pt.payload_json
            FROM (
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
              WHERE thread_id = ${threadId}
                AND ${providerThreadHasPendingBackgroundTasks}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
              WHERE owner_node_id IN (${nodesOwningProviderThreads(threadId)})
                AND ${providerThreadHasPendingBackgroundTasks}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id IN (
                SELECT provider_thread_id
                FROM orchestration_v2_projection_subagents
                WHERE ${
                  filter.omitSettledSubagentRecords === true
                    ? sql`rowid IN (${unsettledSubagentRowids(threadId)})`
                    : sql`thread_id = ${threadId}`
                }
                  AND provider_thread_id IS NOT NULL
              )
                AND ${providerThreadHasPendingBackgroundTasks}
              ${
                filter.omitSettledSubagentRecords === true
                  ? sql`UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads AS shared
                INDEXED BY orchestration_v2_projection_provider_threads_session_idx
              WHERE provider_session_id IN (
                  SELECT provider_session_id
                  FROM orchestration_v2_projection_provider_session_bindings
                  WHERE thread_id = ${threadId}
                )
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS owner
                  WHERE owner.provider_thread_id = shared.provider_thread_id
                    AND owner.thread_id = ${threadId}
                )
                AND CASE WHEN json_valid(shared.payload_json)
                  THEN json_array_length(shared.payload_json, '$.pendingBackgroundTasks') > 0
                  ELSE 0 END`
                  : sql``
              }
            ) AS matched
            CROSS JOIN orchestration_v2_projection_provider_threads AS pt
              ON pt.rowid = matched.rowid
            ${filter.providerThreadIds === undefined ? sql`` : sql`WHERE pt.provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
            ORDER BY COALESCE(pt.first_run_ordinal, 0), pt.provider_thread_id ASC
          `
              : sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_threads
            WHERE ${
              filter?.omitSettledSubagentRecords === true
                ? // A dispatcher's settled tasks' provider threads belong to the child threads;
                  // only a session this thread also uses is probed when it detaches. Most rows
                  // lack an owner or session, so ANALYZE rates those indexes as matching every
                  // row and SQLite scans for an OR of them; each union branch seeks instead.
                  sql`rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE thread_id = ${threadId}
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
                INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
              WHERE owner_node_id IN (${nodesOwningProviderThreads(threadId)})
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads
              WHERE provider_thread_id IN (
                SELECT provider_thread_id
                FROM orchestration_v2_projection_subagents
                WHERE rowid IN (${unsettledSubagentRowids(threadId)})
                  AND provider_thread_id IS NOT NULL
              )
              UNION
              SELECT rowid FROM orchestration_v2_projection_provider_threads AS shared
                INDEXED BY orchestration_v2_projection_provider_threads_session_idx
              WHERE provider_session_id IN (
                  SELECT provider_session_id
                  FROM orchestration_v2_projection_provider_session_bindings
                  WHERE thread_id = ${threadId}
                )
                AND EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS owner
                  WHERE owner.provider_thread_id = shared.provider_thread_id
                    AND owner.thread_id = ${threadId}
                )
            )`
                : sql`(thread_id = ${threadId}
               OR owner_node_id IN (${nodesOwningProviderThreads(threadId)})
               OR provider_thread_id IN (
                 SELECT provider_thread_id
                 FROM orchestration_v2_projection_subagents
                 WHERE thread_id = ${threadId}
                   AND provider_thread_id IS NOT NULL
               ))`
            }
              ${filter?.providerThreadIds === undefined ? sql`` : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerThreadIds)}))`}
              ${forkSource === undefined ? sql`` : sql`AND provider_thread_id = ${sourceRun("provider_thread_id")}`}
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_threads
            WHERE (thread_id = ${threadId} AND status = 'active')
              OR provider_thread_id IN (SELECT value FROM json_each(${cohortProviderThreadIds}))
              -- A mostly NULL owner index can make SQLite scan all provider threads for this OR.
              OR rowid IN (
                SELECT rowid FROM orchestration_v2_projection_provider_threads
                WHERE owner_node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
              )
              OR (thread_id = ${threadId}
                AND provider_thread_id = ${latestTodoList?.provider_thread_id ?? null})
            ORDER BY COALESCE(first_run_ordinal, 0), provider_thread_id ASC
          `,
        (fields !== undefined && !fields.includes("providerTurns")) ||
        (window === undefined &&
          matchesNothing(
            filter?.providerTurnIds,
            filter?.providerTurnAttemptIds,
            filter?.providerTurnThreadIds,
          ))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_provider_turns
            ${
              filter?.latestProviderTurnOnly === true && filter.providerTurnThreadIds?.length === 1
                ? sql`INDEXED BY orchestration_v2_projection_provider_turns_thread_ordinal_idx`
                : filter?.runningProviderTurnsOnly === true
                  ? sql`INDEXED BY orchestration_v2_projection_provider_turns_live_idx`
                  : sql``
            }
            WHERE ${threadColumn(
              filter?.providerTurnIds ??
                filter?.providerTurnAttemptIds ??
                (recentRunIds === null &&
                delivery === undefined &&
                forkSource === undefined &&
                filter?.providerTurnAttemptId === undefined
                  ? undefined
                  : []),
            )} = ${threadId}
              ${filter?.providerTurnIds === undefined ? sql`` : sql`AND provider_turn_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnIds)}))`}
              ${
                recentRunIds === null
                  ? sql``
                  : sql`AND run_attempt_id IN (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE +thread_id = ${threadId} ${inRecentRuns("run_id")})`
              }
              ${
                delivery === undefined
                  ? sql``
                  : sql`AND run_attempt_id = (
                SELECT json_extract(payload_json, '$.activeAttemptId') FROM orchestration_v2_projection_runs
                WHERE run_id = (${deliveryRun}) AND +thread_id = ${threadId}
              )`
              }
              ${filter?.providerTurnAttemptIds === undefined ? sql`` : sql`AND run_attempt_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnAttemptIds)}))`}
              ${
                forkSource === undefined
                  ? sql``
                  : forkSource.withLaterWork === true
                    ? sql`AND provider_turn_id IN (
                      SELECT provider_turn_id FROM orchestration_v2_projection_provider_turns AS turn
                      WHERE provider_thread_id = ${sourceTurn("provider_thread_id")}
                        AND ordinal >= COALESCE((
                          SELECT ordinal FROM orchestration_v2_projection_provider_turns AS turn
                          WHERE provider_thread_id = ${sourceTurn("provider_thread_id")}
                            AND ordinal < ${sourceTurn("ordinal")}
                            AND ${turnNotRolledBack}
                          ORDER BY ordinal DESC LIMIT 1
                        ), ${sourceTurn("ordinal")})
                        AND (ordinal = ${sourceTurn("ordinal")} OR ${turnNotRolledBack}))`
                    : sql`AND provider_turn_id = ${sourceTurn("provider_turn_id")}`
              }
              ${
                filter?.providerTurnThreadIds === undefined
                  ? sql``
                  : filter.providerTurnThreadIds.length === 1
                    ? // Equality, not IN, lets the latest-usage index return its first entry.
                      sql`AND provider_thread_id = ${filter.providerTurnThreadIds[0]}`
                    : sql`AND provider_thread_id IN (SELECT value FROM json_each(${encodeIdList(filter.providerTurnThreadIds)}))`
              }
              ${filter?.providerTurnAttemptId === undefined ? sql`` : sql`AND run_attempt_id IS ${filter.providerTurnAttemptId}`}
              ${
                filter?.runningProviderTurnsOnly === true
                  ? // SQLite uses the partial live index only when the query repeats its status list.
                    sql`AND status IN ('starting','running','waiting') AND status = 'running'`
                  : sql``
              }
${
  filter?.latestProviderTurnUsageOnly === true
    ? sql`AND json_extract(payload_json, '$.tokenUsage') IS NOT NULL
            ORDER BY ${sql.literal(PROVIDER_TURN_USAGE_UPDATED_AT)} DESC,
              provider_thread_id ASC, ordinal ASC
            LIMIT 1`
    : filter?.latestProviderTurnOnly === true
      ? sql`ORDER BY ordinal DESC LIMIT 1`
      : sql`ORDER BY provider_thread_id ASC, ordinal ASC`
}
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_provider_turns
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_live_idx
              WHERE thread_id = ${threadId} AND status IN ('starting','running','waiting')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
              WHERE provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_provider_turns
                INDEXED BY orchestration_v2_projection_provider_turns_node_idx
              WHERE node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              AND +thread_id = ${threadId}
            ORDER BY provider_thread_id ASC, ordinal ASC
          `,
        (fields !== undefined && !fields.includes("runtimeRequests")) ||
        (window === undefined && matchesNothing(filter?.runtimeRequestStatuses))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              ${filter?.runtimeRequestStatuses === undefined ? sql`` : sql`AND status IN (SELECT value FROM json_each(${encodeIdList(filter.runtimeRequestStatuses)}))`}
            ORDER BY created_at ASC, runtime_request_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_runtime_requests
            WHERE thread_id = ${threadId}
              AND (status IN ('pending','waiting')
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                OR provider_turn_id IN (SELECT value FROM json_each(${cohortProviderTurnIds})))
            ORDER BY created_at ASC, runtime_request_id ASC
          `,
        (fields !== undefined && !fields.includes("messages")) ||
        pruneWindowMessages ||
        (window === undefined &&
          matchesNothing(filter?.messageIds, filter?.messageRoles, filter?.messageRunIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_messages
                ${filter?.messageRunIds === undefined ? recentRunIndex("messages_run_idx") : sql`INDEXED BY orchestration_v2_projection_messages_run_idx`}
                WHERE ${recentRunIds === null ? threadColumn(filter?.messageIds) : sql.literal("thread_id")} = ${threadId}
                  ${inRecentRuns("run_id")}
                  ${filter?.messageIds === undefined ? sql`` : sql`AND message_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageIds)}))`}
                  ${filter?.messageRoles === undefined ? sql`` : sql`AND role IN (SELECT value FROM json_each(${encodeIdList(filter.messageRoles)}))`}
                  ${filter?.monitorNotificationsOnly === true ? sql`AND json_extract(payload_json, '$.notification.source.kind') = 'monitor'` : sql``}
                  ${filter?.delegatedTaskMessagesOnly === true ? sql`AND ${sql.literal(DELEGATED_TASK_MESSAGE_CONDITION)}` : sql``}
                  ${filter?.messageRunIds === undefined ? sql`` : sql`AND run_id IN (SELECT value FROM json_each(${encodeIdList(filter.messageRunIds)}))`}
                ${
                  filter?.recentMessageLimit === undefined
                    ? sql`ORDER BY created_at ASC, message_id ASC`
                    : sql`ORDER BY created_at DESC, message_id DESC LIMIT ${filter.recentMessageLimit}`
                }
              `.pipe(
                Effect.map((rows) =>
                  filter?.recentMessageLimit === undefined ? rows : rows.toReversed(),
                ),
              )
            : sql<PayloadRow>`
                -- Look the window's messages up by key and the live runs' by run. One filter
                -- over the thread reads every message the thread ever had.
                SELECT payload_json FROM (
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${cohortMessageIds}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                  UNION
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM orchestration_v2_projection_runs AS run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.run_id = run.run_id
                  WHERE run.thread_id = ${threadId}
                    AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                    AND message.thread_id = ${threadId}
                )
                ORDER BY created_at ASC, message_id ASC
              `,
        fields !== undefined && !fields.includes("plans")
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans
                WHERE thread_id = ${threadId} ORDER BY plan_id ASC
              `
            : sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_plans AS plan
                WHERE plan.thread_id = ${threadId}
                  AND (
                    (plan.status = 'active' AND NOT ${todoListOfSettledRun(sql`plan`)})
                    OR plan.plan_id = ${latestTodoList?.plan_id ?? null}
                    OR plan.plan_id IN (
                      SELECT value FROM json_each(${cohortPlanIds})
                    )
                  )
                -- Keep the selected artifact last within its run for equal-run consumers.
                ORDER BY CASE WHEN plan_id = ${latestTodoList?.plan_id ?? null}
                  THEN ${latestTodoList?.last_plan_id ?? null} ELSE plan_id END ASC,
                  plan_id = ${latestTodoList?.plan_id ?? null} ASC
              `,
        fields !== undefined && !fields.includes("checkpointScopes")
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoint_scopes
            WHERE thread_id = ${threadId}
              AND (run_id IN (SELECT value FROM json_each(${cohortRunIds}))
                OR node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
                -- A repository scope names the run that first used it; every later run's
                -- checkpoints still need its label.
                OR kind = 'manual')
            ORDER BY ordinal_within_parent ASC, scope_id ASC
          `,
        (fields !== undefined && !fields.includes("checkpoints")) ||
        (window === undefined && matchesNothing(filter?.checkpointIds))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_checkpoints
            WHERE ${threadColumn(filter?.checkpointIds)} = ${threadId}
              ${filter?.checkpointIds === undefined ? sql`` : sql`AND checkpoint_id IN (SELECT value FROM json_each(${encodeIdList(filter.checkpointIds)}))`}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_checkpoints
            -- A long thread keeps a checkpoint per turn; each branch seeks the few a window shows.
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_live_idx
              WHERE thread_id = ${threadId} AND status IN ('pending','capturing')
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_baseline_idx
              WHERE thread_id = ${threadId}
                AND run_id IS NULL AND ordinal_within_scope = 0 AND status = 'ready'
              UNION ALL
              -- The diff of the last finished turn stays in reach while a long run is at work.
              SELECT rowid FROM (
                SELECT rowid FROM orchestration_v2_projection_checkpoints
                  INDEXED BY orchestration_v2_projection_checkpoints_latest_ready_idx
                WHERE thread_id = ${threadId} AND status = 'ready'
                  AND app_run_ordinal IS NOT NULL
                ORDER BY app_run_ordinal DESC LIMIT 1
              )
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
              WHERE checkpoint_id IN (SELECT value FROM json_each(${cohortCheckpointIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_run_idx
              WHERE run_id IN (SELECT value FROM json_each(${cohortRunIds}))
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_checkpoints
                INDEXED BY orchestration_v2_projection_checkpoints_node_idx
              WHERE node_id IN (SELECT value FROM json_each(${cohortNodeIds}))
            )
              AND +thread_id = ${threadId}
            ORDER BY scope_id ASC, ordinal_within_scope ASC
          `,
        fields !== undefined && !fields.includes("contextHandoffs")
          ? Effect.succeed([])
          : filter?.fullHandoffOmittingItemId !== undefined
            ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} AND strategy = 'full_thread_summary'
                  AND ${filter.fullHandoffOmittingItemId} IN (
                    SELECT value FROM json_each(payload_json, '$.history.omittedItemIds')
                    UNION ALL
                    SELECT value FROM json_each(payload_json, '$.delivery.omittedItemIds')
                  )
                ORDER BY rowid DESC LIMIT 1
              `
            : window === undefined
              ? sql<PayloadRow>`
                SELECT payload_json FROM orchestration_v2_projection_context_handoffs
                WHERE thread_id = ${threadId} ORDER BY rowid ASC
              `
              : sql<PayloadRow>`
              -- The bodies are megabytes on a long thread, and projectContextHandoffForWire drops
              -- them. The index stores this exact expression, so the rows are never read.
              SELECT CASE WHEN json_valid(payload_json) THEN json_replace(
                  json_remove(payload_json, '$.history', '$.delivery.omittedItemIds', '$.delivery.runId'),
                  '$.summaryText', '', '$.delivery.itemIds', json('[]')
                ) END AS payload_json
                FROM orchestration_v2_projection_context_handoffs AS handoff
INDEXED BY orchestration_v2_projection_context_handoffs_window_idx
                WHERE handoff.thread_id = ${threadId}
                  AND (
                    handoff.status IN ('pending', 'ready')
                    OR handoff.context_handoff_id IN (
                      SELECT value FROM json_each(${cohortHandoffIds})
                    )
                  )
                ORDER BY rowid ASC
              `,
        (fields !== undefined && !fields.includes("contextTransfers")) ||
        (window === undefined && matchesNothing(filter?.contextTransferStatuses))
          ? Effect.succeed([])
          : window === undefined
            ? sql<PayloadRow>`
            SELECT payload_json
            FROM orchestration_v2_projection_context_transfers
            WHERE ${
              filter?.contextTransferStatuses === undefined
                ? sql`(source_thread_id = ${threadId} OR target_thread_id = ${threadId})`
                : // Each side seeks its (thread, status) index. One OR over both sides checks the
                  // status on every row the thread ever sent or received.
                  sql`rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE source_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                    UNION
                    SELECT rowid FROM orchestration_v2_projection_context_transfers
                    WHERE target_thread_id = ${threadId}
                      AND status IN (SELECT value FROM json_each(${encodeIdList(filter.contextTransferStatuses)}))
                  )`
            }
            ORDER BY rowid ASC
          `
            : sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_context_transfers
            WHERE rowid IN (
              SELECT rowid FROM orchestration_v2_projection_context_transfers
              WHERE source_thread_id = ${threadId} AND (${activeOrShownTransfer})
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_context_transfers
              WHERE target_thread_id = ${threadId} AND (${activeOrShownTransfer})
              UNION ALL
              SELECT rowid FROM orchestration_v2_projection_context_transfers
              WHERE target_run_id IN (SELECT value FROM json_each(${cohortRunIds}))
            )
              -- Check the endpoints after the run lookup so it uses the target run index.
              AND ${threadId} IN (source_thread_id, target_thread_id)
            ORDER BY rowid ASC
          `,
      ]);

      const [
        runs,
        attempts,
        storedNodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        unprunedMessages,
        plans,
        checkpointScopes,
        checkpoints,
        contextHandoffs,
        contextTransfers,
      ] = yield* Effect.all([
        decodeRows(decodeRunPayload, threadId)(runRows),
        decodeRows(decodeRunAttemptPayload, threadId)(attemptRows),
        decodeRows(decodeNodePayload, threadId)(nodeRows),
        decodeRows(decodeSubagentPayload, threadId)(subagentRows),
        decodeRows(decodeProviderSessionPayload, threadId)(providerSessionRows),
        decodeRows(decodeProviderThreadPayload, threadId)(providerThreadRows),
        decodeRows(decodeProviderTurnPayload, threadId)(providerTurnRows),
        decodeRows(decodeRuntimeRequestPayload, threadId)(runtimeRequestRows),
        decodeRows(decodeMessagePayload, threadId)(messageRows),
        decodeRows(decodePlanJson, threadId)(planRows),
        decodeRows(decodeCheckpointScopePayload, threadId)(checkpointScopeRows),
        decodeRows(decodeCheckpointPayload, threadId)(checkpointRows),
        decodeRows(decodeContextHandoffPayload, threadId)(contextHandoffRows),
        decodeRows(decodeContextTransferPayload, threadId)(contextTransferRows),
      ]);
      // Reads of chosen records are server control reads, which need no finished step.
      const nodes =
        fields === undefined ? withStepNodes(storedNodes, storedTurnItems, attempts) : storedNodes;
      let messages = unprunedMessages;
      if (pruneWindowMessages) {
        // Collect referenced IDs from already-decoded window records so SQLite uses key/partial
        // index seeks instead of scanning and json_extract-parsing every assistant message.
        const wantedMessageIds = new Set<string>();
        for (const item of storedTurnItems) {
          if ("messageId" in item) wantedMessageIds.add(item.messageId);
        }
        const loadedRunIds = new Set<string>();
        const activeOrQueuedRunIds: string[] = [];
        const latestAssistantRunIds = new Set<string>();
        let latestRun: (typeof runs)[number] | undefined;
        for (const run of runs) {
          loadedRunIds.add(run.id);
          wantedMessageIds.add(run.userMessageId);
          if (run.delegatedCompletion?.delivery?.messageId !== undefined) {
            wantedMessageIds.add(run.delegatedCompletion.delivery.messageId);
          }
          if (latestRun === undefined || run.ordinal > latestRun.ordinal) {
            latestRun = run;
          }
          if (
            run.status === "queued" ||
            run.status === "preparing" ||
            run.status === "starting" ||
            run.status === "running" ||
            run.status === "waiting"
          ) {
            activeOrQueuedRunIds.push(run.id);
            latestAssistantRunIds.add(run.id);
          }
        }
        if (latestRun !== undefined) latestAssistantRunIds.add(latestRun.id);
        const extraRunIdsForUserMessage = new Set<string>();
        for (const providerThread of providerThreads) {
          for (const task of providerThread.pendingBackgroundTasks ?? []) {
            if (task.runId === undefined) continue;
            latestAssistantRunIds.add(task.runId);
            if (!loadedRunIds.has(task.runId)) extraRunIdsForUserMessage.add(task.runId);
          }
        }
        for (const checkpoint of checkpoints) {
          if (checkpoint.runId === null) continue;
          latestAssistantRunIds.add(checkpoint.runId);
          if (!loadedRunIds.has(checkpoint.runId)) {
            extraRunIdsForUserMessage.add(checkpoint.runId);
          }
        }
        for (const handoff of contextHandoffs) {
          if (handoff.summaryMessageId !== null) {
            wantedMessageIds.add(handoff.summaryMessageId);
          }
        }

        const branches: Array<Statement.Fragment> = [];
        if (wantedMessageIds.size > 0) {
          branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList([...wantedMessageIds])}) AS wanted
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = wanted.value
                  WHERE message.thread_id = ${threadId}
                `);
        }
        if (extraRunIdsForUserMessage.size > 0) {
          branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList([...extraRunIdsForUserMessage])}) AS extra_run
                  CROSS JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = extra_run.value
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
                  WHERE run.thread_id = ${threadId}
                    AND message.thread_id = ${threadId}
                `);
        }
        if (activeOrQueuedRunIds.length > 0) {
          branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList(activeOrQueuedRunIds)}) AS active_run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    INDEXED BY orchestration_v2_projection_messages_run_idx
                    ON message.run_id = active_run.value
                  WHERE message.thread_id = ${threadId}
                    AND (message.role = 'user' OR message.streaming = 1)
                `);
        }
        branches.push(sql`
                SELECT payload_json, created_at, message_id FROM (
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM orchestration_v2_projection_messages AS message
                    INDEXED BY orchestration_v2_projection_messages_latest_user_idx
                  WHERE message.thread_id = ${threadId}
                    AND message.role = 'user'
                  ORDER BY message.updated_at DESC, message.message_id DESC
                  LIMIT 1
                )
              `);
        if (isProviderNativeSubagentThread(thread)) {
          branches.push(sql`
                  SELECT payload_json, created_at, message_id FROM (
                    SELECT message.payload_json, message.created_at, message.message_id
                    FROM orchestration_v2_projection_messages AS message
                      INDEXED BY orchestration_v2_projection_messages_thread_created_idx
                    WHERE message.thread_id = ${threadId}
                      AND message.role = 'user'
                    ORDER BY message.created_at ASC, message.message_id ASC
                    LIMIT 1
                  )
                `);
        }
        // Drive all per-run latest-assistant lookups through the run index so queued runs
        // without replies never scan thread history and 500+ runs stay below SQLite's
        // 500-term compound SELECT limit.
        if (latestAssistantRunIds.size > 0) {
          branches.push(sql`
                  SELECT message.payload_json, message.created_at, message.message_id
                  FROM json_each(${encodeIdList([...latestAssistantRunIds])}) AS target_run
                  CROSS JOIN orchestration_v2_projection_messages AS message
                    ON message.message_id = (
                      SELECT candidate.message_id
                      FROM orchestration_v2_projection_messages AS candidate
                        INDEXED BY orchestration_v2_projection_messages_run_idx
                      WHERE candidate.run_id = target_run.value
                        AND candidate.thread_id = ${threadId}
                        AND candidate.role = 'assistant'
                        AND candidate.streaming = 0
                      ORDER BY candidate.created_at DESC, candidate.message_id DESC
                      LIMIT 1
                    )
                  WHERE message.thread_id = ${threadId}
                `);
        }
        const unionBody = branches.reduce((acc, branch) => sql`${acc} UNION ${branch}`);
        const prunedMessageRows = yield* sql<PayloadRow>`
                SELECT payload_json FROM (${unionBody})
                ORDER BY created_at ASC, message_id ASC
              `;
        messages = yield* decodeRows(decodeMessagePayload, threadId)(prunedMessageRows);
      }
      const turnItems =
        promptRuns === null || (fields !== undefined && !fields.includes("turnItems"))
          ? storedTurnItems
          : yield* commandTurnItems(threadId, runs, promptRuns);
      const messageOrdinals = new Map<string, number>();
      // Only user items can name a user message, so a user-only read needs no assistant items.
      const userOnly = messages.every((message) => message.role === "user");
      // The loaded items already order the messages when they hold every item the lookup reads.
      const loadsEveryItemOf = (type: OrchestrationV2TurnItem["type"]) =>
        window === undefined &&
        promptRuns === null &&
        (fields === undefined || fields.includes("turnItems")) &&
        filter?.turnItemId === undefined &&
        filter?.turnItemRequestIds === undefined &&
        filter?.turnItemStatuses === undefined &&
        filter?.turnItemRunId === undefined &&
        filter?.turnItemRunIds === undefined &&
        filter?.turnItemNodeIds === undefined &&
        filter?.firstUserMessageItemForMessageId === undefined &&
        (filter?.turnItemTypes === undefined || filter.turnItemTypes.includes(type));
      if (
        fields !== undefined &&
        fields.includes("messages") &&
        messages.length > 1 &&
        !(loadsEveryItemOf("user_message") && (userOnly || loadsEveryItemOf("assistant_message")))
      ) {
        // Broad role reads keep the original query to avoid per-ID lookup overhead.
        const loadedMessageIds =
          filter?.messageIds === undefined &&
          filter?.messageRunIds === undefined &&
          (filter?.messageRoles === undefined ||
            (filter.messageRoles.includes("user") && filter.messageRoles.includes("assistant")))
            ? undefined
            : messages.map((message) => message.id);
        // Migration 94 indexes exactly this expression, type list and json_valid term: changing
        // any, even the IN order, silently drops the index. ProjectionStore.test.ts asserts the plan.
        const rows = yield* sql<{ message_id: string; ordinal: number }>`
            SELECT json_extract(payload_json, '$.messageId') AS message_id, MIN(ordinal) AS ordinal
            FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND type IN ('user_message', 'assistant_message')
              AND json_valid(payload_json)
              ${loadedMessageIds === undefined ? sql`` : sql`AND json_extract(payload_json, '$.messageId') IN (SELECT value FROM json_each(${encodeIdList(loadedMessageIds)}))`}
            GROUP BY json_extract(payload_json, '$.messageId')
          `;
        for (const row of rows) messageOrdinals.set(row.message_id, row.ordinal);
      }
      const orderedMessages = sortMessagesByTurnItemOrder(messages, turnItems, messageOrdinals);
      const projection = {
        thread,
        runs,
        attempts,
        nodes,
        subagents,
        providerSessions,
        providerThreads,
        providerTurns,
        runtimeRequests,
        messages: orderedMessages,
        plans,
        turnItems,
        checkpointScopes,
        checkpoints,
        contextHandoffs,
        contextTransfers,
        visibleTurnItems: [],
        updatedAt: thread.updatedAt,
      } satisfies OrchestrationV2ThreadProjection;
      return projection;
    },
    (effect, threadId, _window?, _fields?, _filter?) =>
      effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const readProjection: (
    threadId: ThreadId,
    seenThreadIds: ReadonlySet<ThreadId>,
    window?: ProjectionWindow,
  ) => Effect.Effect<OrchestrationV2ThreadProjection, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readProjection",
  )(
    function* (
      threadId: ThreadId,
      seenThreadIds: ReadonlySet<ThreadId>,
      window?: ProjectionWindow,
    ) {
      const localWindow =
        window?.suppressLocal === true ||
        (window?.historyAnchor !== undefined && window.historyAnchor.threadId !== threadId)
          ? { ...window, rowLimit: 0, anchorItemId: undefined }
          : window;
      const projection = yield* readCanonicalProjection(
        threadId,
        localWindow,
        window !== undefined && seenThreadIds.size > 0
          ? ["runs", "attempts", "turnItems"]
          : undefined,
      );
      const forkedFrom = inheritedRunFork(projection.thread);
      if (forkedFrom === null || seenThreadIds.has(forkedFrom.threadId)) {
        return withLocalVisibleTurnItems(projection);
      }

      // Page unanchored local segments fully before inherited turns affect the boundary.
      if (
        window?.userTurnLimit !== undefined &&
        localWindow !== undefined &&
        localWindow.rowLimit > 0 &&
        projection.turnItems.length >= localWindow.rowLimit &&
        !projection.turnItems.some(isThreadHistoryUserTurn)
      ) {
        return withLocalVisibleTurnItems(projection);
      }

      // A spare visible row proves the initial page has older history. Its local
      // cursor carries the item ID and ordinal, so no ancestor offset is needed.
      const localRows = activeLocalTurnItems(projection);
      const localUserTurns = localRows.filter((row) => isThreadHistoryUserTurn(row.item)).length;
      if (
        window?.userTurnLimit !== undefined &&
        window.historyAnchor === undefined &&
        seenThreadIds.size === 0 &&
        localUserTurns > 0 &&
        localRows.length > THREAD_HISTORY_PAGE_POLICY.maxTurnItems
      ) {
        return { ...projection, visibleTurnItems: localRows };
      }

      const inheritedRunIds = yield* getForkSourceRunIds(threadId);
      let sourceWindow;
      if (window !== undefined) {
        const historyAnchor = window.historyAnchor;
        const anchorBelongsToSource = historyAnchor?.threadId === forkedFrom.threadId;
        const rows = yield* sql<{ readonly turn_item_id: string }>`
                  WITH fork_run AS (
                    SELECT ordinal
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${forkedFrom.threadId}
                      AND run_id = ${forkedFrom.runId}
                    LIMIT 1
                  ), fork_boundary AS (
                    SELECT (
                      SELECT item.ordinal
                      FROM orchestration_v2_projection_turn_items AS item
                      WHERE item.run_id = run.run_id
                      ORDER BY item.ordinal DESC
                      LIMIT 1
                    ) AS ordinal
                    FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${forkedFrom.threadId}
                      AND run.ordinal <= (SELECT ordinal FROM fork_run)
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS item
                        WHERE item.run_id = run.run_id
                        LIMIT 1
                      )
                    ORDER BY run.ordinal DESC
                    LIMIT 1
                  ), effective_boundary AS (
                    SELECT COALESCE(
                      (SELECT ordinal FROM fork_boundary),
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${forkedFrom.threadId}
                          AND run_id IS NULL
                          AND json_extract(payload_json, '$.historyOrigin') = 'v1_import'
                        ORDER BY ordinal DESC, turn_item_id DESC
                        LIMIT 1
                      ),
                      -1
                    ) AS ordinal
                  )
                  SELECT turn_item_id
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${forkedFrom.threadId}
                    AND ordinal <= COALESCE(
                      (SELECT ordinal FROM effective_boundary),
                      -1
                    )
                    AND (
                      ${anchorBelongsToSource ? 1 : 0} = 0
                      OR ordinal <= COALESCE(
                        (SELECT ordinal FROM orchestration_v2_projection_turn_items
                         WHERE thread_id = ${forkedFrom.threadId}
                           AND turn_item_id = ${historyAnchor?.itemId ?? null}
                         LIMIT 1),
                        (SELECT ordinal FROM effective_boundary),
                        -1
                      )
                    )
                  ORDER BY ordinal DESC, turn_item_id DESC
                  LIMIT 1
                `;
        const anchor = rows[0]?.turn_item_id;
        const anchorIsInDescendant =
          historyAnchor !== undefined &&
          historyAnchor.threadId !== threadId &&
          historyAnchor.threadId !== forkedFrom.threadId;
        sourceWindow = {
          rowLimit: window.rowLimit,
          userTurnLimit: window.userTurnLimit,
          deferWork: window.deferWork,
          requiredRunId: forkedFrom.runId,
          forkRunIdsJson: yield* encodeForkRunIds(inheritedRunIds),
          suppressLocal: anchor === undefined || anchorIsInDescendant,
          ...(anchor === undefined || anchorIsInDescendant
            ? {}
            : { anchorItemId: TurnItemId.make(anchor) }),
          ...(historyAnchor === undefined || historyAnchor.threadId === threadId
            ? {}
            : { historyAnchor }),
        };
      }

      // Filled local pages need only the inherited count for cursor positions.
      // Run-forked parents still need the recursive read to include their ancestry.
      if (
        window?.userTurnLimit !== undefined &&
        window.historyAnchor === undefined &&
        seenThreadIds.size === 0 &&
        sourceWindow !== undefined &&
        localUserTurns >= Math.max(window.userTurnLimit, THREAD_HISTORY_PAGE_POLICY.maxUserTurns)
      ) {
        const inheritedWindowPlan = yield* retainedWindowRows(forkedFrom.threadId, {
          ...sourceWindow,
          rowLimit: sourceWindow.suppressLocal ? 0 : sourceWindow.rowLimit,
        });
        const counted = yield* sql<{ readonly inherited_rows: number | null }>`
            ${inheritedWindowPlan.query}
            SELECT CASE
              WHEN json_extract(source.payload_json, '$.forkedFrom.type') = 'run' THEN NULL
              WHEN NOT EXISTS (
                SELECT 1 FROM orchestration_v2_projection_runs
                WHERE thread_id = source.thread_id AND run_id = ${forkedFrom.runId}
              ) THEN 0
              ELSE (SELECT COUNT(*) FROM retained)
            END AS inherited_rows
            FROM orchestration_v2_projection_threads AS source
            WHERE source.thread_id = ${forkedFrom.threadId}
          `;
        const inheritedRowCount = counted[0]?.inherited_rows ?? null;
        if (inheritedRowCount !== null) {
          return {
            ...projection,
            visibleTurnItems: buildVisibleTurnItems({
              projection,
              sourceProjection: null,
              inheritedRowCount,
            }),
          };
        }
      }

      // A local user turn makes the page take whole turns, up to the turn row limit. The source
      // alone may see one long turn and return only the item row limit, which the page then
      // holds entirely, reporting no older history. Read it until both together reach that limit.
      const sourceProjection = yield* readProjection(
        forkedFrom.threadId,
        new Set([...seenThreadIds, threadId]),
        sourceWindow !== undefined &&
          sourceWindow.userTurnLimit !== undefined &&
          sourceWindow.rowLimit > 0 &&
          localUserTurns > 0
          ? {
              ...sourceWindow,
              rowLimit: Math.max(
                sourceWindow.rowLimit,
                THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT - localRows.length,
              ),
            }
          : sourceWindow,
      );
      return {
        ...projection,
        visibleTurnItems: buildVisibleTurnItems({
          projection,
          sourceProjection,
          inheritedRunIds,
        }),
      };
    },
    (effect, threadId, _seenThreadIds, _window?) =>
      effect.pipe(Effect.mapError(snapshotReadError(threadId))),
  );

  const getThreadProjection: ProjectionStoreV2Shape["getThreadProjection"] = (threadId) =>
    sql
      .withTransaction(readProjection(threadId, new Set()))
      .pipe(Effect.mapError(snapshotReadError(threadId)));

  const getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"] = (threadId, fields, filter) =>
    sql.withTransaction(readCanonicalProjection(threadId, undefined, fields, filter)).pipe(
      Effect.map(
        (projection) =>
          Object.fromEntries([
            ["thread", projection.thread],
            ...fields.map((field) => [field, projection[field]]),
          ]) as ProjectionRecords<(typeof fields)[number]>,
      ),
      Effect.mapError(controlReadError(threadId)),
    );

  const getRunProviderRecords: ProjectionStoreV2Shape["getRunProviderRecords"] = Effect.fn(
    "ProjectionStore.getRunProviderRecords",
  )(
    function* (threadId, runId, nodeId) {
      const controls = yield* getThreadRecords(threadId, ["runs", "nodes"], {
        runIds: [runId],
        nodeIds: [nodeId],
      });
      const run = controls.runs[0];
      const attemptIds = run?.activeAttemptId == null ? [] : [run.activeAttemptId];
      const records = yield* getThreadRecords(
        threadId,
        ["providerThreads", "providerTurns", "attempts"],
        {
          providerThreadIds: run?.providerThreadId == null ? [] : [run.providerThreadId],
          providerTurnAttemptIds: attemptIds,
          attemptIds,
        },
      );
      const attemptTurnId = records.attempts[0]?.providerTurnId;
      if (records.providerTurns.length > 0 || attemptTurnId == null)
        return { ...controls, ...records };
      // A steered run's attempt can point at a provider turn that another attempt started.
      const { providerTurns } = yield* getThreadRecords(threadId, ["providerTurns"], {
        providerTurnIds: [attemptTurnId],
      });
      return { ...controls, ...records, providerTurns };
    },
    (effect, threadId, _runId, _nodeId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getRunCardRecords: ProjectionStoreV2Shape["getRunCardRecords"] = Effect.fn(
    "ProjectionStore.getRunCardRecords",
  )(
    function* (threadId, runId, nodeId, turnItemId) {
      // The upsert key is global. A thread or kind filter would turn a collision into an insert.
      const [row] = yield* sql<{ payload: string | null }>`
          SELECT CASE WHEN thread_id = ${threadId} THEN payload_json END AS payload
          FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${turnItemId}`;
      if (row?.payload === null) {
        return yield* Effect.fail("The requested turn item belongs to another thread.");
      }
      const card = row === undefined ? undefined : yield* decodeTurnItemPayload(row.payload);
      const records = yield* getRunProviderRecords(threadId, runId, nodeId);
      return { ...records, card };
    },
    (effect, threadId) =>
      sql.withTransaction(effect).pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getThreadSnapshot: ProjectionStoreV2Shape["getThreadSnapshot"] = (threadId) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const projection = yield* getThreadProjection(threadId);
          // Deletion keeps the rows for surviving forks; a client reads the thread as gone.
          if (projection.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
            SELECT MAX(sequence) AS snapshot_sequence
            FROM orchestration_events
            WHERE application_event_version = 2
              AND aggregate_kind = 'thread'
              AND stream_id = ${threadId}
          `;
          return {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
            projection,
          };
        }),
      )
      .pipe(Effect.mapError(snapshotReadError(threadId)));

  // A window from inside one long turn starts after its prompt. Rows before the window are
  // read from older pages; the prompt joins the window on its own, so the open shows it.
  const readDetachedPrompt = Effect.fn("ProjectionStore.readDetachedPrompt")(function* (
    threadId: ThreadId,
    projection: OrchestrationV2ThreadProjection,
    options: Parameters<ProjectionStoreV2Shape["getThreadSnapshotWindow"]>[1],
  ) {
    const visible = projection.visibleTurnItems;
    const first = visible[0];
    if (
      options.detachPrompt !== true ||
      options.anchorItemId !== undefined ||
      options.requiredRunId !== undefined ||
      first === undefined ||
      inheritedRunFork(projection.thread) !== null ||
      visible.some((row) => row.visibility !== "local" || isThreadHistoryUserTurn(row.item))
    ) {
      return undefined;
    }
    // History hides rolled-back runs and queued input that never ran (see eligibleItems).
    const visibleRow = (row: Statement.Fragment, run: Statement.Fragment) => sql`
      (${run}.status IS NULL OR ${run}.status <> 'rolled_back')
      AND NOT (
        ${row}.type = 'user_message'
        AND COALESCE(${run}.status IN ('queued', 'cancelled'), 0)
        AND json_extract(${row}.payload_json, '$.inputIntent') = 'queued_turn'
        AND (${run}.status = 'queued' OR json_extract(${run}.payload_json, '$.startedAt') IS NULL)
      )`;
    // The prompt must start the turn the window is inside. A later turn start, such as a
    // wake's notification or another user turn, means the window belongs to a different turn,
    // including one that starts at the window's first row.
    const rows = yield* sql<{
      // Null when the prompt is over the byte cap, so an oversized payload never leaves SQL.
      readonly payload_json: string | null;
      readonly has_earlier: number;
      readonly crosses_turn: number;
      readonly payload_length: number;
    }>`
      SELECT CASE
          WHEN length(CAST(item.payload_json AS BLOB)) <= ${THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES}
          THEN item.payload_json
        END AS payload_json,
        length(CAST(item.payload_json AS BLOB)) AS payload_length, EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS earlier
        LEFT JOIN orchestration_v2_projection_runs AS earlier_run
          ON earlier_run.run_id = earlier.run_id
        WHERE earlier.thread_id = ${threadId} AND earlier.ordinal < item.ordinal
          AND ${visibleRow(sql`earlier`, sql`earlier_run`)}
      ) AS has_earlier, CASE
        -- The nearest turn start decides. One an agent sent is a later turn than any user
        -- prompt below it; seeking a user's own would read every message agents sent since.
        WHEN json_extract(item.payload_json, '$.createdBy') IS NOT 'user' THEN 1
        ELSE EXISTS (
          -- A notification starts a turn only as its run's first input; a stop hook's
          -- feedback mid-run continues the same turn.
          SELECT 1 FROM orchestration_v2_projection_turn_items AS boundary
            INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
          JOIN orchestration_v2_projection_runs AS boundary_run
            ON boundary_run.run_id = boundary.run_id
          WHERE boundary.thread_id = ${threadId} AND boundary.type = 'notification'
            AND boundary.ordinal > item.ordinal AND boundary.ordinal <= ${first.item.ordinal}
            AND boundary_run.status NOT IN ('rolled_back', 'queued')
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items AS prior_input
              WHERE prior_input.run_id = boundary.run_id
                AND prior_input.type IN ('user_message', 'notification')
                AND prior_input.ordinal < boundary.ordinal
            )
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS boundary
            INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
          LEFT JOIN orchestration_v2_projection_runs AS boundary_run
            ON boundary_run.run_id = boundary.run_id
          WHERE boundary.thread_id = ${threadId} AND boundary.type = 'user_message'
            AND boundary.ordinal > item.ordinal AND boundary.ordinal <= ${first.item.ordinal}
            AND json_extract(boundary.payload_json, '$.inputIntent')
              IN ('turn_start', 'queued_turn')
            AND ${visibleRow(sql`boundary`, sql`boundary_run`)}
        )
      END AS crosses_turn
      FROM orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId} AND item.type = 'user_message'
        AND item.ordinal < ${first.item.ordinal}
        AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
        AND ${visibleRow(sql`item`, sql`run`)}
      ORDER BY item.ordinal DESC
      LIMIT 1
    `;
    const row = rows[0];
    // A prompt too large to share the window's budget stays behind the top cursor.
    if (
      row === undefined ||
      row.crosses_turn === 1 ||
      row.payload_length > THREAD_HISTORY_DETACHED_PROMPT_MAX_BYTES
    ) {
      return undefined;
    }
    if (row.payload_json === null) return undefined;
    const [item] = yield* decodeRows(
      decodeTurnItemPayload,
      threadId,
    )([{ payload_json: row.payload_json }]);
    return item === undefined ? undefined : { item, hasEarlier: row.has_earlier === 1 };
  });

  const getThreadSnapshotWindow: ProjectionStoreV2Shape["getThreadSnapshotWindow"] = (
    threadId,
    options,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const historyAnchor =
            options.anchorItemId === undefined
              ? undefined
              : {
                  itemId: options.anchorItemId,
                  threadId:
                    options.anchorThreadId ??
                    (yield* sql<{ readonly thread_id: string }>`
                        SELECT thread_id
                        FROM orchestration_v2_projection_turn_items
                        WHERE turn_item_id = ${options.anchorItemId}
                        LIMIT 1
                      `).map((row) => ThreadId.make(row.thread_id))[0] ??
                    threadId,
                };
          const projection = yield* readProjection(threadId, new Set(), {
            rowLimit: options.rowLimit,
            userTurnLimit: options.userTurnLimit,
            deferWork: options.deferWork,
            pruneOffWindowMessages: options.pruneOffWindowMessages,
            ...(historyAnchor?.threadId === threadId ? { anchorItemId: historyAnchor.itemId } : {}),
            ...(historyAnchor === undefined ? {} : { historyAnchor }),
          });
          if (projection.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const detachedPrompt = yield* readDetachedPrompt(threadId, projection, options);
          // Pending requests outlive their turn's window; clients read their prompt from the card.
          const retainedIds = new Set(projection.turnItems.map((item) => item.id));
          const pendingCards = (yield* decodeRows(
            decodeTurnItemPayload,
            threadId,
          )(
            yield* sql<PayloadRow>`
                SELECT item.payload_json
                FROM orchestration_v2_projection_runtime_requests AS request
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  ON item.node_id = request.node_id
                  AND item.type IN ('approval_request', 'user_input_request')
                  AND json_extract(item.payload_json, '$.requestId') = request.runtime_request_id
                WHERE request.thread_id = ${threadId} AND request.status = 'pending'
                  AND item.thread_id = ${threadId}
              `,
          )).filter((item) => !retainedIds.has(item.id));
          const windowProjection =
            pendingCards.length === 0
              ? projection
              : {
                  ...projection,
                  turnItems: [...projection.turnItems, ...pendingCards].toSorted(
                    (left, right) =>
                      left.ordinal - right.ordinal || left.id.localeCompare(right.id),
                  ),
                };
          const rows = yield* sql<{ readonly snapshot_sequence: number | null }>`
              SELECT MAX(sequence) AS snapshot_sequence
              FROM orchestration_events
              WHERE application_event_version = 2
                AND aggregate_kind = 'thread'
                AND stream_id = ${threadId}
            `;
          return {
            schemaVersion: ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION,
            snapshotSequence: rows[0]?.snapshot_sequence ?? 0,
            projection: windowProjection,
            ...(detachedPrompt === undefined ? {} : { detachedPrompt }),
          };
        }),
      )
      .pipe(Effect.mapError(snapshotReadError(threadId)));

  return {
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
  };
}

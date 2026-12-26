import { type ThreadPayloadRow, decodeThreadRow } from "./projectionPayloads.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import * as DateTime from "effect/DateTime";
import { cjkSearchPairs } from "./messageSearchIndex.ts";
import { isOrchestrationV2WorkActive } from "@liverary/contracts";
import {
  applyOrchestrationV2ThreadVisit,
  isQueuedProviderThreadPlaceholder,
  type NodeId,
  type ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
} from "@liverary/contracts";
import { MCP_APP_OUTPUT_KEY, RECORDED_MCP_APP_OUTPUT_KEY } from "@liverary/shared/mcpApp";
import {
  RECORDED_RUN_FIELDS,
  attributePendingBackgroundTasks,
  pendingBackgroundTasksNeedStamps,
  isThreadActivity,
  preserveProviderTurnUsage,
} from "@liverary/shared/orchestrationV2Projection";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { applyThreadPullRequestLinkUpdate } from "../sourceControl/threadPullRequests.ts";
import { readableSearchText } from "./messageSearchIndex.ts";
import {
  ProjectionStoreApplyEventError,
  type ProjectionStoreV2Error,
} from "./ProjectionStoreErrors.ts";
import {
  type PayloadRow,
  encodeThreadPayload,
  encodeThreadUpdatedAt,
  encodeRunPayload,
  encodeRestartCancelledBackgroundWork,
  encodeRunOutput,
  encodeRunAttemptPayload,
  encodeNodePayload,
  encodeSubagentPayload,
  encodeProviderSessionPayload,
  encodeProviderThreadPayload,
  encodeProviderTurnPayload,
  encodeRuntimeRequestPayload,
  encodeMessagePayload,
  encodePlanPayload,
  encodeTurnItemPayload,
  encodePayloadTimestamp,
  encodeCheckpointScopePayload,
  encodeCheckpointPayload,
  encodeContextHandoffPayload,
  encodeContextTransferPayload,
  decodeProviderThreadPayload,
  decodeProviderTurnPayload,
  parseEncodedPayload,
  stringField,
  nullableStringField,
  booleanInt,
} from "./projectionPayloads.ts";

// The provider batch owns the writer, so no other write can change these rows before it commits.
export interface ProviderBatchProjection {
  readonly nodeReads: Map<NodeId, string | undefined>;
  /** Thread `updated_at` bumps, written once per thread before the batch commits. */
  readonly threadTouches: Map<ThreadId, string>;
  projectedSequence: number | undefined;
}
export class ProviderBatchProjectionState extends Context.Reference<
  ProviderBatchProjection | undefined
>("liverary-server/orchestration-v2/ProjectionStore/ProviderBatchProjectionState", {
  defaultValue: () => undefined,
}) {}

const threadTouch = (sql: SqlClient.SqlClient, threadId: ThreadId, updatedAt: string) => sql`
  UPDATE orchestration_v2_projection_threads
  SET updated_at = ${updatedAt}
  WHERE thread_id = ${threadId}
`;

import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./projectionPayloads.ts";

// The enclosing write or commit span already traces this projection bookkeeping.
const recordProjectedSequence = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  sequence?: number,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  return sql`
    INSERT INTO orchestration_v2_projection_metadata (
      projection_name,
      schema_version,
      last_sequence,
      updated_at
    )
    SELECT 'thread-projections', ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
      ${sequence ?? sql`sequence`}, ${now}
    ${
      sequence !== undefined
        ? sql``
        : sql`
      FROM orchestration_events
      WHERE sequence = (SELECT MAX(sequence) FROM orchestration_events) AND aggregate_kind = 'thread'
    `
    }
    ON CONFLICT(projection_name)
    DO UPDATE SET
      schema_version = excluded.schema_version,
      last_sequence = excluded.last_sequence,
      updated_at = excluded.updated_at
    ${sequence !== undefined ? sql`` : sql`WHERE excluded.last_sequence > last_sequence`}
  `;
});

// Dynamic tool output the client renders inline (HTML, MCP apps, viewed images, delegated
// tasks and messages sent to the user), so its work group never defers. Mirrors the LIKE backfill
// in migration 098, where a tool name counts anywhere after the first toolName. Searching from
// that first one once avoids rescanning the payload for every nested toolName.
const INLINE_WORK_OUTPUT = new RegExp(
  `htmlRender|${MCP_APP_OUTPUT_KEY}|${RECORDED_MCP_APP_OUTPUT_KEY}|"viewedImagePath"`,
  "i",
);
const TOOL_NAME_PREFIX = /"toolName":"/i;
const INLINE_TOOL_NAME = /(?:delegate.task|send.to.user)"/is;

const isInlineWorkOutput = (payloadJson: string) => {
  if (INLINE_WORK_OUTPUT.test(payloadJson)) return true;
  const toolName = TOOL_NAME_PREFIX.exec(payloadJson);
  return (
    toolName !== null &&
    INLINE_TOOL_NAME.test(payloadJson.slice(toolName.index + toolName[0].length))
  );
};

export function makeProjectionEventWriter(
  sql: SqlClient.SqlClient,
  getThread: (
    threadId: ThreadId,
  ) => Effect.Effect<OrchestrationV2AppThread, ProjectionStoreV2Error>,
  invalidateTimeline: (threadId: ThreadId) => void,
) {
  const keepRecordedRunField = (payload: Statement.Fragment, path: string) => sql`
      CASE
        WHEN json_type(excluded.payload_json, ${path}) IS NULL
          AND json_type(orchestration_v2_projection_runs.payload_json, ${path}) IS NOT NULL
        THEN json_set(
          ${payload},
          ${path},
          orchestration_v2_projection_runs.payload_json -> ${path}
        )
        ELSE ${payload}
      END
    `;
  // Only a submission sets the output; a lifecycle write carries it as it was when read.
  const keepRecordedRunOutput = (payload: Statement.Fragment) => sql`
      CASE
        WHEN json_type(orchestration_v2_projection_runs.payload_json, '$.output') IS NOT NULL
        THEN json_set(
          ${payload},
          '$.output',
          json_extract(orchestration_v2_projection_runs.payload_json, '$.output')
        )
        ELSE ${payload}
      END
    `;
  const recordedRunPayload = keepRecordedRunOutput(
    RECORDED_RUN_FIELDS.reduce<Statement.Fragment>(
      (payload, field) => keepRecordedRunField(payload, `$.${field}`),
      sql`excluded.payload_json`,
    ),
  );

  // A read must see every preceding event, including any writes still queued for this worker.
  const readProjectionRow = Effect.fnUntraced(function* <Row extends PayloadRow>(
    writes: Array<Statement.Statement<unknown>>,
    query: Statement.Statement<Row>,
  ) {
    if (writes.length === 0) return yield* query;
    const results = yield* sql.batch([...writes.splice(0), query]);
    return results[results.length - 1] as ReadonlyArray<Row>;
  });

  // A complete progress mutation inserts the event immediately before its
  // projection. Reuse that validated payload, including the allocated ordinal.
  const insertedPayload = sql`(SELECT payload_json FROM orchestration_events WHERE sequence = last_insert_rowid())`;
  // Both statements bind the row. Cap the extra copy below the worker's large-binding
  // threshold. Reusing the inserted event costs no extra JSON binding at any size.
  const canRepeatPayload = (payload: string | Statement.Fragment) =>
    typeof payload !== "string" || payload.length <= 32 * 1024;
  const apply: (
    event: OrchestrationV2DomainEvent,
    pending?: Array<Statement.Statement<unknown>>,
    ordinal?: Statement.Fragment,
    encoded?: string,
  ) => Effect.Effect<void, ProjectionStoreV2Error> =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(
      function* (event, pending, ordinal, encoded) {
        const writes = pending ?? [];
        invalidateTimeline(event.threadId);
        const batch = yield* ProviderBatchProjectionState;
        // These rewrite the thread row from what they read, so a deferred bump must land first.
        const threadEvent = event.type.startsWith("thread.");
        const rewrittenThreadId = threadEvent
          ? event.threadId
          : event.type === "provider-thread.updated"
            ? event.payload.appThreadId
            : null;
        const deferredUpdatedAt =
          rewrittenThreadId === null ? undefined : batch?.threadTouches.get(rewrittenThreadId);
        if (batch !== undefined && rewrittenThreadId !== null && deferredUpdatedAt !== undefined) {
          batch.threadTouches.delete(rewrittenThreadId);
          writes.push(threadTouch(sql, rewrittenThreadId, deferredUpdatedAt));
        }
        switch (event.type) {
          case "thread.pull-request-link-updated": {
            if (writes.length > 0) yield* sql.batch(writes.splice(0));
            const thread = yield* getThread(event.threadId);
            yield* apply(
              {
                ...event,
                type: "thread.pull-request-synced",
                payload: applyThreadPullRequestLinkUpdate(thread, event.payload),
              },
              writes,
            );
            break;
          }
          case "thread.visit-recorded": {
            if (writes.length > 0) yield* sql.batch(writes.splice(0));
            const thread = yield* getThread(event.threadId);
            yield* apply(
              {
                ...event,
                type: "thread.visited",
                payload: applyOrchestrationV2ThreadVisit(thread, event.payload),
              },
              writes,
            );
            break;
          }
          case "thread.created":
          case "thread.archived":
          case "thread.unarchived":
          case "thread.deleted":
          case "thread.settled":
          case "thread.unsettled":
          case "thread.snoozed":
          case "thread.unsnoozed":
          case "thread.auto-settle-set":
          case "thread.pinned":
          case "thread.unpinned":
          case "thread.pin-reordered":
          case "thread.active-reordered":
          case "thread.tags-updated":
          case "thread.tool-overrides-updated":
          case "thread.visited":
          case "thread.marked-unread":
          case "thread.metadata-updated":
          case "thread.pull-request-synced":
          case "thread.issue-synced":
          case "thread.runtime-mode-updated":
          case "thread.interaction-mode-updated":
          case "thread.model-selection-updated":
          case "thread.provider-switched":
          case "thread.guest-share-updated": {
            const payloadJson = yield* encodeThreadPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            const settledAt = nullableStringField(payload, "settledAt");
            if (
              event.type === "thread.settled" &&
              event.payload.settledOverride === "settled" &&
              event.payload.worktreePath !== null &&
              settledAt !== null
            ) {
              // Queued with the settlement so a stop before its event is handled still runs the
              // settle script on restart. A re-emitted settlement keeps its settledAt and is skipped.
              writes.push(sql`
                  INSERT INTO pending_settle_scripts (thread_id, settled_at)
                  SELECT ${event.threadId}, ${settledAt}
                  WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_threads
                    WHERE thread_id = ${event.threadId}
                      AND json_extract(payload_json, '$.settledAt') = ${settledAt}
                  )
                  ON CONFLICT (thread_id) DO UPDATE SET settled_at = excluded.settled_at
                `);
            }
            if (event.type === "thread.metadata-updated") {
              // A queued settle script tears down the worktree it was settled in. Dropped with
              // the move, so neither a restart nor a held retry runs it in the new folder.
              writes.push(sql`
                DELETE FROM pending_settle_scripts
                WHERE thread_id = ${event.threadId}
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_threads
                    WHERE thread_id = ${event.threadId}
                      AND json_extract(payload_json, '$.worktreePath') IS NOT ${event.payload.worktreePath}
                  )
              `);
            }
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_threads (
                thread_id,
                project_id,
                title,
                default_provider,
                provider_instance_id,
                runtime_mode,
                interaction_mode,
                active_provider_thread_id,
                created_at,
                updated_at,
                archived_at,
                deleted_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.projectId},
                ${event.payload.title},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.runtimeMode},
                ${event.payload.interactionMode},
                ${event.payload.activeProviderThreadId},
                ${stringField(payload, "createdAt")},
                ${stringField(payload, "updatedAt")},
                ${nullableStringField(payload, "archivedAt")},
                ${nullableStringField(payload, "deletedAt")},
                ${payloadJson}
              )
              ON CONFLICT(thread_id)
              DO UPDATE SET
                project_id = excluded.project_id,
                title = excluded.title,
                default_provider = excluded.default_provider,
                provider_instance_id = excluded.provider_instance_id,
                runtime_mode = excluded.runtime_mode,
                interaction_mode = excluded.interaction_mode,
                active_provider_thread_id = excluded.active_provider_thread_id,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at,
                deleted_at = excluded.deleted_at,
                payload_json = excluded.payload_json
            `);
            // EventSink applies committed events serially; retries retain the original membership.
            if (event.type === "thread.created" && event.payload.forkedFrom?.type === "run") {
              const fork = event.payload.forkedFrom;
              writes.push(sql`
                  UPDATE orchestration_v2_projection_threads
                  SET fork_run_ids_json = (
                    SELECT json_group_array(run_id)
                    FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${fork.threadId}
                      AND ordinal <= (
                        SELECT ordinal FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${fork.threadId} AND run_id = ${fork.runId}
                      )
                      AND status <> 'rolled_back'
                  )
                  WHERE thread_id = ${event.threadId} AND fork_run_ids_json IS NULL
                `);
            }
            break;
          }
          case "run.created":
          case "run.updated": {
            const payloadJson = yield* encodeRunPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_runs (
                run_id,
                thread_id,
                ordinal,
                provider,
                provider_instance_id,
                provider_thread_id,
                status,
                requested_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.ordinal},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.status},
                ${stringField(payload, "requestedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${payloadJson}
              )
              ON CONFLICT(run_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                ordinal = excluded.ordinal,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                status = excluded.status,
                requested_at = excluded.requested_at,
                completed_at = excluded.completed_at,
                  payload_json = ${recordedRunPayload}
            `);
            break;
          }
          case "run.background-work-cancelled": {
            // Only this field changes, so a concurrent lifecycle write is never regressed.
            const workJson = yield* encodeRestartCancelledBackgroundWork(
              event.payload.restartCancelledBackgroundWork,
            );
            writes.push(sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(
                payload_json,
                '$.restartCancelledBackgroundWork',
                json(${workJson})
              )
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `);
            break;
          }
          case "run.output-submitted": {
            // Only this field changes, so a concurrent lifecycle write is never regressed.
            const outputJson = yield* encodeRunOutput(event.payload.output);
            writes.push(sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_set(payload_json, '$.output', json(${outputJson}))
              WHERE run_id = ${event.payload.runId} AND thread_id = ${event.threadId}
            `);
            break;
          }
          case "run-attempt.created":
          case "run-attempt.updated": {
            const payloadJson = yield* encodeRunAttemptPayload(event.payload);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_run_attempts (
                attempt_id,
                thread_id,
                run_id,
                attempt_ordinal,
                root_node_id,
                provider,
                provider_instance_id,
                provider_thread_id,
                provider_turn_id,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.runId},
                ${event.payload.attemptOrdinal},
                ${event.payload.rootNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.status},
                ${payloadJson}
              )
              ON CONFLICT(attempt_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                attempt_ordinal = excluded.attempt_ordinal,
                root_node_id = excluded.root_node_id,
                provider = excluded.provider,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                status = excluded.status,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "node.updated": {
            const payloadJson = encoded ?? (yield* encodeNodePayload(event.payload));
            const payload = parseEncodedPayload(payloadJson);
            const insert = sql`
              INSERT INTO orchestration_v2_projection_nodes (
                node_id,
                thread_id,
                run_id,
                parent_node_id,
                root_node_id,
                kind,
                status,
                started_at,
                completed_at,
                payload_json
              )
              SELECT
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.rootNodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${payloadJson}
            `;
            // An unchanged tool node inserts no event. Its projection and the thread touch must
            // both leave the prior row alone, so the touch goes first and carries changes() on.
            if (encoded !== undefined && event.cleanup !== true) {
              const updatedAt = yield* encodeThreadUpdatedAt(event.occurredAt);
              writes.push(sql`${threadTouch(sql, event.threadId, updatedAt)} AND changes() > 0`);
            }
            // As for messages, changes() must see the guarded upsert immediately before it.
            // Node readers use the provider IDs in payload_json. Clear older writers' copies on update.
            writes.push(
              sql`${insert}
                ${encoded === undefined ? sql`` : sql`WHERE changes() > 0`}
                ON CONFLICT(node_id) DO UPDATE SET
                  status = excluded.status,
                  provider_thread_id = NULL,
                  provider_turn_id = NULL,
                  started_at = excluded.started_at,
                  completed_at = excluded.completed_at,
                  payload_json = excluded.payload_json
                WHERE thread_id IS excluded.thread_id
                  AND run_id IS excluded.run_id
                  AND parent_node_id IS excluded.parent_node_id
                  AND root_node_id IS excluded.root_node_id
                  AND kind IS excluded.kind
                `,
              sql`${insert}
                WHERE changes() = 0 AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_nodes
                  WHERE node_id = ${event.payload.id} AND payload_json = ${payloadJson}
                )
                ON CONFLICT(node_id) DO UPDATE SET
                  thread_id = excluded.thread_id,
                  run_id = excluded.run_id,
                  parent_node_id = excluded.parent_node_id,
                  root_node_id = excluded.root_node_id,
                  kind = excluded.kind,
                  status = excluded.status,
                  provider_thread_id = NULL,
                  provider_turn_id = NULL,
                  started_at = excluded.started_at,
                  completed_at = excluded.completed_at,
                  payload_json = excluded.payload_json
                `,
            );
            batch?.nodeReads.set(event.payload.id, payloadJson);
            break;
          }
          case "subagent.updated": {
            const payloadJson = yield* encodeSubagentPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_subagents (
                subagent_id,
                thread_id,
                run_id,
                parent_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_thread_id,
                child_thread_id,
                origin,
                status,
                started_at,
                completed_at,
                updated_at,
                completion_delivery_state,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.parentNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerThreadId},
                ${event.payload.childThreadId},
                ${event.payload.origin},
                ${event.payload.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${stringField(payload, "updatedAt")},
                ${event.payload.completionDelivery?.state ?? null},
                ${payloadJson}
              )
              ON CONFLICT(subagent_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                parent_node_id = excluded.parent_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_thread_id = excluded.provider_thread_id,
                child_thread_id = excluded.child_thread_id,
                origin = excluded.origin,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                updated_at = excluded.updated_at,
                completion_delivery_state = COALESCE(
                  excluded.completion_delivery_state,
                  orchestration_v2_projection_subagents.completion_delivery_state
                ),
                payload_json = CASE
                  WHEN json_type(excluded.payload_json, '$.completionDelivery') IS NULL
                    AND json_type(orchestration_v2_projection_subagents.payload_json, '$.completionDelivery') IS NOT NULL
                  THEN json_set(
                    excluded.payload_json,
                    '$.completionDelivery',
                    json_extract(
                      orchestration_v2_projection_subagents.payload_json,
                      '$.completionDelivery'
                    )
                  )
                  ELSE excluded.payload_json
                END
            `);
            break;
          }
          case "provider-session.attached":
          case "provider-session.updated": {
            const payloadJson = yield* encodeProviderSessionPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_provider_sessions (
                provider_session_id,
                thread_id,
                provider,
                driver,
                provider_instance_id,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(provider_session_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
            if (event.type === "provider-session.attached") {
              writes.push(sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_provider_session_bindings (
                  provider_session_id,
                  thread_id
                )
                VALUES (${event.payload.id}, ${event.threadId})
              `);
            }
            break;
          }
          case "provider-session.detached": {
            writes.push(sql`
              DELETE FROM orchestration_v2_projection_provider_session_bindings
              WHERE provider_session_id = ${event.payload.providerSessionId}
                AND thread_id = ${event.threadId}
            `);
            break;
          }
          case "provider-thread.updated": {
            const existingRows = pendingBackgroundTasksNeedStamps(
              event.payload.pendingBackgroundTasks ?? [],
            )
              ? yield* readProjectionRow(
                  writes,
                  sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${event.payload.id}
                    LIMIT 1
                  `,
                )
              : [];
            const existing = existingRows[0];
            const payloadJson = yield* encodeProviderThreadPayload(
              attributePendingBackgroundTasks(
                event.payload,
                existing === undefined
                  ? undefined
                  : yield* decodeProviderThreadPayload(existing.payload_json),
                event,
              ),
            );
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_provider_threads (
                provider_thread_id,
                thread_id,
                owner_node_id,
                provider,
                driver,
                provider_instance_id,
                provider_session_id,
                status,
                first_run_ordinal,
                last_run_ordinal,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.appThreadId},
                ${event.payload.ownerNodeId},
                ${event.payload.providerInstanceId},
                ${event.payload.driver},
                ${event.payload.providerInstanceId},
                ${event.payload.providerSessionId},
                ${event.payload.status},
                ${event.payload.firstRunOrdinal},
                ${event.payload.lastRunOrdinal},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(provider_thread_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                owner_node_id = excluded.owner_node_id,
                provider = excluded.provider,
                driver = excluded.driver,
                provider_instance_id = excluded.provider_instance_id,
                provider_session_id = excluded.provider_session_id,
                status = excluded.status,
                first_run_ordinal = excluded.first_run_ordinal,
                last_run_ordinal = excluded.last_run_ordinal,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
            if (
              event.payload.appThreadId !== null &&
              !isQueuedProviderThreadPlaceholder(event.payload)
            ) {
              const threadRows = yield* readProjectionRow(
                writes,
                sql<ThreadPayloadRow>`
              SELECT payload_json, updated_at
                FROM orchestration_v2_projection_threads
                WHERE thread_id = ${event.payload.appThreadId}
                LIMIT 1
              `,
              );
              const threadRow = threadRows[0];
              if (threadRow !== undefined) {
                const thread = yield* decodeThreadRow(threadRow);
                const updatedThread = {
                  ...thread,
                  activeProviderThreadId: event.payload.id,
                  updatedAt: event.cleanup === true ? thread.updatedAt : event.payload.updatedAt,
                };
                const updatedThreadPayloadJson = yield* encodeThreadPayload(updatedThread);
                writes.push(sql`
                  UPDATE orchestration_v2_projection_threads
                  SET
                    active_provider_thread_id = ${event.payload.id},
                    updated_at = ${stringField(parseEncodedPayload(updatedThreadPayloadJson), "updatedAt")},
                    payload_json = ${updatedThreadPayloadJson}
                  WHERE thread_id = ${event.payload.appThreadId}
                `);
              }
            }
            break;
          }
          case "provider-turn.updated": {
            const existingRows =
              event.payload.tokenUsage === undefined
                ? yield* readProjectionRow(
                    writes,
                    sql<PayloadRow>`
                    SELECT payload_json
                    FROM orchestration_v2_projection_provider_turns
                    WHERE provider_turn_id = ${event.payload.id}
                    LIMIT 1
                  `,
                  )
                : [];
            const existing = existingRows[0];
            const providerTurn =
              existing === undefined
                ? event.payload
                : preserveProviderTurnUsage(
                    yield* decodeProviderTurnPayload(existing.payload_json),
                    event.payload,
                  );
            const payloadJson = encoded ?? (yield* encodeProviderTurnPayload(providerTurn));
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_provider_turns (
                provider_turn_id,
                thread_id,
                provider_thread_id,
                node_id,
                run_attempt_id,
                ordinal,
                status,
                started_at,
                completed_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${providerTurn.providerThreadId},
                ${providerTurn.nodeId},
                ${providerTurn.runAttemptId},
                ${providerTurn.ordinal},
                ${providerTurn.status},
                ${nullableStringField(payload, "startedAt")},
                ${nullableStringField(payload, "completedAt")},
                ${encoded === undefined ? payloadJson : insertedPayload}
              )
              ON CONFLICT(provider_turn_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                provider_thread_id = excluded.provider_thread_id,
                node_id = excluded.node_id,
                run_attempt_id = excluded.run_attempt_id,
                ordinal = excluded.ordinal,
                status = excluded.status,
                started_at = excluded.started_at,
                completed_at = excluded.completed_at,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "runtime-request.updated": {
            const payloadJson = yield* encodeRuntimeRequestPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_runtime_requests (
                runtime_request_id,
                thread_id,
                node_id,
                provider_turn_id,
                kind,
                status,
                created_at,
                resolved_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.threadId},
                ${event.payload.nodeId},
                ${event.payload.providerTurnId},
                ${event.payload.kind},
                ${event.payload.status},
                ${stringField(payload, "createdAt")},
                ${nullableStringField(payload, "resolvedAt")},
                ${payloadJson}
              )
              ON CONFLICT(runtime_request_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                node_id = excluded.node_id,
                provider_turn_id = excluded.provider_turn_id,
                kind = excluded.kind,
                status = excluded.status,
                created_at = excluded.created_at,
                resolved_at = excluded.resolved_at,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "message.updated": {
            const payloadJson = encoded ?? (yield* encodeMessagePayload(event.payload));
            const createdAt = yield* encodePayloadTimestamp(event.payload.createdAt);
            const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
            const payload = encoded === undefined ? payloadJson : insertedPayload;
            const searchText = event.payload.streaming
              ? null
              : readableSearchText(event.payload.text);
            const insert = sql`
              INSERT INTO orchestration_v2_projection_messages (
                message_id,
                thread_id,
                run_id,
                node_id,
                role,
                streaming,
                created_at,
                updated_at,
                payload_json,
                search_text,
                cjk_bigrams
              )
            `;
            const row = sql`
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.role},
                ${booleanInt(event.payload.streaming)},
                ${createdAt},
                ${updatedAt},
                ${payload},
                ${searchText},
                ${event.payload.streaming ? null : cjkSearchPairs(searchText ?? event.payload.text)}
            `;
            const full = sql`
              ON CONFLICT(message_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                role = excluded.role,
                streaming = excluded.streaming,
                created_at = excluded.created_at,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json,
                search_text = excluded.search_text,
                cjk_bigrams = excluded.cjk_bigrams
            `;
            if (event.payload.streaming && canRepeatPayload(payload)) {
              // Naming unchanged keys in SET can rewrite their indexes. Keep the fallback
              // adjacent so changes() is zero only when the conflict guard rejected the row.
              writes.push(
                sql`${insert} VALUES (${row})
                ON CONFLICT(message_id) DO UPDATE SET
                  updated_at = excluded.updated_at,
                  payload_json = excluded.payload_json
                WHERE thread_id IS excluded.thread_id
                  AND run_id IS excluded.run_id
                  AND node_id IS excluded.node_id
                  AND role IS excluded.role
                  AND streaming IS excluded.streaming
                  AND created_at IS excluded.created_at
                  AND search_text IS excluded.search_text
                  AND cjk_bigrams IS excluded.cjk_bigrams
                `,
                sql`${insert} SELECT ${row} WHERE changes() = 0 ${full}`,
              );
            } else {
              writes.push(sql`${insert} VALUES (${row}) ${full}`);
            }
            break;
          }
          case "plan.updated": {
            const payloadJson = encoded ?? (yield* encodePlanPayload(event.payload));
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_plans (
                plan_id,
                thread_id,
                run_id,
                node_id,
                kind,
                status,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.kind},
                ${event.payload.status},
                ${encoded === undefined ? payloadJson : insertedPayload}
              )
              ON CONFLICT(plan_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                kind = excluded.kind,
                status = excluded.status,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "turn-item.updated": {
            const payloadJson = encoded ?? (yield* encodeTurnItemPayload(event.payload));
            const updatedAt = yield* encodePayloadTimestamp(event.payload.updatedAt);
            const payload = encoded === undefined ? payloadJson : insertedPayload;
            const insert = sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id,
                thread_id,
                run_id,
                node_id,
                provider_thread_id,
                provider_turn_id,
                parent_item_id,
                ordinal,
                type,
                status,
                updated_at,
                payload_json,
                inline_work_output
              )
            `;
            const row = sql`
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.providerThreadId},
                ${event.payload.providerTurnId},
                ${event.payload.parentItemId},
                ${ordinal ?? event.payload.ordinal},
                ${event.payload.type},
                ${event.payload.status},
                ${updatedAt},
                ${payload},
                ${event.payload.type === "dynamic_tool" && isInlineWorkOutput(payloadJson) ? 1 : 0}
            `;
            const full = sql`
              ON CONFLICT(turn_item_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                provider_thread_id = excluded.provider_thread_id,
                provider_turn_id = excluded.provider_turn_id,
                parent_item_id = excluded.parent_item_id,
                ordinal = excluded.ordinal,
                type = excluded.type,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json,
                inline_work_output = excluded.inline_work_output
            `;
            if (canRepeatPayload(payload)) {
              const active = isOrchestrationV2WorkActive(event.payload.status);
              // As for messages, changes() must see the guarded upsert immediately before it.
              writes.push(
                sql`${insert} VALUES (${row})
                ON CONFLICT(turn_item_id) DO UPDATE SET
                  ${
                    active
                      ? sql``
                      : sql`status = excluded.status,
                  inline_work_output = excluded.inline_work_output,`
                  }
                  updated_at = excluded.updated_at,
                  payload_json = excluded.payload_json
                WHERE thread_id IS excluded.thread_id
                  AND run_id IS excluded.run_id
                  AND node_id IS excluded.node_id
                  AND provider_thread_id IS excluded.provider_thread_id
                  AND provider_turn_id IS excluded.provider_turn_id
                  AND parent_item_id IS excluded.parent_item_id
                  AND ordinal IS excluded.ordinal
                  AND type IS excluded.type
                  ${
                    active
                      ? sql`AND status IS excluded.status
                  AND inline_work_output IS excluded.inline_work_output`
                      : sql``
                  }
                `,
                sql`${insert} SELECT ${row} WHERE changes() = 0 ${full}`,
              );
            } else {
              writes.push(sql`${insert} VALUES (${row}) ${full}`);
            }
            break;
          }
          case "checkpoint-scope.created": {
            const payloadJson = yield* encodeCheckpointScopePayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_checkpoint_scopes (
                scope_id,
                thread_id,
                run_id,
                node_id,
                provider_thread_id,
                kind,
                ordinal_within_parent,
                advances_app_run_count,
                created_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.providerThreadId},
                ${event.payload.kind},
                ${event.payload.ordinalWithinParent},
                ${booleanInt(event.payload.advancesAppRunCount)},
                ${stringField(payload, "createdAt")},
                ${payloadJson}
              )
              ON CONFLICT(scope_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                provider_thread_id = excluded.provider_thread_id,
                kind = excluded.kind,
                ordinal_within_parent = excluded.ordinal_within_parent,
                advances_app_run_count = excluded.advances_app_run_count,
                created_at = excluded.created_at,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "checkpoint.captured": {
            const payloadJson = yield* encodeCheckpointPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_checkpoints (
                checkpoint_id,
                thread_id,
                scope_id,
                run_id,
                node_id,
                ordinal_within_scope,
                app_run_ordinal,
                status,
                captured_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.scopeId},
                ${event.payload.runId},
                ${event.payload.nodeId},
                ${event.payload.ordinalWithinScope},
                ${event.payload.appRunOrdinal},
                ${event.payload.status},
                ${stringField(payload, "capturedAt")},
                ${payloadJson}
              )
              ON CONFLICT(checkpoint_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                scope_id = excluded.scope_id,
                run_id = excluded.run_id,
                node_id = excluded.node_id,
                ordinal_within_scope = excluded.ordinal_within_scope,
                app_run_ordinal = excluded.app_run_ordinal,
                status = excluded.status,
                captured_at = excluded.captured_at,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "checkpoint.rollback-requested":
            break;
          case "context-handoff.updated": {
            const { bodyOmitted, ...record } = event.payload;
            const payloadJson = yield* encodeContextHandoffPayload(record);
            const payload = parseEncodedPayload(payloadJson);
            if (bodyOmitted === true) {
              const withSummary = sql`json_set(${payloadJson}, '$.summaryText', payload_json -> '$.summaryText')`;
              writes.push(sql`
                UPDATE orchestration_v2_projection_context_handoffs
                SET target_run_id = ${record.targetRunId},
                  to_provider_thread_id = ${record.toProviderThreadId},
                  strategy = ${record.strategy},
                  status = ${record.status},
                  updated_at = ${stringField(payload, "updatedAt")},
                  payload_json = CASE
                    WHEN json_type(payload_json, '$.history') IS NULL THEN ${withSummary}
                    ELSE json_set(${withSummary}, '$.history', payload_json -> '$.history')
                  END
                WHERE context_handoff_id = ${record.id} AND thread_id = ${record.threadId}
              `);
              break;
            }
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_context_handoffs (
                context_handoff_id,
                thread_id,
                target_run_id,
                to_provider_thread_id,
                strategy,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.threadId},
                ${event.payload.targetRunId},
                ${event.payload.toProviderThreadId},
                ${event.payload.strategy},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(context_handoff_id)
              DO UPDATE SET
                thread_id = excluded.thread_id,
                target_run_id = excluded.target_run_id,
                to_provider_thread_id = excluded.to_provider_thread_id,
                strategy = excluded.strategy,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
            break;
          }
          case "context-transfer.created":
          case "context-transfer.updated": {
            const payloadJson = yield* encodeContextTransferPayload(event.payload);
            const payload = parseEncodedPayload(payloadJson);
            writes.push(sql`
              INSERT INTO orchestration_v2_projection_context_transfers (
                context_transfer_id,
                source_thread_id,
                target_thread_id,
                target_run_id,
                type,
                status,
                updated_at,
                payload_json
              )
              VALUES (
                ${event.payload.id},
                ${event.payload.sourceThreadId},
                ${event.payload.targetThreadId},
                ${event.payload.targetRunId},
                ${event.payload.type},
                ${event.payload.status},
                ${stringField(payload, "updatedAt")},
                ${payloadJson}
              )
              ON CONFLICT(context_transfer_id)
              DO UPDATE SET
                source_thread_id = excluded.source_thread_id,
                target_thread_id = excluded.target_thread_id,
                target_run_id = excluded.target_run_id,
                type = excluded.type,
                status = excluded.status,
                updated_at = excluded.updated_at,
                payload_json = excluded.payload_json
            `);
            break;
          }
        }

        if (
          !threadEvent &&
          (encoded === undefined || event.type !== "node.updated") &&
          isThreadActivity(event)
        ) {
          const updatedAt = yield* encodeThreadUpdatedAt(event.occurredAt);
          if (batch !== undefined) batch.threadTouches.set(event.threadId, updatedAt);
          else writes.push(threadTouch(sql, event.threadId, updatedAt));
        }
        if (pending === undefined || writes.length >= 64) yield* sql.batch(writes.splice(0));
      },
      (effect, event) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProjectionStoreApplyEventError({
                eventType: event.type,
                cause,
              }),
          ),
        ),
    );
  // The enclosing write traces the projection and its sequence update in the same transaction.
  const applyStoredEvents: ProjectionStoreV2Shape["applyStoredEvents"] = Effect.fnUntraced(
    function* (events) {
      const last = events.at(-1);
      if (!last) return;
      const writes: Array<Statement.Statement<unknown>> = [];
      for (const stored of events) yield* apply(stored.event, writes);
      const batch = yield* ProviderBatchProjectionState;
      if (batch !== undefined) batch.projectedSequence = last.sequence;
      else writes.push(yield* recordProjectedSequence(sql, last.sequence));
      yield* sql.batch(writes).pipe(
        Effect.mapError(
          (cause) =>
            new ProjectionStoreApplyEventError({
              eventType: events.map(({ event }) => event.type).join(", "),
              cause,
            }),
        ),
      );
    },
  );
  return { apply, applyStoredEvents };
}

// All inserts in a progress group can be no-ops when tools repeat the same state.
export const finishProgress = (sql: SqlClient.SqlClient) => recordProjectedSequence(sql);

// The enclosing provider transaction owns the span and publishes only after these writes commit.
export const finishProviderBatch = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  batch: ProviderBatchProjection,
) {
  const writes = Array.from(batch.threadTouches, ([id, updatedAt]) =>
    threadTouch(sql, id, updatedAt),
  );
  if (batch.projectedSequence !== undefined)
    writes.push(yield* recordProjectedSequence(sql, batch.projectedSequence));
  yield* sql.batch(writes);
});

import { refusedContinuationRetryAt } from "@liverary/shared/orchestrationV2ThreadError";
import { withStepNodes } from "./projectionPayloads.ts";
import { type ThreadPayloadRow, decodeThreadRow } from "./projectionPayloads.ts";
import {
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@liverary/contracts";
import { threadErrorSummary } from "@liverary/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import {
  controlReadError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreSetupError,
  type ProjectionStoreV2Error,
} from "./ProjectionStoreErrors.ts";
import {
  type PayloadRow,
  decodeRows,
  encodeIdList,
  decodeThreadPayload,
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
  booleanInt,
} from "./projectionPayloads.ts";

export type ProjectionRecoveryKind =
  | "queued-runs"
  | "runtime"
  | "restart-continuations"
  | "subagent-results"
  | "delegated-completions"
  | "unread-steers";

export type ProjectionLimitRecoveryCandidate = Pick<
  OrchestrationV2ThreadShell,
  | "id"
  | "providerInstanceId"
  | "status"
  | "lastErrorClass"
  | "latestRunId"
  | "usageLimitResetAt"
  | "archivedAt"
  | "settledOverride"
  | "pendingRuntimeRequest"
  | "latestRunRequestedAt"
  | "latestRunCompletedAt"
  | "updatedAt"
  | "limitRecovery"
  | "snoozedUntil"
> & { readonly refusedContinuationOfRunId?: RunId };
type LimitRecoveryRow = ProjectionLimitRecoveryCandidate & { readonly latestRunModel: string };

export type ProjectionRuntimeRecoveryState = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "attempts"
  | "nodes"
  | "subagents"
  | "providerSessions"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "messages"
  | "turnItems"
>;

export interface ProjectionRecoveryReads {
  readonly getRuntimeRecoveryProjection: (
    threadId: ThreadId,
  ) => Effect.Effect<ProjectionRuntimeRecoveryState, ProjectionStoreV2Error>;
  readonly getLimitRecoveryCandidates: (options: {
    readonly threadId?: ThreadId;
    readonly includePendingResumes?: boolean;
    readonly activeLimitsOnly?: boolean;
    readonly now: DateTime.Utc;
    readonly autoResume: boolean;
    readonly snooze: boolean;
  }) => Effect.Effect<ReadonlyArray<LimitRecoveryRow>, ProjectionStoreV2Error>;
  /** Epoch ms of the next armed reset or snooze end after `now`, when a waiting thread becomes a candidate. */
  readonly getLimitRecoveryWakeAt: (
    now: DateTime.Utc,
  ) => Effect.Effect<number | null, ProjectionStoreV2Error>;
  readonly getRecoveryThreadIds: (
    kind: ProjectionRecoveryKind,
    projects?: {
      readonly include?: ReadonlyArray<string>;
      readonly exclude?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<ReadonlyArray<ThreadId>, ProjectionStoreV2Error>;
  /**
   * Ends the provider turns, threads and sessions deleted threads left open. Deleting a thread
   * purges its events and recovery skips it, so nothing else can. Only for startup, when no
   * provider process is running.
   */
  readonly endDeletedThreadProviderWork: Effect.Effect<void, ProjectionStoreV2Error>;
  readonly getUnreadableThreadIds: () => Effect.Effect<
    ReadonlyArray<ThreadId>,
    ProjectionStoreV2Error
  >;
}

export function makeProjectionRecoveryReads(
  sql: SqlClient.SqlClient,
  liveNodesIndex: Statement.Fragment,
): ProjectionRecoveryReads {
  const providerThreadHasPendingBackgroundTasks = sql`CASE WHEN json_valid(payload_json)
      THEN json_array_length(payload_json, '$.pendingBackgroundTasks') > 0
      ELSE 0 END`;
  // The latest run's usage-limit reset is after the run ended.
  const laterReset = sql`COALESCE(julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(COALESCE(r.completed_at, r.requested_at)), 0)`;
  const refusedContinuation = sql`(
      json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL AND NOT ${laterReset}
    )`;
  // The refused continuation `from` retried, when it was one too; mirrors usageLimitRecoveryResetAt.
  const refusedSourceOf = (alias: string, from: string) => {
    const run = sql.literal(alias);
    return sql`LEFT JOIN orchestration_v2_projection_runs ${run}
        ON ${run}.run_id = json_extract(${sql.literal(from)}.payload_json, '$.usageLimitContinuationOfRunId')
        AND ${run}.thread_id = t.thread_id
        AND ${run}.status = 'failed'
        AND json_extract(${run}.payload_json, '$.usageLimitContinuationOfRunId') IS NOT NULL
        AND COALESCE((
          SELECT json_extract(error.payload_json, '$.failure.class') = 'usage_limit'
            AND NOT COALESCE(julianday(json_extract(error.payload_json, '$.failure.resetAt'))
              > julianday(COALESCE(${run}.completed_at, ${run}.requested_at)), 0)
          FROM orchestration_v2_projection_turn_items error
          WHERE error.thread_id = t.thread_id AND error.run_id = ${run}.run_id
            AND error.type = 'error' AND error.status = 'failed'
            AND error.node_id IS json_extract(${run}.payload_json, '$.rootNodeId')
          ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
          LIMIT 1
        ), 0)`;
  };

  const getLimitRecoveryCandidates = Effect.fn("ProjectionStore.getLimitRecoveryCandidates")(
    function* (options: Parameters<ProjectionRecoveryReads["getLimitRecoveryCandidates"]>[0]) {
      const nowIso = DateTime.formatIso(options.now);
      const rows = yield* sql<{
        readonly payload_json: string;
        readonly updated_at: string;
        readonly run_id: string;
        readonly completed_at: string | null;
        readonly requested_at: string;
        readonly failure_payload_json: string;
        readonly run_model: string;
        readonly last_error: string | null;
        readonly continuation_of_run_id: string | null;
        readonly refusals: number;
      }>`
          SELECT t.payload_json, t.updated_at, r.run_id, r.completed_at, r.requested_at,
            json_extract(r.payload_json, '$.modelSelection.model') AS run_model,
            item.payload_json AS failure_payload_json,
            json_extract(r.payload_json, '$.usageLimitContinuationOfRunId') AS continuation_of_run_id,
            CASE WHEN ${refusedContinuation}
              THEN 1 + (c1.run_id IS NOT NULL) + (c2.run_id IS NOT NULL)
              ELSE 0
            END AS refusals,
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
            ) AS last_error
          FROM orchestration_v2_projection_threads t
          INNER JOIN orchestration_v2_projection_runs r ON r.run_id = (
            SELECT latest.run_id FROM orchestration_v2_projection_runs latest
            WHERE latest.thread_id = t.thread_id
              AND latest.status <> 'queued'
              AND NOT (
                latest.status = 'cancelled'
                AND json_extract(latest.payload_json, '$.startedAt') IS NULL
              )
            -- latestExecutedRun: the run that ended last (runRanAfter).
            ORDER BY latest.completed_at IS NULL DESC, latest.completed_at DESC,
              latest.ordinal DESC, latest.run_id DESC
            LIMIT 1
          ) AND r.status = 'failed'
          INNER JOIN orchestration_v2_projection_turn_items item ON item.turn_item_id = (
            SELECT error.turn_item_id FROM orchestration_v2_projection_turn_items error
            WHERE error.thread_id = t.thread_id AND error.run_id = r.run_id
              AND error.type = 'error' AND error.status = 'failed'
              AND error.node_id IS json_extract(r.payload_json, '$.rootNodeId')
            ORDER BY error.updated_at DESC, error.ordinal DESC, error.turn_item_id DESC
            LIMIT 1
          )
          ${refusedSourceOf("c1", "r")}
          ${refusedSourceOf("c2", "c1")}
          ${refusedSourceOf("c3", "c2")}
          WHERE t.deleted_at IS NULL
            AND ${options.threadId === undefined ? sql`1` : sql`t.thread_id = ${options.threadId}`}
            AND t.provider_instance_id = r.provider_instance_id
            -- The sweep runs every scheduler tick. Without this list the latest-run
            -- lookup above sorts every run of every thread, tens of milliseconds
            -- for one long thread; only threads with a usage-limit failure qualify.
            AND t.thread_id IN (
              SELECT failure.thread_id FROM orchestration_v2_projection_turn_items failure
              -- Spelled as in 099_BackgroundRecoveryIndexes so the partial index serves it.
              WHERE failure.type = 'error' AND failure.status = 'failed'
                AND ${options.threadId === undefined ? sql`1` : sql`failure.thread_id = ${options.threadId}`}
                AND CASE WHEN json_valid(failure.payload_json) THEN
                  json_extract(failure.payload_json, '$.failure.class') = 'usage_limit'
                  ELSE 0 END
            )
            AND json_valid(item.payload_json)
            AND json_extract(item.payload_json, '$.failure.class') = 'usage_limit'
            AND ${
              options.activeLimitsOnly
                ? sql`(julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${DateTime.formatIso(options.now)})
                  OR (json_extract(item.payload_json, '$.failure.resetAt') IS NULL
                      AND julianday(r.completed_at) > julianday(${DateTime.formatIso(options.now)}, '-7 days')))`
                : sql`(${laterReset} OR (${refusedContinuation} AND c3.run_id IS NULL))
            AND t.archived_at IS NULL
            AND json_extract(t.payload_json, '$.settledOverride') IS NOT 'settled'
            AND json_extract(t.payload_json, '$.handoff.state') IS NOT 'departed'
            AND (
              (
                json_extract(t.payload_json, '$.limitRecovery.runId') IS r.run_id
                AND (
                  json_extract(t.payload_json, '$.limitRecovery.resetAt') IS json_extract(item.payload_json, '$.failure.resetAt')
                  OR NOT ${laterReset}
                )
                AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
                AND (
                  ${booleanInt(options.includePendingResumes === true)}
                  OR (
                    julianday(json_extract(t.payload_json, '$.limitRecovery.resetAt')) <= julianday(${nowIso})
                    AND (
                      json_extract(t.payload_json, '$.snoozedUntil') IS NULL
                      OR julianday(json_extract(t.payload_json, '$.snoozedUntil')) <= julianday(${nowIso})
                    )
                  )
                )
              )
              OR (
                (
                  json_extract(t.payload_json, '$.limitRecovery.runId') IS NOT r.run_id
                  OR (
                    json_extract(t.payload_json, '$.limitRecovery.resetAt') IS NOT json_extract(item.payload_json, '$.failure.resetAt')
                    AND ${laterReset}
                  )
                )
                AND (
                  ${booleanInt(options.autoResume)}
                  OR (${booleanInt(options.snooze)} AND julianday(json_extract(item.payload_json, '$.failure.resetAt')) > julianday(${nowIso}))
-- A per-thread resume of the run a refused continuation retries carries over.
                  OR (
                    ${refusedContinuation}
                    AND json_extract(t.payload_json, '$.limitRecovery.runId') IS json_extract(r.payload_json, '$.usageLimitContinuationOfRunId')
                    AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
                  )
                )
                -- A subagent of a settled, archived or deleted parent is abandoned work.
                AND NOT EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_threads parent
                  WHERE json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                    AND parent.thread_id = json_extract(t.payload_json, '$.lineage.parentThreadId')
                    AND (
                      json_extract(parent.payload_json, '$.settledOverride') = 'settled'
                      OR json_extract(parent.payload_json, '$.archivedAt') IS NOT NULL
                      OR parent.deleted_at IS NOT NULL
                    )
                )
              )
            )
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_runtime_requests request
              WHERE request.thread_id = t.thread_id AND request.status = 'pending'
            )`
            }
          ORDER BY t.thread_id
        `;
      const candidates: Array<LimitRecoveryRow> = [];
      for (const row of rows) {
        const thread = yield* decodeThreadRow(row);
        const item = yield* decodeTurnItemPayload(row.failure_payload_json);
        const summary = threadErrorSummary(
          item.type === "error" ? item.failure : null,
          row.last_error,
        );
        if (summary.lastErrorClass !== "usage_limit") continue;
        const refusedSource =
          !options.activeLimitsOnly && row.refusals > 0 ? row.continuation_of_run_id : null;
        candidates.push({
          id: thread.id,
          providerInstanceId: thread.providerInstanceId,
          status: "failed",
          lastErrorClass: summary.lastErrorClass,
          usageLimitResetAt:
            refusedSource !== null
              ? refusedContinuationRetryAt(
                  DateTime.makeUnsafe(row.completed_at ?? row.requested_at),
                  row.refusals,
                )
              : summary.usageLimitResetAt,
          ...(refusedSource === null
            ? {}
            : { refusedContinuationOfRunId: RunId.make(refusedSource) }),
          latestRunId: RunId.make(row.run_id),
          latestRunModel: row.run_model,
          ...(row.completed_at === null
            ? { latestRunRequestedAt: DateTime.makeUnsafe(row.requested_at) }
            : {}),
          latestRunCompletedAt:
            row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
          updatedAt: thread.updatedAt,
          archivedAt: thread.archivedAt,
          settledOverride: thread.settledOverride,
          pendingRuntimeRequest: null,
          limitRecovery: thread.limitRecovery ?? null,
          snoozedUntil: thread.snoozedUntil ?? null,
        });
      }
      return candidates;
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const getLimitRecoveryWakeAt = Effect.fn("ProjectionStore.getLimitRecoveryWakeAt")(
    function* (now: DateTime.Utc) {
      const nowIso = DateTime.formatIso(now);
      const rows = yield* sql<{
        readonly reset_ms: number | null;
        readonly snooze_ms: number | null;
      }>`
          SELECT
            MIN(CASE WHEN julianday(reset_at) > julianday(${nowIso})
              THEN (julianday(reset_at) - 2440587.5) * 86400000 END) AS reset_ms,
            MIN(CASE WHEN julianday(snoozed_until) > julianday(${nowIso})
              THEN (julianday(snoozed_until) - 2440587.5) * 86400000 END) AS snooze_ms
          FROM (
            SELECT
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END AS reset_at,
              CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END AS snoozed_until
            FROM orchestration_v2_projection_threads
            WHERE deleted_at IS NULL
              AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') END = 1
          )
        `;
      const wakes = [rows[0]?.reset_ms, rows[0]?.snooze_ms].filter(
        (value): value is number => value != null,
      );
      return wakes.length === 0 ? null : Math.round(Math.min(...wakes));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  // SQLite needs the full predicate of the partial index even for a single status.
  const recoveryRuns = sql`
    SELECT thread_id, status, payload_json FROM orchestration_v2_projection_runs
      INDEXED BY orchestration_v2_projection_runs_recovery_idx
    WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
  `;

  // An OR here parses every idle thread's payload. Collect rowids from the two
  // indexes so SQLite reads each matching provider thread once, in table order.
  const pendingProviderThreads = sql`
    SELECT provider_thread_id, thread_id, owner_node_id
    FROM orchestration_v2_projection_provider_threads
    WHERE rowid IN (
      SELECT rowid FROM orchestration_v2_projection_provider_threads
        INDEXED BY orchestration_v2_projection_provider_threads_instance_status_idx
      WHERE status = 'active'
      UNION ALL
      SELECT rowid FROM orchestration_v2_projection_provider_threads
        INDEXED BY orchestration_v2_projection_provider_threads_pending_tasks_idx
      WHERE ${providerThreadHasPendingBackgroundTasks}
    )
  `;

  const getRecoveryThreadIds = Effect.fn("ProjectionStore.getRecoveryThreadIds")(
    function* (
      kind: ProjectionRecoveryKind,
      projects?: {
        readonly include?: ReadonlyArray<string>;
        readonly exclude?: ReadonlyArray<string>;
      },
    ) {
      // The outer IN deduplicates candidates before ordering threads for recovery.
      const candidates = (() => {
        switch (kind) {
          case "queued-runs":
            return sql`
                SELECT thread_id FROM (${recoveryRuns}) AS queued
                WHERE status = 'queued'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS active
                    WHERE active.thread_id = queued.thread_id
                      AND active.status IN ('preparing', 'starting', 'running', 'waiting')
                  )
              `;
          case "unread-steers":
            return sql`
                SELECT item.thread_id
                FROM orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
                JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                WHERE item.thread_id IN (
                  -- Probe once per thread. A todo list can stay running after its run ends.
                  SELECT DISTINCT thread_id FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_active_run_idx
                  WHERE status IN ('pending', 'running', 'waiting')
                )
                  AND item.type IN ('user_message', 'notification') AND item.status = 'pending'
                  AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled')
                  AND CASE WHEN json_valid(item.payload_json)
                    THEN (item.type = 'user_message' AND json_extract(item.payload_json, '$.inputIntent') IN ('steer', 'promoted_queued_to_steer'))
                      OR (item.type = 'notification' AND json_extract(item.payload_json, '$.source.kind') = 'system' AND json_extract(item.payload_json, '$.source.launchedThreadId') IS NOT NULL)
                    ELSE 0 END
              `;
          case "delegated-completions":
            return sql`
                SELECT thread_id FROM orchestration_v2_projection_runs
                WHERE CASE WHEN json_valid(payload_json)
                  THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
                  ELSE 0 END
              `;
          case "subagent-results":
            return sql`
                SELECT child.thread_id FROM orchestration_v2_projection_threads AS child
                  INDEXED BY orchestration_v2_projection_threads_subagent_result_idx
                WHERE CASE WHEN json_valid(child.payload_json) THEN
                  json_extract(child.payload_json, '$.lineage.relationshipToParent') = 'subagent'
                  AND json_extract(child.payload_json, '$.lineage.parentThreadId') IS NOT NULL
                  AND json_extract(child.payload_json, '$.forkedFrom.type') = 'node'
                  ELSE 0 END
                  -- A follow-up can still need a result after the original transfer.
                  AND (EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS requested
                      INDEXED BY orchestration_v2_projection_runs_delegated_task_idx
                    JOIN orchestration_v2_projection_subagents AS task
                      ON task.subagent_id = json_extract(requested.payload_json, '$.delegatedTaskId')
                    WHERE requested.thread_id = child.thread_id
                      AND json_valid(requested.payload_json)
                      AND json_extract(requested.payload_json, '$.delegatedTaskId') IS NOT NULL
                      AND requested.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                      AND task.child_thread_id = child.thread_id
                      AND json_extract(task.payload_json, '$.origin') = 'app_owned'
                      AND json_extract(task.payload_json, '$.result') IS NULL
                  ) OR (
                    -- Check the transfer first so delivered tasks need no latest-run lookup.
                    NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_context_transfers
                      WHERE source_thread_id = child.thread_id
                        AND target_thread_id = json_extract(child.payload_json, '$.lineage.parentThreadId')
                        AND type = 'subagent_result'
                    )
                    AND (SELECT status FROM orchestration_v2_projection_runs
                         WHERE thread_id = child.thread_id
                           AND NOT (status = 'queued' AND json_extract(payload_json, '$.queueHeld') IS 1)
                         ORDER BY ordinal DESC LIMIT 1
                    ) IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
                  ))
              `;
          case "restart-continuations":
            return sql`
                -- Both bound and detached sessions need the same list of open work.
                WITH pending_work AS MATERIALIZED (
                  SELECT thread_id FROM (${pendingProviderThreads})
                  UNION ALL
                  SELECT thread_id FROM orchestration_v2_projection_turn_items
                    INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                  WHERE type IN ('command_execution', 'dynamic_tool', 'subagent')
                    AND status IN ('pending', 'running', 'waiting')
                )
                SELECT thread_id FROM (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_sessions AS sessions
                  JOIN orchestration_v2_projection_provider_session_bindings AS bindings
                    ON bindings.provider_session_id = sessions.provider_session_id
                  WHERE sessions.status NOT IN ('stopped', 'error')
                  UNION ALL
                  SELECT thread_id FROM orchestration_v2_projection_provider_sessions AS sessions
                  WHERE status NOT IN ('stopped', 'error') AND thread_id IS NOT NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                      WHERE bindings.provider_session_id = sessions.provider_session_id
                    )
                )
                WHERE thread_id IN (SELECT thread_id FROM pending_work)
                UNION ALL
                SELECT thread_id FROM (${recoveryRuns})
                WHERE status = 'starting'
                  AND CASE WHEN json_valid(payload_json)
                    THEN json_extract(payload_json, '$.restartContinuationOfRunId') IS NOT NULL
                    ELSE 0 END
              `;
          case "runtime":
            return sql`
                WITH pending_provider_threads AS MATERIALIZED (${pendingProviderThreads}),
                pending_sessions AS MATERIALIZED (
                  SELECT provider_session_id, thread_id, status
                  FROM orchestration_v2_projection_provider_sessions
                  WHERE rowid IN (
                    SELECT rowid FROM orchestration_v2_projection_provider_sessions
                      INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
                    WHERE status <> 'stopped'
                  )
                    AND (status <> 'error' OR CASE WHEN json_valid(payload_json)
                      THEN json_array_length(payload_json, '$.extensionStatuses') > 0
                      ELSE 0 END)
                )
                SELECT thread_id FROM (${recoveryRuns})
                -- A held queue already went through recovery.
                WHERE status <> 'queued' OR CASE WHEN json_valid(payload_json)
                  THEN json_extract(payload_json, '$.queueHeld') IS NOT 1
                  ELSE 1 END
                UNION ALL
                SELECT thread_id FROM orchestration_v2_projection_runtime_requests
                WHERE status = 'pending'
                UNION ALL
                -- One bound thread stops the session. The other queries pick up
                -- bound threads with work and leave idle siblings alone.
                SELECT (
                  SELECT bindings.thread_id
                  FROM orchestration_v2_projection_provider_session_bindings AS bindings
                  JOIN orchestration_v2_projection_threads AS threads
                    ON threads.thread_id = bindings.thread_id
                  WHERE bindings.provider_session_id = sessions.provider_session_id
                    AND threads.deleted_at IS NULL
                  ORDER BY bindings.thread_id LIMIT 1
                )
                FROM pending_sessions AS sessions
                UNION ALL
                -- A detach drops the binding but keeps the session's status.
                SELECT sessions.thread_id
                FROM pending_sessions AS sessions
                WHERE sessions.status <> 'error'
                  AND sessions.thread_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS bindings
                    WHERE bindings.provider_session_id = sessions.provider_session_id
                  )
                UNION ALL
                SELECT thread_id FROM pending_provider_threads
                UNION ALL
                SELECT nodes.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_nodes AS nodes
                  ON nodes.node_id = pending_provider_threads.owner_node_id
                UNION ALL
                SELECT subagents.thread_id FROM pending_provider_threads
                CROSS JOIN orchestration_v2_projection_subagents AS subagents
                  INDEXED BY orchestration_v2_projection_subagents_provider_thread_idx
                  ON subagents.provider_thread_id = pending_provider_threads.provider_thread_id
                -- A delegated task's provider thread belongs to its child thread.
                WHERE subagents.origin = 'provider_native'
                UNION ALL
                -- Check child membership once per live thread before reading its root nodes.
                SELECT live.thread_id FROM (
                  SELECT DISTINCT thread_id FROM orchestration_v2_projection_nodes
                    ${liveNodesIndex}
                  WHERE status IN ('pending', 'starting', 'running', 'waiting')
                ) AS live
                WHERE EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_subagents AS task
                  WHERE task.child_thread_id = live.thread_id
                )
                  AND EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_nodes AS node
                      ${liveNodesIndex}
                    WHERE node.thread_id = live.thread_id
                      AND node.status IN ('pending', 'starting', 'running', 'waiting')
                      AND node.run_id IS NULL
                      AND node.kind = 'root_turn'
                  )
                UNION ALL
                -- No native subagent outlives the provider process that ran it.
                SELECT thread_id FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_settled_idx
                WHERE origin = 'provider_native'
                  AND status IN ('pending', 'running', 'waiting')
                UNION ALL
                SELECT item.thread_id FROM orchestration_v2_projection_turn_items AS item
                WHERE NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_runs AS run
                    WHERE run.run_id = item.run_id AND run.status = 'rolled_back'
                  )
                  AND type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND status IN ('pending', 'running', 'waiting')
                UNION ALL
                SELECT thread_id FROM orchestration_v2_effect_outbox
                WHERE status IN ('pending', 'running')
              `;
        }
      })();
      const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
          WHERE deleted_at IS NULL
            AND thread_id IN (${candidates})
            ${projects?.include === undefined ? sql`` : sql`AND project_id IN (SELECT value FROM json_each(${encodeIdList(projects.include)}))`}
            ${projects?.exclude === undefined ? sql`` : sql`AND project_id NOT IN (SELECT value FROM json_each(${encodeIdList(projects.exclude)}))`}
            ${kind === "queued-runs" ? sql`AND archived_at IS NULL` : sql``}
          ORDER BY updated_at ASC, thread_id ASC
        `;
      return rows.map((row) => ThreadId.make(row.thread_id));
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );

  const endDeletedThreadProviderWork = Effect.gen(function* () {
    const deletedAt = (table: string) => sql`(
      SELECT deleted_at FROM orchestration_v2_projection_threads AS owner
      WHERE owner.thread_id = ${sql(table)}.thread_id
    )`;
    const turnEndedAt = deletedAt("orchestration_v2_projection_provider_turns");
    yield* sql`
      UPDATE orchestration_v2_projection_provider_turns
        INDEXED BY orchestration_v2_projection_provider_turns_live_idx
      SET status = 'cancelled',
        completed_at = ${turnEndedAt},
        payload_json = json_set(
          payload_json, '$.status', 'cancelled', '$.completedAt', ${turnEndedAt}
        )
      -- The partial index needs its own WHERE term. json_set throws on a payload that is not
      -- JSON, which would undo the whole cleanup.
      WHERE status IN ('starting', 'running', 'waiting') AND ${turnEndedAt} IS NOT NULL
        AND json_valid(payload_json)
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_threads
        INDEXED BY orchestration_v2_projection_provider_threads_instance_status_idx
      SET status = 'idle', payload_json = json_set(payload_json, '$.status', 'idle')
      WHERE status = 'active'
        AND ${deletedAt("orchestration_v2_projection_provider_threads")} IS NOT NULL
        AND json_valid(payload_json)
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions
        INDEXED BY orchestration_v2_projection_provider_sessions_instance_status_idx
      SET status = 'stopped', payload_json = json_set(payload_json, '$.status', 'stopped')
      WHERE status NOT IN ('stopped', 'error')
        AND ${deletedAt("orchestration_v2_projection_provider_sessions")} IS NOT NULL
        AND json_valid(payload_json)
    `;
  }).pipe(
    sql.withTransaction,
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
    Effect.withSpan("ProjectionStore.endDeletedThreadProviderWork"),
  );

  const getUnreadableThreadIds = Effect.fn("ProjectionStore.getUnreadableThreadIds")(
    function* () {
      const actualThreadIds = new Set<ThreadId>();
      const unreadable = new Set<ThreadId>();
      const forkChildren = new Map<ThreadId, Array<ThreadId>>();
      const tables: ReadonlyArray<{
        readonly name: string;
        readonly id: string;
        readonly decode: (
          payload: string,
          entityId: string,
        ) => Effect.Effect<unknown, Schema.SchemaError>;
      }> = [
        {
          name: "threads",
          id: "thread_id",
          decode: (payload: string, entityId: string) =>
            decodeThreadPayload(payload).pipe(
              Effect.tap((thread) =>
                Effect.sync(() => {
                  if (thread.forkedFrom?.type !== "run") return;
                  const sourceId = thread.forkedFrom.threadId;
                  const children = forkChildren.get(sourceId) ?? [];
                  children.push(ThreadId.make(entityId));
                  forkChildren.set(sourceId, children);
                }),
              ),
            ),
        },
        { name: "runs", id: "run_id", decode: (payload) => decodeRunPayload(payload) },
        {
          name: "run_attempts",
          id: "attempt_id",
          decode: (payload) => decodeRunAttemptPayload(payload),
        },
        { name: "nodes", id: "node_id", decode: (payload) => decodeNodePayload(payload) },
        {
          name: "subagents",
          id: "subagent_id",
          decode: (payload) => decodeSubagentPayload(payload),
        },
        {
          name: "provider_sessions",
          id: "provider_session_id",
          decode: (payload) => decodeProviderSessionPayload(payload),
        },
        {
          name: "provider_threads",
          id: "provider_thread_id",
          decode: (payload) => decodeProviderThreadPayload(payload),
        },
        {
          name: "provider_turns",
          id: "provider_turn_id",
          decode: (payload) => decodeProviderTurnPayload(payload),
        },
        {
          name: "runtime_requests",
          id: "runtime_request_id",
          decode: (payload) => decodeRuntimeRequestPayload(payload),
        },
        {
          name: "messages",
          id: "message_id",
          decode: (payload) => decodeMessagePayload(payload),
        },
        { name: "plans", id: "plan_id", decode: (payload) => decodePlanJson(payload) },
        {
          name: "turn_items",
          id: "turn_item_id",
          decode: (payload) => decodeTurnItemPayload(payload),
        },
        {
          name: "checkpoint_scopes",
          id: "scope_id",
          decode: (payload) => decodeCheckpointScopePayload(payload),
        },
        {
          name: "checkpoints",
          id: "checkpoint_id",
          decode: (payload) => decodeCheckpointPayload(payload),
        },
        {
          name: "context_handoffs",
          id: "context_handoff_id",
          decode: (payload) => decodeContextHandoffPayload(payload),
        },
        {
          name: "context_transfers",
          id: "context_transfer_id",
          decode: (payload) => decodeContextTransferPayload(payload),
        },
      ];
      const pageSize = 500;
      for (const table of tables) {
        let afterRowId = 0;
        while (true) {
          const rows = yield* sql<{
            readonly row_id: number;
            readonly entity_id: string;
            readonly thread_id: string | null;
            readonly target_thread_id: string | null;
            readonly payload_json: string;
          }>`
              SELECT rowid AS row_id, ${sql(table.id)} AS entity_id,
                ${sql(table.name === "context_transfers" ? "source_thread_id" : "thread_id")} AS thread_id,
                ${table.name === "context_transfers" ? sql`target_thread_id` : sql`NULL`} AS target_thread_id,
                payload_json
              FROM ${sql(`orchestration_v2_projection_${table.name}`)}
              WHERE rowid > ${afterRowId}
              ORDER BY rowid ASC LIMIT ${pageSize}
            `;
          for (const row of rows) {
            if (table.name === "threads") actualThreadIds.add(ThreadId.make(row.entity_id));
            const decoded = yield* Effect.exit(
              Effect.suspend(() => table.decode(row.payload_json, row.entity_id)),
            );
            if (decoded._tag === "Success") continue;
            if (table.name === "provider_sessions") {
              const bindings = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_provider_session_bindings
                  WHERE provider_session_id = ${row.entity_id}
                `;
              for (const binding of bindings) unreadable.add(ThreadId.make(binding.thread_id));
            } else {
              if (row.thread_id !== null) unreadable.add(ThreadId.make(row.thread_id));
              if (row.target_thread_id !== null)
                unreadable.add(ThreadId.make(row.target_thread_id));
            }
            if (table.name === "provider_threads") {
              const owners = yield* sql<{ readonly thread_id: string }>`
                  SELECT thread_id FROM orchestration_v2_projection_nodes
                  WHERE node_id = (
                    SELECT owner_node_id FROM orchestration_v2_projection_provider_threads
                    WHERE provider_thread_id = ${row.entity_id}
                  )
                  UNION
                  SELECT thread_id FROM orchestration_v2_projection_subagents
                  WHERE provider_thread_id = ${row.entity_id}
                `;
              for (const owner of owners) unreadable.add(ThreadId.make(owner.thread_id));
            }
          }
          if (rows.length < pageSize) break;
          afterRowId = rows[rows.length - 1]!.row_id;
          yield* Effect.yieldNow;
        }
      }
      const pending = [
        ...unreadable,
        ...[...forkChildren.keys()].filter((sourceId) => !actualThreadIds.has(sourceId)),
      ];
      for (let index = 0; index < pending.length; index += 1) {
        for (const childId of forkChildren.get(pending[index]!) ?? []) {
          if (unreadable.has(childId)) continue;
          unreadable.add(childId);
          pending.push(childId);
        }
      }
      return [...unreadable].filter((threadId) => actualThreadIds.has(threadId)).sort();
    },
    Effect.mapError((cause) => new ProjectionStoreSetupError({ cause })),
  );
  const getRuntimeRecoveryProjection: ProjectionRecoveryReads["getRuntimeRecoveryProjection"] =
    Effect.fn("ProjectionStore.getRuntimeRecoveryProjection")(
      function* (threadId) {
        // One worker round trip and one SQLite snapshot; decisions still read after the prior commit.
        const queries = {
          thread: sql<ThreadPayloadRow>`
            SELECT payload_json, updated_at FROM orchestration_v2_projection_threads
            WHERE thread_id = ${threadId}
          `,
          runs: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runs AS run
              WHERE run.rowid IN (
                SELECT rowid FROM orchestration_v2_projection_runs
                  INDEXED BY orchestration_v2_projection_runs_recovery_idx
                WHERE thread_id = ${threadId}
                  AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                UNION
                SELECT rowid FROM (
                  SELECT latest.rowid FROM orchestration_v2_projection_runs AS latest
                  WHERE latest.thread_id = ${threadId}
                  ORDER BY latest.ordinal DESC LIMIT 1
                )
                UNION
                -- Retain the latest ended run for each provider thread with lost
                -- background work, including owners used before a handoff. An
                -- unfinished run is read above and may prove never started.
                SELECT (
                  SELECT ended.rowid FROM orchestration_v2_projection_runs AS ended
                  WHERE ended.thread_id = ${threadId}
                    AND ended.provider_thread_id = roster.provider_thread_id
                    AND ended.status NOT IN (
                      'queued', 'preparing', 'starting', 'running', 'waiting', 'rolled_back'
                    )
                    -- A run that never started (see neverStarted) owns no work.
                    AND NOT (
                      json_type(ended.payload_json, '$.startedAt') = 'null'
                      AND json_type(ended.payload_json, '$.restartContinuationOfRunId') IS NULL
                    )
                  ORDER BY ended.completed_at IS NULL DESC, ended.completed_at DESC,
                    ended.ordinal DESC
                  LIMIT 1
                )
                FROM orchestration_v2_projection_provider_threads AS roster
                WHERE roster.thread_id = ${threadId}
                  AND CASE WHEN json_valid(roster.payload_json)
                    THEN json_array_length(roster.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                UNION
                SELECT matched.rowid
                FROM orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_recovery_idx
                CROSS JOIN orchestration_v2_projection_runs AS matched
                  ON matched.run_id = item.run_id
                WHERE item.thread_id = ${threadId}
                  AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  AND item.status IN ('pending', 'running', 'waiting')
                  AND item.run_id IS NOT NULL
                  AND matched.thread_id = ${threadId}
              )
              ORDER BY run.ordinal ASC
            `,
          attempts: sql<PayloadRow>`
              SELECT attempt.payload_json
              FROM orchestration_v2_projection_run_attempts AS attempt
              WHERE attempt.thread_id = ${threadId}
                AND attempt.run_id IN (
                  SELECT run_id FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId}
                    AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                )
              ORDER BY attempt.run_id ASC, attempt.attempt_ordinal ASC
            `,
          nodes: sql<PayloadRow>`
              SELECT node.payload_json FROM orchestration_v2_projection_nodes AS node
                ${liveNodesIndex}
              WHERE node.thread_id = ${threadId}
                AND node.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  (node.run_id IS NULL AND node.kind = 'root_turn')
                  OR node.node_id IN (
                    SELECT node_id FROM orchestration_v2_projection_runtime_requests
                    WHERE thread_id = ${threadId} AND status = 'pending'
                  )
                  OR node.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT item.node_id FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  OR node.node_id IN (
                    SELECT subagent_id FROM orchestration_v2_projection_subagents
                    WHERE thread_id = ${threadId} AND origin = 'provider_native'
                      AND status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(node.started_at, ''), node.node_id ASC
            `,
          subagents: sql<PayloadRow>`
              SELECT subagent.payload_json FROM orchestration_v2_projection_subagents AS subagent
              WHERE subagent.rowid IN (
                SELECT rowid FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_settled_idx
                WHERE thread_id = ${threadId}
                  AND status IN ('pending', 'starting', 'running', 'waiting')
                UNION ALL
                SELECT rowid FROM orchestration_v2_projection_subagents
                  INDEXED BY orchestration_v2_projection_subagents_settled_idx
                WHERE thread_id = ${threadId}
                  AND status = 'idle'
                  AND json_extract(payload_json, '$.parked') = 1
              )
                AND (
                  subagent.origin = 'provider_native'
                  OR subagent.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR subagent.subagent_id IN (
                    SELECT json_extract(item.payload_json, '$.subagentId')
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId} AND item.type = 'subagent'
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(subagent.started_at, ''), subagent.subagent_id ASC
            `,
          providerSessions: sql<PayloadRow>`
              SELECT session.payload_json
              FROM orchestration_v2_projection_provider_sessions AS session
              WHERE (
                  session.provider_session_id IN (
                    SELECT binding.provider_session_id
                    FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.thread_id = ${threadId}
                  )
                  AND (
                    session.status NOT IN ('stopped', 'error')
                    OR (session.status = 'error' AND CASE WHEN json_valid(session.payload_json)
                      THEN json_array_length(session.payload_json, '$.extensionStatuses') > 0
                      ELSE 0 END)
                    OR session.provider_session_id IN (
                      SELECT provider_thread.provider_session_id
                      FROM orchestration_v2_projection_provider_threads AS provider_thread
                      WHERE provider_thread.provider_thread_id IN (
                        SELECT run.provider_thread_id
                        FROM orchestration_v2_projection_runs AS run
                        WHERE run.thread_id = ${threadId}
                          AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                    )
                  )
                )
                -- This thread detached it, which keeps its status. Its process
                -- did not outlive the server either, so recovery stops it.
                OR (
                  session.thread_id = ${threadId}
                  AND session.status NOT IN ('stopped', 'error')
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_provider_session_bindings AS binding
                    WHERE binding.provider_session_id = session.provider_session_id
                  )
                )
              ORDER BY session.updated_at ASC, session.provider_session_id ASC
            `,
          providerThreads: sql<PayloadRow>`
              SELECT provider_thread.payload_json
              FROM orchestration_v2_projection_provider_threads AS provider_thread
              WHERE provider_thread.provider_thread_id IN (
                  SELECT provider_thread_id FROM orchestration_v2_projection_provider_threads
                  WHERE thread_id = ${threadId}
                  UNION
                  -- Start with non-null owners; a thread can have a large settled node history.
                  SELECT owned.provider_thread_id
                  FROM orchestration_v2_projection_provider_threads AS owned
                    INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
                  CROSS JOIN orchestration_v2_projection_nodes AS owner
                    ON owner.node_id = owned.owner_node_id
                  WHERE owned.owner_node_id IS NOT NULL AND owner.thread_id = ${threadId}
                  UNION
                  SELECT provider_thread_id FROM orchestration_v2_projection_subagents
                  WHERE thread_id = ${threadId} AND provider_thread_id IS NOT NULL
                    AND origin = 'provider_native'
                )
                AND (
                  provider_thread.status = 'active'
                  OR CASE WHEN json_valid(provider_thread.payload_json)
                    THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                    ELSE 0 END
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id FROM orchestration_v2_projection_runs AS run
                    WHERE run.thread_id = ${threadId}
                      AND run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR provider_thread.provider_thread_id IN (
                    SELECT item.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                  -- A native subagent's item names its own provider thread; the
                  -- run that waits on it (see awaitingProviderThreadId) is woken.
                  OR provider_thread.provider_thread_id IN (
                    SELECT run.provider_thread_id
                    FROM orchestration_v2_projection_turn_items AS item
                    JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
                    WHERE item.thread_id = ${threadId}
                      AND item.status IN ('pending', 'running', 'waiting')
                  )
                )
              ORDER BY COALESCE(provider_thread.first_run_ordinal, 0), provider_thread.provider_thread_id ASC
            `,
          providerTurns: sql<PayloadRow>`
              SELECT provider_turn.payload_json
              FROM orchestration_v2_projection_provider_turns AS provider_turn
              WHERE provider_turn.thread_id = ${threadId}
                AND provider_turn.status IN ('pending', 'starting', 'running', 'waiting')
                AND (
                  provider_turn.run_attempt_id IN (
                    SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                    WHERE thread_id = ${threadId}
                      AND run_id IN (
                        SELECT run_id FROM orchestration_v2_projection_runs
                        WHERE thread_id = ${threadId}
                          AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                      )
                  )
                  OR (
                    provider_turn.run_attempt_id IS NULL
                    AND provider_turn.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY provider_turn.provider_thread_id ASC, provider_turn.ordinal ASC
            `,
          runtimeRequests: sql<PayloadRow>`
              SELECT payload_json FROM orchestration_v2_projection_runtime_requests
              WHERE thread_id = ${threadId} AND status = 'pending'
              ORDER BY created_at ASC, runtime_request_id ASC
            `,
          // CROSS JOIN keeps empty run cohorts out of message history; the run index bounds each lookup.
          messages: sql<PayloadRow>`
              SELECT message.payload_json FROM orchestration_v2_projection_runs AS message_run
              CROSS JOIN orchestration_v2_projection_messages AS message
                INDEXED BY orchestration_v2_projection_messages_run_idx ON message.run_id = message_run.run_id
              WHERE message_run.thread_id = ${threadId}
                AND message_run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                AND message.thread_id = ${threadId} AND message.streaming = 1
              ORDER BY message.created_at ASC, message.message_id ASC
            `,
          turnItems: sql<PayloadRow>`
              SELECT item.payload_json FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${threadId}
                AND item.status IN ('pending', 'running', 'waiting')
                AND (
                  item.run_id IN (
                    SELECT run_id FROM orchestration_v2_projection_runs
                    WHERE thread_id = ${threadId}
                      AND status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
                  )
                  OR item.type IN ('command_execution', 'dynamic_tool', 'subagent')
                  OR (
                    item.type IN ('approval_request', 'user_input_request')
                    AND json_extract(item.payload_json, '$.requestId') IN (
                      SELECT runtime_request_id FROM orchestration_v2_projection_runtime_requests
                      WHERE thread_id = ${threadId} AND status = 'pending'
                    )
                  )
                  OR (
                    item.run_id IS NULL
                    AND item.node_id IN (
                      SELECT node_id FROM orchestration_v2_projection_nodes
                      WHERE thread_id = ${threadId}
                        AND run_id IS NULL
                        AND kind = 'root_turn'
                        AND status IN ('pending', 'running', 'waiting')
                    )
                  )
                )
              ORDER BY item.ordinal ASC, item.turn_item_id ASC
            `,
        };
        const sections = Object.entries(queries).map(
          ([section, query]) => sql`
              SELECT ${section} AS section, payload_json,
                ${section === "thread" ? sql`updated_at` : sql`NULL AS updated_at`},
                row_number() OVER () AS position
              FROM (${query})
            `,
        );
        const rows = yield* sql<
          PayloadRow & { readonly section: string; readonly updated_at: string | null }
        >`
            ${sql.join(" UNION ALL ", false)(sections)}
            ORDER BY section, position
          `;
        const bySection = Map.groupBy(rows, (row) => row.section);
        const readRows = (section: keyof typeof queries) => bySection.get(section) ?? [];
        const threadRow = readRows("thread")[0];
        if (threadRow === undefined || threadRow.updated_at === null)
          return yield* new ProjectionStoreThreadNotFoundError({ threadId });
        const thread = yield* decodeThreadRow({
          payload_json: threadRow.payload_json,
          updated_at: threadRow.updated_at,
        });
        const [
          runs,
          attempts,
          storedNodes,
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        ] = yield* Effect.all([
          decodeRows(decodeRunPayload, threadId)(readRows("runs")),
          decodeRows(decodeRunAttemptPayload, threadId)(readRows("attempts")),
          decodeRows(decodeNodePayload, threadId)(readRows("nodes")),
          decodeRows(decodeSubagentPayload, threadId)(readRows("subagents")),
          decodeRows(decodeProviderSessionPayload, threadId)(readRows("providerSessions")),
          decodeRows(decodeProviderThreadPayload, threadId)(readRows("providerThreads")),
          decodeRows(decodeProviderTurnPayload, threadId)(readRows("providerTurns")),
          decodeRows(decodeRuntimeRequestPayload, threadId)(readRows("runtimeRequests")),
          decodeRows(decodeMessagePayload, threadId)(readRows("messages")),
          decodeRows(decodeTurnItemPayload, threadId)(readRows("turnItems")),
        ]);
        return {
          thread,
          runs,
          attempts,
          nodes: withStepNodes(storedNodes, turnItems, attempts),
          subagents,
          providerSessions,
          providerThreads,
          providerTurns,
          runtimeRequests,
          messages,
          turnItems,
        } satisfies ProjectionRuntimeRecoveryState;
      },
      (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
    );

  return {
    endDeletedThreadProviderWork,
    getRuntimeRecoveryProjection,
    getLimitRecoveryCandidates,
    getLimitRecoveryWakeAt,
    getRecoveryThreadIds,
    getUnreadableThreadIds,
  };
}

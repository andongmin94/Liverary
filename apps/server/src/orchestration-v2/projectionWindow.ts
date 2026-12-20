import { ThreadId, TurnItemId } from "@liverary/contracts";
import type { makeProjectionTurnFolds } from "./projectionTurnFolds.ts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import {
  normalizeDeferredWorkMode,
  THREAD_HISTORY_MAX_RAW_TURNS,
  DEFERRED_WORK_ITEM_TYPES,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { encodeIdList } from "./projectionPayloads.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export type ProjectionWindow = Omit<
  Parameters<ProjectionStoreV2Shape["getThreadSnapshotWindow"]>[1],
  "anchorThreadId"
> & {
  readonly suppressLocal?: boolean | undefined;
  readonly forkRunIdsJson?: string | undefined;
  readonly historyAnchor?: { readonly threadId: ThreadId; readonly itemId: TurnItemId } | undefined;
};

export function makeProjectionWindowReader(
  sql: SqlClient.SqlClient,
  turnFolds: ReturnType<typeof makeProjectionTurnFolds>,
  conversationIndexExcludedTypes: Statement.Fragment,
) {
  const { readWindowFolds } = turnFolds;
  // Share selection so counting discarded ancestry preserves payload-read positions.
  const retainedWindowRows = Effect.fn("ProjectionStore.retainedWindowRows")(function* (
    threadId: ThreadId,
    window: ProjectionWindow,
  ) {
    const deferWorkMode = normalizeDeferredWorkMode(window.deferWork);
    const deferWorkEnabled = deferWorkMode !== undefined;
    const deferTurnEnabled = deferWorkMode === "turn";
    const runCanFold = (runId: Statement.Fragment) => sql`(
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE run_id = ${runId} AND status = 'completed'
        ) OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_run_attempts
          WHERE run_id = ${runId} AND status = 'superseded'
        )
      )`;
    const shortRun = (runId: Statement.Fragment) => sql`EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_item_counts AS counts
        WHERE counts.thread_id = ${threadId} AND counts.run_key = ${runId}
          AND counts.item_count <= ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
      )`;
    const eligibleItems = (index = sql``, indexPredicate = sql`1`) => sql`
                  SELECT item.rowid AS item_rowid, item.payload_json, item.ordinal, item.turn_item_id,
                    item.run_id, item.node_id, item.type, item.status, item.inline_work_output,
                    run.status AS run_status,
                    attempt.attempt_id, attempt.status AS attempt_status
                  FROM orchestration_v2_projection_turn_items AS item ${index}
                  LEFT JOIN orchestration_v2_projection_runs AS run
                    ON run.run_id = item.run_id
                  LEFT JOIN orchestration_v2_projection_nodes AS node
                    ON ${deferWorkEnabled ? 1 : 0} = 1 AND node.node_id = item.node_id
                  LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                    ON ${deferWorkEnabled ? 1 : 0} = 1 AND attempt.attempt_id = (
                      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
                      WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
                      ORDER BY attempt_ordinal DESC LIMIT 1
                    )
                  WHERE item.thread_id = ${threadId}
                    AND ${indexPredicate}
                    AND item.ordinal <= COALESCE(
                      (
                        SELECT ordinal
                        FROM orchestration_v2_projection_turn_items
                        WHERE thread_id = ${threadId}
                          AND turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    -- The fork cutoff below filters rewound runs; undelivered queued input stays hidden.
                    AND (
                      ${window.requiredRunId ?? null} IS NOT NULL
                      OR run.status IS NULL
                      OR run.status <> 'rolled_back'
                    )
                    AND NOT (
                      item.type = 'user_message'
                      AND (
                        COALESCE(run.status IN ('queued', 'cancelled'), 0)
                        OR (
                          run.status = 'rolled_back'
                          AND EXISTS (
                            SELECT 1
                            FROM orchestration_v2_projection_run_attempts AS attempt
                            WHERE attempt.run_id = run.run_id
                              AND attempt.status = 'cancelled'
                          )
                        )
                      )
                      -- Read the intent through a second cursor. Naming item.payload_json in this
                      -- filter stops the window index of migration 139 from covering a scan.
                      AND (
                        SELECT json_extract(input.payload_json, '$.inputIntent')
                        FROM orchestration_v2_projection_turn_items AS input
                        WHERE input.rowid = item.rowid
                      ) = 'queued_turn'
                      AND (run.status = 'queued' OR json_extract(run.payload_json, '$.startedAt') IS NULL)
                    )
                    AND (
                      ${window.requiredRunId ?? null} IS NULL
                      OR (
                        item.run_id IS NULL
                        AND EXISTS (
                          SELECT 1
                          FROM orchestration_v2_projection_threads AS source_thread
                          WHERE source_thread.thread_id = item.thread_id
                            AND json_extract(source_thread.payload_json, '$.historyOrigin') = 'v1_import'
                        )
                      )
                      OR (
                        run.ordinal <= (
                          SELECT required_run.ordinal
                          FROM orchestration_v2_projection_runs AS required_run
                          WHERE required_run.thread_id = item.thread_id
                            AND required_run.run_id = ${window.requiredRunId ?? null}
                          LIMIT 1
                        )
                        AND run.run_id IN (SELECT value FROM json_each(${window.forkRunIdsJson ?? "[]"}))
                      )
                    )
                    AND NOT (
                      item.type = 'run_interrupt_result'
                      AND EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_run_attempts AS attempt
                        WHERE attempt.run_id = item.run_id
                          AND attempt.root_node_id = item.node_id
                          AND attempt.status = 'superseded'
                      )
                      AND NOT EXISTS (
                        SELECT 1
                        FROM orchestration_v2_projection_turn_items AS request
                        WHERE request.thread_id = item.thread_id
                          AND request.run_id = item.run_id
                          AND request.type = 'run_interrupt_request' AND request.status <> 'cancelled'
                      )
                    )`;
    // eligible_scan is eligible read from migration 139's window index, which holds every column
    // a scan by ordinal reads. Through the 055 index each row scanned costs a table read.
    const eligible = sql`WITH eligible AS NOT MATERIALIZED (${eligibleItems()}),
        eligible_scan AS NOT MATERIALIZED (${eligibleItems(
          sql`INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx`,
          sql`item.inline_work_output >= 0`,
        )})`;
    // Resolve anchors separately: repeated CTE expansion exceeds SQLite's subquery limit.
    const anchors = yield* sql<{
      readonly ordinal: number;
      readonly latest: number | null;
      readonly run_count: number;
      readonly can_fold: number;
      readonly item_count: number;
    }>`
                ${eligible}, run_starts AS (
                  -- A wake (PR watch, task completion) starts its run with a
                  -- notification instead of a user message. Read the first
                  -- input of each run, newest run first, and add the
                  -- notifications to the user-message turn starts. A run
                  -- without an eligible first input (queued, rolled back) is
                  -- skipped, so it cannot hide older turns. CROSS JOIN keeps
                  -- the runs as the outer loop, and each probe reads only the
                  -- first rows of a run.
                  SELECT start.ordinal, start.type
                  FROM orchestration_v2_projection_runs AS recent_run
                  CROSS JOIN eligible AS start ON start.item_rowid = (
                    SELECT first_input.rowid
                    FROM orchestration_v2_projection_turn_items AS first_input
                    WHERE first_input.run_id = recent_run.run_id
                      AND first_input.type IN ('user_message', 'notification')
                    ORDER BY first_input.ordinal
                    LIMIT 1
                  )
                  WHERE recent_run.thread_id = ${threadId}
                    AND recent_run.ordinal <= COALESCE(
                      (
                        SELECT anchor_run.ordinal
                        FROM orchestration_v2_projection_turn_items AS anchor_item
                        JOIN orchestration_v2_projection_runs AS anchor_run
                          ON anchor_run.run_id = anchor_item.run_id
                        WHERE anchor_item.thread_id = ${threadId}
                          AND anchor_item.turn_item_id = ${window.anchorItemId ?? null}
                        LIMIT 1
                      ),
                      9223372036854775807
                    )
                    AND ${window.userTurnLimit ?? null} IS NOT NULL
                  ORDER BY recent_run.ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), turn_anchors AS (
                  SELECT ordinal, payload_json
                  FROM (
                    SELECT ordinal, payload_json
                    FROM eligible
                    WHERE type = 'user_message'
                      AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
                      AND ${window.userTurnLimit ?? null} IS NOT NULL
                    ORDER BY ordinal DESC
                    LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                  )
                  UNION ALL
                  SELECT ordinal, NULL FROM run_starts WHERE type = 'notification'
                  ORDER BY ordinal DESC
                  LIMIT ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                ), user_anchors AS (
                  SELECT ordinal
                  FROM turn_anchors
                  WHERE json_extract(payload_json, '$.createdBy') = 'user'
                  ORDER BY ordinal DESC
                  LIMIT ${(window.userTurnLimit ?? 0) + 2}
                ), boundary AS (
                  SELECT CASE
                    WHEN COUNT(*) >= ${(window.userTurnLimit ?? 0) + 2} THEN MIN(ordinal)
                    WHEN (SELECT COUNT(*) FROM turn_anchors) >= ${THREAD_HISTORY_MAX_RAW_TURNS + 2}
                      THEN (SELECT MIN(ordinal) FROM turn_anchors)
                    ELSE 0
                  END AS ordinal
                  FROM user_anchors
                ), run_sizes AS (
                  SELECT run_key, item_count FROM orchestration_v2_projection_turn_item_counts
                  WHERE thread_id = ${threadId} AND EXISTS (SELECT 1 FROM user_anchors)
                  LIMIT ${deferWorkEnabled ? THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1 : 0}
                ), totals AS (
                  SELECT COUNT(*) AS run_count, COALESCE(SUM(item_count), 0) AS item_count FROM run_sizes
                )
                SELECT ordinal, (SELECT MAX(ordinal) FROM user_anchors) AS latest, run_count, item_count,
                  -- Each fold fits in one run. If we hit the count limit, a large run may be unseen.
                  CASE WHEN run_count > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} THEN 1 ELSE EXISTS (
                    SELECT 1 FROM run_sizes WHERE run_key <> ''
                      AND item_count > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                      AND ${runCanFold(sql`run_sizes.run_key`)}
                  ) END AS can_fold
                FROM boundary CROSS JOIN totals
              `;
    const boundary = anchors[0]!;
    const canFold = boundary.can_fold === 1;
    // Probe each run only when run_sizes saw them all. Otherwise seek by ordinal
    // so the cost of a small page stays independent of the number of old runs.
    const boundedRuns = canFold && boundary.run_count <= THREAD_HISTORY_PAGE_POLICY.maxTurnItems;
    // Without the hint, SQLite can scan the entire thread tail once per run.
    const itemsByRun = eligibleItems(
      sql`INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx`,
    );
    const runHasItemsSince = (start: Statement.Fragment) => sql`EXISTS (
        SELECT 1 FROM (${itemsByRun}) AS item
        WHERE item.run_id = counts.run_key AND item.ordinal >= ${start}
      )`;
    const runsSince = (start: Statement.Fragment) => sql`
        -- Unary plus keeps DISTINCT off the (thread_id, run_id) index.
        SELECT DISTINCT +run_id AS run_id FROM eligible_scan
        WHERE ordinal >= ${start} AND +run_id IS NOT NULL
      `;
    // Once enough rows are guaranteed to survive folding, only the segments reaching
    // that tail need to be read. Keep each such segment whole, including its start.
    const tailRows = Math.max(window.rowLimit, THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
    const tailWorkStart = sql<{
      readonly ordinal: number | null;
      readonly long_turn: number;
    }>`
                ${eligible}, live_run AS (
                  -- The oldest live run is the one at work; queued runs follow it.
                  SELECT live.run_id FROM orchestration_v2_projection_runs AS live
                  WHERE live.thread_id = ${threadId}
                    AND live.status IN ('queued','preparing','starting','running','waiting')
                    AND ${window.requiredRunId ?? null} IS NULL
                    AND NOT EXISTS (
                      SELECT 1 FROM orchestration_v2_projection_run_attempts
                      WHERE run_id = live.run_id AND status = 'superseded'
                    )
                  ORDER BY +live.ordinal ASC LIMIT 1
                ), visible_tail AS (
                  SELECT ordinal FROM (
                    SELECT ordinal FROM eligible
                    WHERE ordinal >= ${boundary.ordinal}
                      AND type NOT IN ${conversationIndexExcludedTypes}
                      ${
                        deferTurnEnabled
                          ? sql`AND NOT (
                            run_id IS NOT NULL
                            AND run_status = 'completed'
                            AND COALESCE(attempt_status, '') <> 'superseded'
                            AND type IN ('assistant_message', 'subagent', 'checkpoint')
                            AND EXISTS (
                              SELECT 1 FROM orchestration_v2_projection_turn_items AS work_anchor
                                -- A thread-wide lookup would rescan older runs for each row.
                                INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
                              WHERE work_anchor.thread_id = ${threadId}
                                AND work_anchor.run_id = eligible.run_id
                                AND work_anchor.status = 'completed'
                                AND work_anchor.inline_work_output = 0
                                AND work_anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                                AND work_anchor.ordinal < eligible.ordinal
                            )
                          )`
                          : sql``
                      }
                    ORDER BY ordinal DESC
                    LIMIT ${tailRows}
                  )
                  UNION
                  SELECT ordinal FROM (
                    SELECT live_item.ordinal
                    FROM orchestration_v2_projection_turn_items AS live_item
                    -- The unary plus keeps this on the run index, whose ordinal order ends
                    -- the walk at the limit.
                    WHERE live_item.run_id = (SELECT run_id FROM live_run)
                      AND +live_item.thread_id = ${threadId}
                      AND live_item.ordinal >= ${boundary.ordinal}
                      AND live_item.ordinal <= COALESCE(
                        (
                          SELECT ordinal FROM orchestration_v2_projection_turn_items
                          WHERE thread_id = ${threadId}
                            AND turn_item_id = ${window.anchorItemId ?? null}
                          LIMIT 1
                        ),
                        9223372036854775807
                      )
                    ORDER BY live_item.ordinal DESC
                    LIMIT ${tailRows}
                  )
                  ORDER BY ordinal DESC
                  LIMIT ${tailRows}
                ), turn AS (
                  SELECT (
                    SELECT COUNT(*) FROM visible_tail WHERE ordinal >= ${boundary.latest}
                  ) > ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems} AS long_turn
                ), conversation_tail AS (
                  SELECT visible_tail.ordinal FROM visible_tail
                  ORDER BY visible_tail.ordinal DESC
                  LIMIT 1 OFFSET (
                    SELECT MAX(CASE WHEN long_turn THEN ${window.rowLimit} ELSE ${tailRows} END, 1) - 1
                    FROM turn
                  )
                ), nonfolding_tail AS (
                  -- A large folded run can hide a page of short runs behind thousands of work
                  -- items. Stop at the first full page or the bound we already have.
                  SELECT ordinal FROM eligible_scan
                  WHERE ordinal >= COALESCE((SELECT ordinal FROM conversation_tail), ${boundary.ordinal})
                    AND (run_id IS NULL OR ${
                      boundedRuns
                        ? sql`run_id NOT IN (
                            SELECT run_key FROM orchestration_v2_projection_turn_item_counts AS counts
                            WHERE counts.thread_id = ${threadId} AND counts.run_key <> ''
                              AND counts.item_count > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                              AND ${runCanFold(sql`counts.run_key`)}
                          )`
                        : sql`${shortRun(sql`eligible_scan.run_id`)}
                            OR NOT ${runCanFold(sql`eligible_scan.run_id`)}`
                    })
                  ORDER BY ordinal DESC
                  LIMIT CASE WHEN (SELECT long_turn FROM turn) THEN 0 ELSE ${canFold && boundary.run_count > 1 ? 1 : 0} END
                  OFFSET ${tailRows - 1}
                ), tail AS (
                  SELECT MAX(ordinal) AS ordinal FROM (
                    SELECT ordinal FROM conversation_tail
                    UNION ALL
                    SELECT ordinal FROM nonfolding_tail
                  )
                ), tail_runs AS (
                  ${
                    boundedRuns
                      ? sql`SELECT counts.run_key AS run_id
                          FROM orchestration_v2_projection_turn_item_counts AS counts
                          WHERE counts.thread_id = ${threadId} AND counts.run_key <> ''
                            AND ${runHasItemsSince(sql`(SELECT ordinal FROM tail)`)}`
                      : runsSince(sql`(SELECT ordinal FROM tail)`)
                  }
                )
                SELECT MIN(MIN(CASE
                  -- A late reply in a short run cannot extend a page already filled by nonfolding rows.
                  WHEN tail.ordinal = (SELECT ordinal FROM nonfolding_tail)
                    AND ${shortRun(sql`tail_runs.run_id`)} THEN tail.ordinal
                  WHEN NOT ${runCanFold(sql`tail_runs.run_id`)} THEN tail.ordinal
                  ELSE COALESCE(
                    (
                      SELECT start.ordinal FROM eligible AS start
                      WHERE start.run_id = tail_runs.run_id AND start.type = 'user_message'
                        AND start.ordinal <= tail.ordinal
                      ORDER BY start.ordinal DESC LIMIT 1
                    ),
                    (
                      SELECT MIN(first.ordinal) FROM orchestration_v2_projection_turn_items AS first
                      WHERE first.thread_id = ${threadId} AND first.run_id = tail_runs.run_id
                    ),
                    tail.ordinal
                  )
                END, tail.ordinal)) AS ordinal, (SELECT long_turn FROM turn) AS long_turn
                FROM tail LEFT JOIN tail_runs
              `;
    // Live rows can still affect the page size when nothing folds. Keep the tail check
    // for large windows unless a negative or fractional LIMIT would disagree with tailRows.
    const tail =
      boundary.item_count > THREAD_HISTORY_PAGE_POLICY.maxTurnItems &&
      Number.isSafeInteger(window.rowLimit) &&
      window.rowLimit >= 0
        ? (yield* tailWorkStart)[0]
        : undefined;
    const longTurn = tail?.long_turn === 1;
    const workStart = Math.max(boundary.ordinal, tail?.ordinal ?? 0);
    const planTurns = deferTurnEnabled && canFold && !longTurn && window.rowLimit !== 0;

    const { turnOmittedItemIds, turnDeferredWorkByAnchorId, needsWorkFold } =
      yield* readWindowFolds(
        threadId,
        window.anchorItemId,
        eligible,
        planTurns,
        canFold,
        boundedRuns,
        workStart,
        runHasItemsSince,
        runsSince,
      );
    const foldableWork = planTurns
      ? sql`(run_status IS NOT 'completed' AND attempt_status = 'superseded')`
      : sql`(run_status = 'completed' OR attempt_status = 'superseded')`;
    const keepItem =
      turnOmittedItemIds.length === 0
        ? sql`1`
        : sql`turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(turnOmittedItemIds)}))`;
    const windowRows = !needsWorkFold
      ? sql`
                ${eligible}, deferred_work(run_id, first_ordinal, last_ordinal, item_count) AS (
                  SELECT NULL, NULL, NULL, NULL WHERE 0
                ), window_items AS NOT MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM eligible_scan
                  WHERE ${keepItem}
                )`
      : sql`
                ${eligible}, blocked_runs AS MATERIALIZED (
                  SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId} AND run_id IS NOT NULL
                    -- Only a run that can fold asks whether it is blocked. A live run cannot,
                    -- and this check would read every row it ever wrote.
                    AND run_id IN (
                      SELECT run_id FROM eligible_scan
                      WHERE ordinal >= ${workStart} AND run_id IS NOT NULL
                        AND ${foldableWork}
                    )
                    AND ((type IN ('run_interrupt_request', 'run_interrupt_result') AND status <> 'cancelled')
                      OR (type = 'error' AND status = 'failed' AND parent_item_id IS NULL))
                ), work_segments AS (
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type, attempt_id,
                    MAX(CASE WHEN type = 'user_message' THEN ordinal ELSE 0 END)
                      OVER (PARTITION BY run_id ORDER BY ordinal) AS segment,
                    CASE WHEN status = 'completed' AND ${foldableWork}
                      AND type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                      AND inline_work_output = 0
                      AND run_id NOT IN (SELECT run_id FROM blocked_runs)
                      THEN 1 ELSE 0 END AS can_defer
                  FROM eligible_scan AS item
                  WHERE ordinal >= ${workStart} AND ${keepItem}
                ), deferred_work AS (
                  SELECT run_id, segment, attempt_id, MIN(ordinal) AS first_ordinal,
                    MAX(ordinal) AS last_ordinal, COUNT(*) AS item_count
                  FROM work_segments WHERE can_defer = 1
                  GROUP BY run_id, segment, attempt_id HAVING COUNT(*) > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
                ), window_items AS NOT MATERIALIZED (
                  SELECT item.item_rowid, item.ordinal, item.turn_item_id, item.run_id, item.type
                  FROM work_segments item LEFT JOIN deferred_work deferred
                    ON deferred.run_id = item.run_id AND deferred.segment = item.segment
                    AND deferred.attempt_id IS item.attempt_id
                  WHERE (item.can_defer = 0 OR deferred.run_id IS NULL OR item.ordinal = deferred.first_ordinal)
                )`;
    const query = sql`
                ${windowRows}, latest_user_turn AS (
                  -- Mirrors selectOlderTimelinePage: whole turns while the
                  -- newest user turn fits the turn row budget, otherwise the
                  -- window pages from inside that turn with the row limit.
                  SELECT COUNT(*) AS row_count
                  FROM (
                    SELECT 1
                    FROM window_items
                    WHERE ordinal >= ${boundary.latest}
                    LIMIT ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 1}
                  )
                ), selected AS (
                  -- Choose and sort rows by ID, then fetch payloads in that
                  -- order. A turn window can hold megabytes of tool output, and
                  -- carrying it through the union and sort cost about a second.
                  SELECT item_rowid, ordinal, turn_item_id, run_id, type
                  FROM window_items
                  WHERE ordinal >= ${workStart}
                  ORDER BY ordinal DESC, turn_item_id DESC
                  -- Every LIMIT here and in latest_user_turn must stay <= tailRows, or rows below workStart go missing.
                  LIMIT CASE
                    WHEN ${window.rowLimit} = 0 THEN 0
                    WHEN ${longTurn ? 1 : 0} = 1 THEN ${window.rowLimit}
                    WHEN (SELECT row_count FROM latest_user_turn)
                      BETWEEN 1 AND ${THREAD_HISTORY_PAGE_POLICY.maxTurnItems}
                      THEN ${THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT}
                    ELSE ${window.rowLimit}
                  END
                ), retained AS MATERIALIZED (
                  SELECT item_rowid, ordinal, turn_item_id FROM selected
                  UNION
                  SELECT request.rowid AS item_rowid, request.ordinal, request.turn_item_id
                  FROM orchestration_v2_projection_turn_items AS request
                  WHERE request.run_id IN (
                      SELECT run_id FROM selected
                      WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
                    )
                    AND request.type = 'run_interrupt_request' AND request.status <> 'cancelled'
                  UNION
                  SELECT latest.item_rowid, latest.ordinal, latest.turn_item_id
                  FROM (
                    SELECT rowid AS item_rowid, ordinal, turn_item_id
                    FROM orchestration_v2_projection_turn_items
                    WHERE thread_id = ${threadId}
                      AND ${window.anchorItemId ?? null} IS NULL
                      AND ${window.requiredRunId ?? null} IS NULL
                    ORDER BY ordinal DESC, turn_item_id DESC
                    LIMIT 1
                  ) AS latest
                  ORDER BY ordinal ASC, turn_item_id ASC
                )
              `;
    return { query, turnDeferredWorkByAnchorId };
  });
  return retainedWindowRows;
}

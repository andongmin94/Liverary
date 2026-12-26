import { stepAttemptId } from "./projectionPayloads.ts";
import { type DeferredWorkGroup } from "./threadHistoryPaging.ts";
import { TurnItemId, type ThreadId, type OrchestrationV2TurnItem } from "@liverary/contracts";
import { TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS } from "@liverary/shared/turnFoldReplies";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { JAVASCRIPT_TRIM_WHITESPACE } from "./deferredCommandMessage.ts";
import { ProjectionStoreReadError } from "./ProjectionStoreErrors.ts";
import { encodeIdList, encodeTimelineSources } from "./projectionPayloads.ts";
import type { IndexedTimelineRow, TimelineIndexItem } from "./projectionTimeline.ts";
import {
  DEFERRED_WORK_ITEM_TYPES,
  encodeThreadHistoryCursor,
  planDeferredWorkGroups,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  type TurnFoldCandidateRun,
} from "./threadHistoryPaging.ts";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

const assistantPhase = (value: string | null): AssistantMessagePhase | undefined =>
  value === "commentary" || value === "partial_answer" || value === "final_answer"
    ? value
    : undefined;

type TurnFoldWorkDetails = {
  readonly toolName: string | null;
  readonly isWorkspacePreparation: boolean;
};

const turnFoldWorkDetails = (
  type: OrchestrationV2TurnItem["type"],
  id: string,
  workDetailsById: ReadonlyMap<string, TurnFoldWorkDetails>,
) => {
  if (type !== "dynamic_tool" && type !== "command_execution") return undefined;
  const details = workDetailsById.get(id);
  if (details === undefined) return { workDetailsUnread: true };
  return {
    ...(details.toolName === null ? {} : { toolName: details.toolName }),
    ...(details.isWorkspacePreparation ? { isWorkspacePreparation: true } : {}),
  };
};

type TurnFoldItemMeta = {
  readonly text?: string;
  readonly phase?: AssistantMessagePhase;
  readonly delivery?: "async";
  readonly streaming?: boolean;
  readonly hasAttachments?: boolean;
  readonly hasQuestionAnswer?: boolean;
  readonly isWorkspacePreparation?: boolean;
  readonly isWorkflowSubagent?: boolean;
};

export function makeProjectionTurnFolds(sql: SqlClient.SqlClient) {
  const loadTurnFoldWorkDetails = Effect.fnUntraced(function* (
    threadId: ThreadId,
    unreadItemIds: ReadonlySet<string>,
    workDetailsById: Map<string, TurnFoldWorkDetails>,
  ) {
    const detailRows = yield* sql<{
      readonly turn_item_id: string;
      readonly tool_name: string | null;
      readonly is_workspace_preparation: number | null;
    }>`
    SELECT item.turn_item_id,
      CASE WHEN item.type = 'dynamic_tool' AND json_valid(item.payload_json) THEN json_extract(item.payload_json, '$.toolName') END AS tool_name,
      CASE WHEN item.type = 'command_execution' AND json_valid(item.payload_json) THEN json_extract(item.payload_json, '$.input') = 'Preparing workspace' END AS is_workspace_preparation
    FROM json_each(${encodeIdList([...unreadItemIds])}) AS wanted
    -- By key only: through a thread index this reads every payload of the thread.
    CROSS JOIN orchestration_v2_projection_turn_items AS item
      ON item.turn_item_id = wanted.value AND +item.thread_id = ${threadId}
  `;
    for (const id of unreadItemIds) {
      workDetailsById.set(id, { toolName: null, isWorkspacePreparation: false });
    }
    for (const row of detailRows) {
      workDetailsById.set(row.turn_item_id, {
        toolName: row.tool_name,
        isWorkspacePreparation: row.is_workspace_preparation === 1,
      });
    }
  });

  const assistantHasAttachmentsSql = (itemAlias: Statement.Fragment) => sql`
      CASE WHEN ${itemAlias}.type = 'assistant_message' AND (
        (json_type(${itemAlias}.payload_json, '$.attachments') = 'array'
          AND json_array_length(${itemAlias}.payload_json, '$.attachments') > 0)
        OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages AS msg
          WHERE msg.message_id = json_extract(${itemAlias}.payload_json, '$.messageId')
            AND msg.thread_id = ${itemAlias}.thread_id
            AND json_type(msg.payload_json, '$.attachments') = 'array'
            AND json_array_length(msg.payload_json, '$.attachments') > 0
        )
      ) THEN 1 ELSE 0 END
    `;

  const isWorkflowSubagentSql = (itemAlias: Statement.Fragment) => sql`
      CASE WHEN ${itemAlias}.type = 'subagent' AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_subagents AS sub
        WHERE sub.subagent_id = json_extract(${itemAlias}.payload_json, '$.subagentId')
          AND sub.thread_id = ${itemAlias}.thread_id
          AND json_extract(sub.payload_json, '$.workflow') IS NOT NULL
      ) THEN 1 ELSE 0 END
    `;

  const readLatestStartedRunId = (threadId: ThreadId) =>
    sql<{ readonly run_id: string }>`
        SELECT run_id FROM orchestration_v2_projection_runs
        WHERE thread_id = ${threadId}
          AND status <> 'rolled_back'
          AND json_extract(payload_json, '$.startedAt') IS NOT NULL
        ORDER BY ordinal DESC LIMIT 1
      `.pipe(Effect.map((rows) => rows[0]?.run_id ?? null));

  const TURN_FOLD_LONG_TEXT_SENTINEL = "x".repeat(TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS);
  const boundAssistantFoldTextSql = (rawExpr: Statement.Fragment) => sql`
      CASE
        WHEN ${rawExpr} IS NULL THEN NULL
        WHEN ${rawExpr} = '' THEN ''
        WHEN length(${rawExpr}) <= ${TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS} THEN ${rawExpr}
        WHEN trim(${rawExpr}, ${JAVASCRIPT_TRIM_WHITESPACE}) = '' THEN ' '
        WHEN length(trim(${rawExpr}, ${JAVASCRIPT_TRIM_WHITESPACE})) <= ${TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS}
          THEN trim(${rawExpr}, ${JAVASCRIPT_TRIM_WHITESPACE})
        ELSE ${TURN_FOLD_LONG_TEXT_SENTINEL}
      END
    `;
  const readWindowFolds = Effect.fn("ProjectionStore.readWindowFolds")(function* (
    threadId: ThreadId,
    anchorItemId: TurnItemId | undefined,
    eligible: Statement.Fragment,
    planTurns: boolean,
    canFold: boolean,
    boundedRuns: boolean,
    workStart: number,
    runHasItemsSince: (start: Statement.Fragment) => Statement.Fragment,
    runsSince: (start: Statement.Fragment) => Statement.Fragment,
  ) {
    const turnOmittedItemIds: string[] = [];
    const turnDeferredWorkByAnchorId = new Map<
      string,
      NonNullable<OrchestrationV2TurnItem["deferredWork"]>
    >();
    let needsWorkFold = canFold;
    if (planTurns) {
      const candidateRuns = yield* sql<{ readonly run_id: string; readonly completed: number }>`
          ${eligible}, candidate_runs AS (
            SELECT counts.run_key AS run_id
            FROM orchestration_v2_projection_turn_item_counts AS counts
            WHERE counts.thread_id = ${threadId} AND counts.run_key <> ''
              AND counts.item_count > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
              AND ${
                boundedRuns
                  ? runHasItemsSince(sql`${workStart}`)
                  : sql`counts.run_key IN (${runsSince(sql`${workStart}`)})`
              }
          )
          SELECT candidate.run_id, run.status IS 'completed' AS completed
          FROM candidate_runs AS candidate
          LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = candidate.run_id
          WHERE (run.status = 'completed' OR EXISTS (
              SELECT 1 FROM orchestration_v2_projection_run_attempts
              WHERE run_id = candidate.run_id AND status = 'superseded'
            ))
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items AS anchor
                -- The type index scans other runs again for each candidate.
                INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
              WHERE anchor.thread_id = ${threadId}
                AND anchor.run_id = candidate.run_id
                AND anchor.status = 'completed'
                AND anchor.inline_work_output = 0
                AND anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
            )
        `;
      // Only superseded attempts in unfinished runs still need SQL grouping.
      const completedRunIds = candidateRuns
        .filter((row) => row.completed === 1)
        .map((row) => row.run_id);
      needsWorkFold = completedRunIds.length !== candidateRuns.length;
      if (completedRunIds.length > 0) {
        const [latestStartedRunId, anchorCutoffRows, runMetaRows] = yield* Effect.all([
          readLatestStartedRunId(threadId),
          anchorItemId === undefined
            ? Effect.succeed([] as ReadonlyArray<{ readonly ordinal: number }>)
            : sql<{ readonly ordinal: number }>`
                  SELECT ordinal FROM orchestration_v2_projection_turn_items
                  WHERE thread_id = ${threadId}
                    AND turn_item_id = ${anchorItemId}
                  LIMIT 1
                `,
          // Classify against full-run metadata (no anchor cutoff) so anchored snapshots
          // and fold expansions agree on which replies are retained vs deferred.
          sql<{
            readonly turn_item_id: string;
            readonly run_id: string;
            readonly parent_item_id: string | null;
            readonly type: OrchestrationV2TurnItem["type"];
            readonly status: OrchestrationV2TurnItem["status"];
            readonly ordinal: number;
            readonly persistent_output: number;
            readonly attempt_id: string | null;
            readonly attempt_status: string | null;
            readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
            readonly assistant_text: string | null;
            readonly assistant_phase: string | null;
            readonly assistant_delivery: string | null;
            readonly assistant_streaming: number | null;
            readonly assistant_has_attachments: number;
            readonly is_workflow_subagent: number;
            readonly has_question_answer: number;
          }>`
              SELECT
                base.turn_item_id, base.run_id, base.parent_item_id, base.type, base.status,
                base.ordinal, base.persistent_output, base.attempt_id, base.attempt_status,
                base.input_intent,
                ${boundAssistantFoldTextSql(sql`base.assistant_raw_text`)} AS assistant_text,
                base.assistant_phase, base.assistant_delivery, base.assistant_streaming,
                base.assistant_has_attachments, base.is_workflow_subagent,
                base.has_question_answer
              FROM (
                SELECT item.turn_item_id, item.run_id, item.parent_item_id, item.type, item.status,
                  item.ordinal, item.inline_work_output AS persistent_output,
                  attempt.attempt_id, attempt.status AS attempt_status,
                  CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.text') END AS assistant_raw_text,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.phase') END AS assistant_phase,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.delivery') END AS assistant_delivery,
                  CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.streaming') END AS assistant_streaming,
                  ${assistantHasAttachmentsSql(sql`item`)} AS assistant_has_attachments,
                  ${isWorkflowSubagentSql(sql`item`)} AS is_workflow_subagent,
                  -- Work rows come from the fold index alone, so their tool output stays on disk.
                  -- Planning reads tool details only for the few rows it asks for below.
                  CASE WHEN item.type = 'user_input_request' AND json_type(item.payload_json, '$.questionAnswer') IS NOT NULL THEN 1 ELSE 0 END AS has_question_answer
                FROM json_each(${encodeIdList(completedRunIds)}) AS wanted
                CROSS JOIN orchestration_v2_projection_turn_items AS item
                  INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
                  ON item.run_id = wanted.value AND +item.thread_id = ${threadId}
                    AND item.inline_work_output >= 0
                LEFT JOIN orchestration_v2_projection_nodes AS node
                  -- Through the primary key, each item would read its node's row for one column.
                  INDEXED BY orchestration_v2_projection_nodes_root_idx
                  ON node.node_id = item.node_id AND node.root_node_id IS NOT NULL
                LEFT JOIN orchestration_v2_projection_run_attempts AS attempt
                  ON attempt.attempt_id = (${stepAttemptId(sql)})
                WHERE NOT (
                  item.type = 'run_interrupt_result'
                  AND attempt.status = 'superseded'
                  AND NOT EXISTS (
                    SELECT 1 FROM orchestration_v2_projection_turn_items AS request
                    WHERE request.thread_id = item.thread_id
                      AND request.run_id = item.run_id
                      AND request.type = 'run_interrupt_request'
                      AND request.status <> 'cancelled'
                  )
                )
              ) AS base
              ORDER BY base.ordinal ASC, base.turn_item_id ASC
            `,
        ]);
        const anchorCutoffOrdinal = anchorCutoffRows[0]?.ordinal;
        const runMetaByRunId = new Map<string, Array<(typeof runMetaRows)[number]>>();
        for (const row of runMetaRows) {
          const list = runMetaByRunId.get(row.run_id);
          if (list) list.push(row);
          else runMetaByRunId.set(row.run_id, [row]);
        }
        // Tool names and workspace preparation live in the payload with the tool output. The
        // fold rules consult them for few rows (before a steer, an answer, or a short last
        // reply), so plan with them unread and read only the rows the rules ask for.
        const workDetailsById = new Map<string, TurnFoldWorkDetails>();
        const toPlanRows = (runId: string, metaRows: ReadonlyArray<(typeof runMetaRows)[number]>) =>
          metaRows.map((row, position) => {
            const phase = assistantPhase(row.assistant_phase);
            return {
              position,
              visibility: "local" as const,
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make(row.turn_item_id),
              item: {
                id: row.turn_item_id,
                type: row.type,
                runId,
                status: row.status,
                parentItemId: row.parent_item_id,
                ordinal: row.ordinal,
                runStatus: "completed",
                attemptId: row.attempt_id,
                attemptStatus: row.attempt_status,
                persistentOutput: row.persistent_output === 1,
                ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
                ...(row.assistant_text === null ? {} : { text: row.assistant_text }),
                ...(phase === undefined ? {} : { phase }),
                ...(row.assistant_delivery === "async" ? { delivery: "async" as const } : {}),
                ...(row.assistant_streaming === null
                  ? {}
                  : { streaming: row.assistant_streaming === 1 }),
                ...(row.assistant_has_attachments === 1 ? { hasAttachments: true } : {}),
                ...(row.is_workflow_subagent === 1 ? { isWorkflowSubagent: true } : {}),
                ...(row.has_question_answer === 1 ? { hasQuestionAnswer: true } : {}),
                ...turnFoldWorkDetails(row.type, row.turn_item_id, workDetailsById),
              },
            };
          });
        const plannedByRunId = new Map<
          string,
          ReadonlyArray<DeferredWorkGroup<ReturnType<typeof toPlanRows>[number]>>
        >();
        let runsToPlan = [...runMetaByRunId.keys()];
        while (runsToPlan.length > 0) {
          const unreadItemIds = new Set<string>();
          const replan = new Set<string>();
          for (const runId of runsToPlan) {
            plannedByRunId.set(
              runId,
              planDeferredWorkGroups(toPlanRows(runId, runMetaByRunId.get(runId)!), {
                mode: "turn",
                latestStartedRunId,
                onUnreadWorkRow: (row) => {
                  unreadItemIds.add(row.sourceItemId);
                  replan.add(runId);
                },
              }),
            );
          }
          if (unreadItemIds.size > 0) {
            yield* loadTurnFoldWorkDetails(threadId, unreadItemIds, workDetailsById);
          }
          runsToPlan = [...replan];
        }
        for (const planned of plannedByRunId.values()) {
          for (const group of planned) {
            const visibleRows =
              anchorCutoffOrdinal === undefined
                ? group.rows
                : group.rows.filter((row) => row.item.ordinal <= anchorCutoffOrdinal);
            if (
              visibleRows.length <= THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT ||
              visibleRows[0] !== group.anchor
            ) {
              continue;
            }
            const anchor = visibleRows[0]!;
            const last = visibleRows.at(-1)!;
            for (const deferredRow of visibleRows.slice(1)) {
              turnOmittedItemIds.push(deferredRow.sourceItemId);
            }
            const groupDeferredTurn = visibleRows.some(
              (row) =>
                row.item.type === "assistant_message" ||
                row.item.type === "subagent" ||
                row.item.type === "checkpoint",
            );
            const groupDeferredSubagents = visibleRows
              .slice(1)
              .some((row) => row.item.type === "subagent");
            const groupHasDeferredTurnContent = visibleRows
              .slice(1)
              .some((row) => row.item.type === "assistant_message" || row.item.type === "subagent");
            turnDeferredWorkByAnchorId.set(String(anchor.sourceItemId), {
              cursor: encodeThreadHistoryCursor({
                snapshotSequence: 0,
                sourceThreadId: threadId,
                sourceItemId: last.sourceItemId,
                position: last.item.ordinal,
                inclusive: true,
                ...(groupDeferredTurn
                  ? { deferredTurn: true, deferredSubagents: groupDeferredSubagents }
                  : {}),
              }),
              itemCount: visibleRows.length,
              lastOrdinal: last.item.ordinal,
              ...(groupHasDeferredTurnContent ? { deferredTurn: true as const } : {}),
            });
          }
        }
      }
    }

    return { turnOmittedItemIds, turnDeferredWorkByAnchorId, needsWorkFold };
  });
  /**
   * Loads bounded turn-fold reply classification metadata for only the completed runs selected
   * for fold planning, keeping assistant text bodies out of the timeline index and its cache.
   */
  const readTurnFoldItemMeta = Effect.fn("ProjectionStore.readTurnFoldItemMeta")(
    function* (threadId: ThreadId, runs: ReadonlyArray<TurnFoldCandidateRun>) {
      if (runs.length === 0) return new Map<string, ReadonlyMap<string, TurnFoldItemMeta>>();
      const encodedRuns = yield* encodeTimelineSources(
        runs.map((run) => ({ threadId: String(run.sourceThreadId), id: run.runId })),
      );
      const rows = yield* sql<{
        readonly thread_id: string;
        readonly run_id: string;
        readonly turn_item_id: string;
        readonly assistant_text: string | null;
        readonly assistant_phase: string | null;
        readonly assistant_delivery: string | null;
        readonly assistant_streaming: number | null;
        readonly assistant_has_attachments: number;
        readonly is_workflow_subagent: number;
        readonly has_question_answer: number;
        readonly is_workspace_preparation: number;
      }>`
        SELECT
          base.thread_id,
          base.run_id,
          base.turn_item_id,
          ${boundAssistantFoldTextSql(sql`base.assistant_raw_text`)} AS assistant_text,
          base.assistant_phase,
          base.assistant_delivery,
          base.assistant_streaming,
          base.assistant_has_attachments,
          base.is_workflow_subagent,
          base.has_question_answer
        FROM (
          SELECT
            item.thread_id,
            item.run_id,
            item.turn_item_id,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.text') END AS assistant_raw_text,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.phase') END AS assistant_phase,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.delivery') END AS assistant_delivery,
            CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.streaming') END AS assistant_streaming,
            ${assistantHasAttachmentsSql(sql`item`)} AS assistant_has_attachments,
            ${isWorkflowSubagentSql(sql`item`)} AS is_workflow_subagent,
            CASE WHEN item.type = 'user_input_request' AND json_type(item.payload_json, '$.questionAnswer') IS NOT NULL THEN 1 ELSE 0 END AS has_question_answer
          FROM json_each(${encodedRuns}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_fold_run_idx
            ON item.run_id = json_extract(wanted.value, '$.id')
              AND +item.thread_id = json_extract(wanted.value, '$.threadId')
              AND item.inline_work_output >= 0
          WHERE item.type IN ('assistant_message', 'subagent', 'user_input_request')
        ) AS base
      `;
      const metaByRunKey = new Map<string, Map<string, TurnFoldItemMeta>>();
      for (const run of runs) metaByRunKey.set(run.key, new Map());
      for (const row of rows) {
        const runMap = metaByRunKey.get(`${row.thread_id}:${row.run_id}`);
        if (runMap === undefined) continue;
        const phase = assistantPhase(row.assistant_phase);
        runMap.set(`${row.thread_id}:${row.turn_item_id}`, {
          ...(row.assistant_text === null ? {} : { text: row.assistant_text }),
          ...(phase === undefined ? {} : { phase }),
          ...(row.assistant_delivery === "async" ? { delivery: "async" as const } : {}),
          ...(row.assistant_streaming === null ? {} : { streaming: row.assistant_streaming === 1 }),
          ...(row.assistant_has_attachments === 1 ? { hasAttachments: true } : {}),
          ...(row.is_workflow_subagent === 1 ? { isWorkflowSubagent: true } : {}),
          ...(row.has_question_answer === 1 ? { hasQuestionAnswer: true } : {}),
        });
      }
      return metaByRunKey;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );
  function makeTurnFoldHydrator(threadId: ThreadId) {
    const workDetailsById = new Map<string, TurnFoldWorkDetails>();
    const loadedTurnFoldMetaByRun = new Map<string, ReadonlyMap<string, TurnFoldItemMeta>>();
    return Effect.fn("ProjectionStore.hydrateTurnFoldRuns")(function* (
      indexed: ReadonlyArray<IndexedTimelineRow>,
      runs: ReadonlyArray<TurnFoldCandidateRun>,
    ) {
      if (runs.length === 0) return indexed;
      const missing = runs.filter((run) => !loadedTurnFoldMetaByRun.has(run.key));
      if (missing.length > 0) {
        const loaded = yield* readTurnFoldItemMeta(threadId, missing);
        for (const [key, map] of loaded) loadedTurnFoldMetaByRun.set(key, map);
      }
      const activeRunKeys = new Set(runs.map((run) => run.key));
      // A fold can skip a tool and expose another one. Keep details across growing
      // windows of this request, without adding them to the shared timeline index.
      const planning = [...indexed];
      const candidates: number[] = [];
      for (const [index, row] of indexed.entries()) {
        if (row.item.runId === null) continue;
        const runKey = `${row.sourceThreadId}:${row.item.runId}`;
        if (!activeRunKeys.has(runKey)) continue;
        candidates.push(index);
        const meta = loadedTurnFoldMetaByRun
          .get(runKey)
          ?.get(`${row.sourceThreadId}:${row.sourceItemId}`);
        if (meta !== undefined) planning[index] = { ...row, item: { ...row.item, ...meta } };
      }
      while (true) {
        const rows = candidates.map((index) => {
          const row = indexed[index]!;
          const details = turnFoldWorkDetails(row.item.type, row.sourceItemId, workDetailsById);
          if (details !== undefined)
            planning[index] = { ...row, item: { ...row.item, ...details } };
          return planning[index]!;
        });
        const unread = new Map<ThreadId, Set<string>>();
        planDeferredWorkGroups(rows, {
          mode: "turn",
          onUnreadWorkRow: ({ sourceThreadId, sourceItemId }) => {
            const ids = unread.get(sourceThreadId);
            if (ids) ids.add(sourceItemId);
            else unread.set(sourceThreadId, new Set([sourceItemId]));
          },
        });
        if (unread.size === 0) return planning;
        for (const [source, ids] of unread) {
          yield* loadTurnFoldWorkDetails(source, ids, workDetailsById).pipe(
            Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
          );
        }
      }
    });
  }

  return { readWindowFolds, readLatestStartedRunId, makeTurnFoldHydrator };
}

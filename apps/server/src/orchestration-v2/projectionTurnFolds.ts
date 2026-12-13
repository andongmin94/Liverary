import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT,
  TurnItemId,
  type ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS } from "@t3tools/shared/turnFoldReplies";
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

const TURN_FOLD_LONG_TEXT_SENTINEL = "x".repeat(TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS);

interface FoldRow {
  readonly assistant_text: string | null;
  readonly assistant_phase: string | null;
  readonly assistant_delivery: string | null;
  readonly assistant_streaming: number | null;
  readonly assistant_has_attachments: number;
  readonly is_workflow_subagent: number;
  readonly tool_name: string | null;
  readonly has_question_answer: number;
  readonly is_workspace_preparation: number;
}

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

const assistantPhase = (value: string | null): AssistantMessagePhase | undefined =>
  value === "commentary" || value === "partial_answer" || value === "final_answer"
    ? value
    : undefined;

type TurnFoldItemMeta = {
  readonly text?: string;
  readonly phase?: AssistantMessagePhase;
  readonly delivery?: "async";
  readonly streaming?: boolean;
  readonly hasAttachments?: boolean;
  readonly toolName?: string | null;
  readonly hasQuestionAnswer?: boolean;
  readonly isWorkspacePreparation?: boolean;
  readonly isWorkflowSubagent?: boolean;
};

function foldMetadata(row: FoldRow): TurnFoldItemMeta {
  const phase = assistantPhase(row.assistant_phase);
  return {
    ...(row.assistant_text === null ? {} : { text: row.assistant_text }),
    ...(phase === undefined ? {} : { phase }),
    ...(row.assistant_delivery === "async" ? { delivery: "async" as const } : {}),
    ...(row.assistant_streaming === null ? {} : { streaming: row.assistant_streaming === 1 }),
    ...(row.assistant_has_attachments === 1 ? { hasAttachments: true } : {}),
    ...(row.is_workflow_subagent === 1 ? { isWorkflowSubagent: true } : {}),
    ...(row.tool_name === null ? {} : { toolName: row.tool_name }),
    ...(row.has_question_answer === 1 ? { hasQuestionAnswer: true } : {}),
    ...(row.is_workspace_preparation === 1 ? { isWorkspacePreparation: true } : {}),
  };
}

export function makeProjectionTurnFolds(sql: SqlClient.SqlClient) {
  const workspacePreparation = sql`item.type = 'command_execution' AND json_extract(item.payload_json, '$.input') = ${ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT}`;
  // Both reads classify the same fields, but only for the runs selected by each window.
  const itemColumns = sql`
    CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.text') END AS assistant_raw_text,
    CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.phase') END AS assistant_phase,
    CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.delivery') END AS assistant_delivery,
    CASE WHEN item.type = 'assistant_message' THEN json_extract(item.payload_json, '$.streaming') END AS assistant_streaming,
    CASE WHEN item.type = 'assistant_message' AND (
      (json_type(item.payload_json, '$.attachments') = 'array'
        AND json_array_length(item.payload_json, '$.attachments') > 0)
      OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages AS msg
        WHERE msg.message_id = json_extract(item.payload_json, '$.messageId')
          AND msg.thread_id = item.thread_id
          AND json_type(msg.payload_json, '$.attachments') = 'array'
          AND json_array_length(msg.payload_json, '$.attachments') > 0
      )
    ) THEN 1 ELSE 0 END AS assistant_has_attachments,
    CASE WHEN item.type = 'subagent' AND EXISTS (
      SELECT 1 FROM orchestration_v2_projection_subagents AS sub
      WHERE sub.subagent_id = json_extract(item.payload_json, '$.subagentId')
        AND sub.thread_id = item.thread_id
        AND json_extract(sub.payload_json, '$.workflow') IS NOT NULL
    ) THEN 1 ELSE 0 END AS is_workflow_subagent,
    CASE WHEN item.type = 'dynamic_tool' THEN json_extract(item.payload_json, '$.toolName') END AS tool_name,
    CASE WHEN item.type = 'user_input_request' AND json_type(item.payload_json, '$.questionAnswer') IS NOT NULL THEN 1 ELSE 0 END AS has_question_answer,
    CASE WHEN ${workspacePreparation} THEN 1 ELSE 0 END AS is_workspace_preparation
  `;
  const boundedColumns = sql`
    CASE
      WHEN base.assistant_raw_text IS NULL THEN NULL
      WHEN base.assistant_raw_text = '' THEN ''
      WHEN length(base.assistant_raw_text) <= ${TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS} THEN base.assistant_raw_text
      WHEN trim(base.assistant_raw_text, ${JAVASCRIPT_TRIM_WHITESPACE}) = '' THEN ' '
      WHEN length(trim(base.assistant_raw_text, ${JAVASCRIPT_TRIM_WHITESPACE})) <= ${TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS}
        THEN trim(base.assistant_raw_text, ${JAVASCRIPT_TRIM_WHITESPACE})
      ELSE ${TURN_FOLD_LONG_TEXT_SENTINEL}
    END AS assistant_text,
    base.assistant_phase, base.assistant_delivery, base.assistant_streaming,
    base.assistant_has_attachments, base.is_workflow_subagent,
    base.tool_name, base.has_question_answer, base.is_workspace_preparation
  `;

  const readLatestStartedRunId = (threadId: ThreadId) =>
    sql<{ readonly run_id: string }>`
      SELECT run_id FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId}
        AND status <> 'rolled_back'
        AND json_extract(payload_json, '$.startedAt') IS NOT NULL
      ORDER BY ordinal DESC LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.run_id ?? null));

  const readWindowFolds = Effect.fn("ProjectionStore.readWindowFolds")(function* (
    threadId: ThreadId,
    eligible: Statement.Fragment,
    workStart: number,
    anchorItemId: TurnItemId | undefined,
  ) {
    const candidateRuns = yield* sql<{ readonly run_id: string }>`
      ${eligible}, candidate_runs AS (
        SELECT DISTINCT run_id
        FROM eligible
        WHERE ordinal >= ${workStart}
          AND run_id IS NOT NULL
          AND run_status = 'completed'
      )
      SELECT candidate.run_id
      FROM candidate_runs AS candidate
      WHERE EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS anchor
        WHERE anchor.thread_id = ${threadId}
          AND anchor.run_id = candidate.run_id
          AND anchor.status = 'completed'
          AND anchor.inline_work_output = 0
          AND anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
      )
      AND (
        SELECT COUNT(*) FROM (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS member
          WHERE member.thread_id = ${threadId}
            AND member.run_id = candidate.run_id
          LIMIT ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT + 1}
        )
      ) > ${THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT}
    `;
    const completedRunIds = candidateRuns.map((row) => row.run_id);
    if (completedRunIds.length === 0) return undefined;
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
      sql<
        FoldRow & {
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
          readonly created_by: "user" | "agent" | "system" | null;
          readonly message_id: string | null;
        }
      >`
        SELECT
          base.turn_item_id, base.run_id, base.parent_item_id, base.type, base.status,
          base.ordinal, base.persistent_output, base.attempt_id, base.attempt_status,
          base.input_intent, base.created_by, base.message_id,
          ${boundedColumns}
        FROM (
          SELECT item.turn_item_id, item.run_id, item.parent_item_id, item.type, item.status,
            item.ordinal, item.inline_work_output AS persistent_output,
            attempt.attempt_id, attempt.status AS attempt_status,
            CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
            CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
            CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id,
            ${itemColumns}
          FROM json_each(${encodeIdList(completedRunIds)}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            ON item.run_id = wanted.value AND +item.thread_id = ${threadId}
          LEFT JOIN orchestration_v2_projection_nodes AS node ON node.node_id = item.node_id
          LEFT JOIN orchestration_v2_projection_run_attempts AS attempt ON attempt.attempt_id = (
            SELECT attempt_id FROM orchestration_v2_projection_run_attempts
            WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
            ORDER BY attempt_ordinal DESC LIMIT 1
          )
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
    const omittedIds: string[] = [];
    const byAnchorId = new Map<string, NonNullable<OrchestrationV2TurnItem["deferredWork"]>>();
    for (const [runId, metaRows] of runMetaByRunId) {
      const rows = metaRows.map((row, position) => {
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
            ...(row.created_by === null ? {} : { createdBy: row.created_by }),
            ...(row.message_id === null ? {} : { messageId: row.message_id }),
            ...foldMetadata(row),
          },
        };
      });
      const planned = planDeferredWorkGroups(rows, {
        mode: "turn",
        latestStartedRunId,
      });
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
        const anchor = group.anchor;
        const last = visibleRows.at(-1)!;
        const deferred = visibleRows.slice(1);
        for (const row of deferred) omittedIds.push(String(row.sourceItemId));
        const groupDeferredTurn = visibleRows.some(
          (row) =>
            row.item.type === "assistant_message" ||
            row.item.type === "subagent" ||
            row.item.type === "checkpoint",
        );
        const groupDeferredSubagents = deferred.some((row) => row.item.type === "subagent");
        const groupHasDeferredTurnContent =
          groupDeferredSubagents || deferred.some((row) => row.item.type === "assistant_message");
        byAnchorId.set(String(anchor.sourceItemId), {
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
    return { omittedIds, byAnchorId };
  });

  // Only the selected runs need reply text. The full timeline cache never retains it.
  const readTurnFoldItemMeta = Effect.fn("ProjectionStore.readTurnFoldItemMeta")(
    function* (threadId: ThreadId, runs: ReadonlyArray<TurnFoldCandidateRun>) {
      const encodedRuns = yield* encodeTimelineSources(
        runs.map((run) => ({ threadId: String(run.sourceThreadId), id: run.runId })),
      );
      const rows = yield* sql<
        FoldRow & {
          readonly thread_id: string;
          readonly run_id: string;
          readonly turn_item_id: string;
        }
      >`
      SELECT
        base.thread_id,
        base.run_id,
        base.turn_item_id,
        ${boundedColumns}
      FROM (
        SELECT
          item.thread_id,
          item.run_id,
          item.turn_item_id,
          ${itemColumns}
        FROM json_each(${encodedRuns}) AS wanted
        CROSS JOIN orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.run_id = json_extract(wanted.value, '$.id')
        WHERE item.type IN ('assistant_message', 'subagent', 'dynamic_tool', 'user_input_request')
          OR (${workspacePreparation})
      ) AS base
    `;
      const metaByRunKey = new Map<string, Map<string, TurnFoldItemMeta>>();
      for (const run of runs) metaByRunKey.set(run.key, new Map());
      for (const row of rows) {
        const runMap = metaByRunKey.get(`${row.thread_id}:${row.run_id}`);
        if (runMap === undefined) continue;
        runMap.set(`${row.thread_id}:${row.turn_item_id}`, foldMetadata(row));
      }
      return metaByRunKey;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause }))),
  );

  function makeTurnFoldHydrator(threadId: ThreadId) {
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
      return indexed.map(
        (
          row,
        ): IndexedTimelineRow & {
          readonly item: TimelineIndexItem & TurnFoldItemMeta;
        } => {
          if (row.item.runId === null) return row;
          const runKey = `${row.sourceThreadId}:${row.item.runId}`;
          if (!activeRunKeys.has(runKey)) return row;
          const meta = loadedTurnFoldMetaByRun
            .get(runKey)
            ?.get(`${row.sourceThreadId}:${row.sourceItemId}`);
          return meta === undefined ? row : { ...row, item: { ...row.item, ...meta } };
        },
      );
    });
  }

  return { readWindowFolds, readLatestStartedRunId, makeTurnFoldHydrator };
}

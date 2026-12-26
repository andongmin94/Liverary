import type { OrchestrationV2Run, OrchestrationV2RunAttempt } from "@liverary/contracts";
import * as Schema from "effect/Schema";
export const encodeRowIdList = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Number)),
);
// Bucket sizes must match the `>> 10` / `>> 26` trigger shifts in 163_TimelineHistoryReadIndexes.ts.
const ORDINAL_FINE_BUCKET_SIZE = 1024;
const ORDINAL_FINE_BUCKETS_PER_COARSE = 65_536;
import {
  MessageId,
  NodeId,
  RunId,
  TurnItemId,
  type ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts";
import { createOrchestrationV2TurnItemVisibility } from "@liverary/shared/orchestrationV2Timeline";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import type { ProjectionRecords, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import {
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
  type ProjectionStoreV2Error,
} from "./ProjectionStoreErrors.ts";
import { activeLocalTurnItems } from "./projectionEvents.ts";
import { encodeIdList } from "./projectionPayloads.ts";

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);
const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);
export type TimelineIndexItem = Pick<
  OrchestrationV2TurnItem,
  "id" | "threadId" | "runId" | "nodeId" | "parentItemId" | "type" | "status" | "ordinal"
> & {
  readonly rowid?: number;
  readonly inputIntent?: Extract<OrchestrationV2TurnItem, { type: "user_message" }>["inputIntent"];
  readonly createdBy?: "user" | "agent" | "system";
  readonly messageId?: MessageId;
  readonly runStatus?: string | undefined;
  readonly attemptId?: string | null;
  readonly attemptStatus?: string | null;
  readonly persistentOutput?: boolean;
  readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
};
export type TimelineIndexRow = {
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly item: TimelineIndexItem;
  readonly synthetic?: OrchestrationV2TurnItem;
};
export type IndexedTimelineRow = TimelineIndexRow & {
  readonly position: number;
  readonly canonicalPosition: number;
};
type TimelineIndexRun = Pick<OrchestrationV2Run, "id" | "status" | "ordinal"> & {
  /** Read only for cancelled and rolled-back runs, whose visibility depends on it. */
  readonly startedAt: string | null;
};
type TimelineIndexAttempt = Pick<
  OrchestrationV2RunAttempt,
  "id" | "runId" | "rootNodeId" | "attemptOrdinal" | "status"
>;
type TimelineIndex = {
  readonly records: Pick<OrchestrationV2ThreadProjection, "thread"> & {
    readonly runs: ReadonlyArray<TimelineIndexRun>;
    readonly attempts: ReadonlyArray<TimelineIndexAttempt>;
  };
  /** The thread and every fork source the index read. */
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly local: ReadonlyArray<TimelineIndexRow>;
  readonly visible: ReadonlyArray<TimelineIndexRow>;
};

function renumberVisibleTurnItems(
  rows: ReadonlyArray<Omit<OrchestrationV2ProjectedTurnItem, "position">>,
  offset = 0,
): Array<OrchestrationV2ProjectedTurnItem> {
  return rows.map((row, position) => ({ ...row, position: position + offset }));
}

function makeForkMarkerTurnItem(input: {
  readonly targetProjection: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly sourceThreadId: ThreadId;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
}): Extract<OrchestrationV2TurnItem, { type: "fork" }> {
  const createdAt = input.targetProjection.thread.createdAt;
  return {
    id: TurnItemId.make(`turn-item:fork:${input.targetProjection.thread.id}`),
    threadId: input.targetProjection.thread.id,
    runId: null,
    nodeId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: "Forked from conversation",
    startedAt: null,
    completedAt: createdAt,
    updatedAt: createdAt,
    type: "fork",
    source: { type: "run", threadId: input.sourceThreadId, runId: input.sourceRunId },
    targetThreadId: input.targetProjection.thread.id,
  };
}

function isTurnItemAtOrBeforeRun(input: {
  readonly historyOrigin: OrchestrationV2ThreadProjection["thread"]["historyOrigin"];
  readonly itemRunId: OrchestrationV2TurnItem["runId"];
  readonly runOrdinalById: ReadonlyMap<NonNullable<OrchestrationV2TurnItem["runId"]>, number>;
  readonly sourceRunOrdinal: number;
}): boolean {
  if (input.itemRunId === null) {
    return input.historyOrigin === "v1_import";
  }
  const ordinal = input.runOrdinalById.get(input.itemRunId);
  return ordinal !== undefined && ordinal <= input.sourceRunOrdinal;
}

// Run ordinals enforce the fork cutoff; this keeps later rollbacks from hiding
// inherited history while retaining cancellation evidence for undelivered input.
function createInheritedTurnItemVisibility(
  source: Parameters<typeof createOrchestrationV2TurnItemVisibility>[0],
) {
  const cancelledRunIds = new Set(
    source.attempts
      .filter((attempt) => attempt.status === "cancelled")
      .map((attempt) => attempt.runId),
  );
  return createOrchestrationV2TurnItemVisibility({
    ...source,
    runs: source.runs.flatMap((run) =>
      run.status !== "rolled_back"
        ? [run]
        : cancelledRunIds.has(run.id)
          ? [{ ...run, status: "cancelled" as const }]
          : [],
    ),
  });
}

function forkMemberRunOrdinals(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">>,
  inheritedRunIds: ReadonlyArray<RunId>,
): Map<RunId, number> {
  const membership = new Set(inheritedRunIds);
  return new Map(runs.filter((run) => membership.has(run.id)).map((run) => [run.id, run.ordinal]));
}

function inheritedLocalItems<T extends TimelineIndexItem>(
  records: ProjectionRecords<"runs" | "attempts">,
  items: ReadonlyArray<T>,
  inheritedRunIds: ReadonlyArray<RunId>,
  sourceRunOrdinal: number,
) {
  const runOrdinalById = forkMemberRunOrdinals(records.runs, inheritedRunIds);
  const isVisible = createInheritedTurnItemVisibility({
    runs: records.runs,
    attempts: records.attempts,
    items,
  });
  return items.filter(
    (item) =>
      isVisible(item) &&
      isTurnItemAtOrBeforeRun({
        historyOrigin: records.thread.historyOrigin,
        itemRunId: item.runId,
        runOrdinalById,
        sourceRunOrdinal,
      }),
  );
}

function visibleTurnItemsThroughRun(input: {
  readonly sourceProjection: OrchestrationV2ThreadProjection;
  readonly sourceRunId: NonNullable<OrchestrationV2TurnItem["runId"]>;
  readonly inheritedRunIds: ReadonlyArray<RunId>;
}): Array<Omit<OrchestrationV2ProjectedTurnItem, "position">> {
  const sourceRun = input.sourceProjection.runs.find((run) => run.id === input.sourceRunId);
  if (sourceRun === undefined) {
    return [];
  }
  const inheritedPrefix = input.sourceProjection.visibleTurnItems
    .filter(
      (row) => row.item.threadId !== input.sourceProjection.thread.id || row.item.type === "fork",
    )
    .map((row) => ({
      visibility: "inherited" as const,
      sourceThreadId: row.sourceThreadId,
      sourceItemId: row.sourceItemId,
      item: row.item,
    }));
  const localPrefix = inheritedLocalItems(
    input.sourceProjection,
    input.sourceProjection.turnItems,
    input.inheritedRunIds,
    sourceRun.ordinal,
  ).map((item) => ({
    visibility: "inherited" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
  return [...inheritedPrefix, ...localPrefix];
}

// Side chats show only their own rows; the fork transfer carries the parent's context to the model.
export function inheritedRunFork(thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "lineage">) {
  return thread.forkedFrom?.type === "run" && thread.lineage.sideChat !== true
    ? thread.forkedFrom
    : null;
}

export function buildVisibleTurnItems(input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly sourceProjection: OrchestrationV2ThreadProjection | null;
  readonly inheritedRowCount?: number;
  readonly inheritedRunIds?: ReadonlyArray<RunId>;
}): Array<OrchestrationV2ProjectedTurnItem> {
  const forkedFrom = inheritedRunFork(input.projection.thread);
  if (
    forkedFrom === null ||
    (input.sourceProjection === null && input.inheritedRowCount === undefined)
  ) {
    return activeLocalTurnItems(input.projection);
  }

  const inherited =
    input.sourceProjection === null
      ? []
      : visibleTurnItemsThroughRun({
          sourceProjection: input.sourceProjection,
          sourceRunId: forkedFrom.runId,
          inheritedRunIds: input.inheritedRunIds ?? [],
        });
  const markerItem = makeForkMarkerTurnItem({
    targetProjection: input.projection,
    sourceThreadId: forkedFrom.threadId,
    sourceRunId: forkedFrom.runId,
  });
  const local = activeLocalTurnItems(input.projection).map((row) => ({
    visibility: "local" as const,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    item: row.item,
  }));

  return renumberVisibleTurnItems(
    [
      ...inherited,
      {
        visibility: "synthetic",
        sourceThreadId: forkedFrom.threadId,
        sourceItemId: markerItem.id,
        item: markerItem,
      },
      ...local,
    ],
    input.inheritedRowCount ?? 0,
  );
}

export const localTimelineRow = (item: TimelineIndexItem): TimelineIndexRow => ({
  sourceThreadId: item.threadId,
  sourceItemId: item.id,
  visibility: "local",
  item,
});

export function makeProjectionTimeline(
  sql: SqlClient.SqlClient,
  getThreadRecords: ProjectionStoreV2Shape["getThreadRecords"],
  getForkSourceRunIds: ProjectionStoreV2Shape["getForkSourceRunIds"],
) {
  // Least recently used first; a few cover clients scrolling side by side without pinning every thread.
  const TIMELINE_INDEX_CACHE_LIMIT = 8;
  const timelineIndexes = new Map<
    string,
    { readonly version: string; readonly index: TimelineIndex }
  >();

  const timelineIndexCacheKey = (threadId: ThreadId, includeAttempts: boolean) =>
    `${includeAttempts ? "work" : "plain"}:${threadId}`;

  type TimelineWindowBaseRow = {
    readonly rowid: number;
    readonly turn_item_id: string;
    readonly run_id: string | null;
    readonly node_id: string | null;
    readonly type: OrchestrationV2TurnItem["type"];
    readonly status: OrchestrationV2TurnItem["status"];
    readonly ordinal: number;
    readonly persistent_output: number;
  };

  /** The columns of `TimelineWindowBaseRow` in order, as `readTimelineIndex` packs them. */
  type PackedTimelineRow = readonly [
    number,
    string,
    string | null,
    string | null,
    OrchestrationV2TurnItem["type"],
    OrchestrationV2TurnItem["status"],
    number,
    number,
  ];
  const unpackTimelineRows = (json: string) =>
    (JSON.parse(json) as ReadonlyArray<PackedTimelineRow>).map((row): TimelineWindowBaseRow => ({
      rowid: row[0],
      turn_item_id: row[1],
      run_id: row[2],
      node_id: row[3],
      type: row[4],
      status: row[5],
      ordinal: row[6],
      persistent_output: row[7],
    }));

  /**
   * Enriches covering-index timeline rows with message/error fields, run status, and latest
   * attempt metadata without touching turn-item, run, node, or attempt payloads for work rows.
   * Call inside a read transaction so rowid lookups observe one snapshot; `parentItemId` is only
   * populated for failed error rows (the only reader is `threadHistoryPaging.ts`).
   */
  const hydrateTimelineIndexItems = Effect.fnUntraced(function* (
    threadId: ThreadId,
    rows: ReadonlyArray<TimelineWindowBaseRow>,
    options: {
      readonly includePersistentOutput: boolean;
      readonly preloadedRunStatuses?: ReadonlyMap<string, OrchestrationV2Run["status"]>;
      readonly preloadedAttempts?: ReadonlyArray<
        Pick<OrchestrationV2RunAttempt, "id" | "runId" | "rootNodeId" | "attemptOrdinal" | "status">
      >;
    },
  ) {
    if (rows.length === 0) return [] as Array<TimelineIndexItem>;
    const metaRowIds: Array<number> = [];
    const distinctRunIds = new Set<string>();
    for (const row of rows) {
      if (row.run_id !== null) distinctRunIds.add(row.run_id);
      if (
        row.type === "user_message" ||
        row.type === "assistant_message" ||
        (row.type === "error" && row.status === "failed")
      ) {
        metaRowIds.push(row.rowid);
      }
    }
    const runIdList = [...distinctRunIds];
    const [metaRows, runStatusRows, attemptRows] = yield* Effect.all([
      metaRowIds.length === 0
        ? Effect.succeed(
            [] as ReadonlyArray<{
              readonly rowid: number;
              readonly parent_item_id: string | null;
              readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
              readonly created_by: "user" | "agent" | "system" | null;
              readonly message_id: string | null;
            }>,
          )
        : sql<{
            readonly rowid: number;
            readonly parent_item_id: string | null;
            readonly input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
            readonly created_by: "user" | "agent" | "system" | null;
            readonly message_id: string | null;
          }>`
              SELECT
                item.rowid AS rowid,
                CASE WHEN item.type = 'error' AND item.status = 'failed' THEN item.parent_item_id END AS parent_item_id,
                CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent,
                CASE WHEN item.type = 'user_message' THEN json_extract(item.payload_json, '$.createdBy') END AS created_by,
                CASE WHEN item.type IN ('user_message', 'assistant_message') THEN json_extract(item.payload_json, '$.messageId') END AS message_id
              FROM json_each(${encodeRowIdList(metaRowIds)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                ON item.rowid = wanted.value`,
      options.preloadedRunStatuses !== undefined || runIdList.length === 0
        ? Effect.succeed(
            [] as ReadonlyArray<{
              readonly run_id: string;
              readonly status: OrchestrationV2Run["status"];
            }>,
          )
        : sql<{ readonly run_id: string; readonly status: OrchestrationV2Run["status"] }>`
              SELECT run.run_id, run.status
              FROM json_each(${encodeIdList(runIdList)}) AS wanted
              CROSS JOIN orchestration_v2_projection_runs AS run
                INDEXED BY orchestration_v2_projection_runs_run_status_idx
                ON run.run_id = wanted.value`,
      !options.includePersistentOutput ||
      options.preloadedAttempts !== undefined ||
      runIdList.length === 0
        ? Effect.succeed(
            [] as ReadonlyArray<{
              readonly run_id: string;
              readonly root_node_id: string;
              readonly attempt_ordinal: number;
              readonly attempt_id: string;
              readonly status: string;
            }>,
          )
        : sql<{
            readonly run_id: string;
            readonly root_node_id: string;
            readonly attempt_ordinal: number;
            readonly attempt_id: string;
            readonly status: string;
          }>`
              SELECT attempt.run_id, attempt.root_node_id, attempt.attempt_ordinal,
                attempt.attempt_id, attempt.status
              FROM json_each(${encodeIdList(runIdList)}) AS wanted
              CROSS JOIN orchestration_v2_projection_run_attempts AS attempt
                INDEXED BY orchestration_v2_projection_run_attempts_root_latest_idx
                ON attempt.run_id = wanted.value`,
    ]);

    const metaByRowId = new Map(metaRows.map((row) => [row.rowid, row]));
    const runStatuses =
      options.preloadedRunStatuses ?? new Map(runStatusRows.map((row) => [row.run_id, row.status]));

    type Attempt = { readonly id: string; readonly status: string; readonly ordinal: number };
    const latestAttemptByRunRoot = new Map<string, Map<string, Attempt>>();
    const latestAttemptByRun = new Map<string, Attempt>();
    const recordAttempt = (
      runId: string,
      rootNodeId: string,
      ordinal: number,
      id: string,
      status: string,
    ) => {
      let byRoot = latestAttemptByRunRoot.get(runId);
      if (byRoot === undefined) {
        byRoot = new Map();
        latestAttemptByRunRoot.set(runId, byRoot);
      }
      const attempt = { id, status, ordinal };
      if (ordinal > (byRoot.get(rootNodeId)?.ordinal ?? -1)) byRoot.set(rootNodeId, attempt);
      if (ordinal > (latestAttemptByRun.get(runId)?.ordinal ?? -1))
        latestAttemptByRun.set(runId, attempt);
    };
    if (options.includePersistentOutput) {
      if (options.preloadedAttempts !== undefined) {
        for (const attempt of options.preloadedAttempts) {
          recordAttempt(
            String(attempt.runId),
            String(attempt.rootNodeId),
            attempt.attemptOrdinal,
            String(attempt.id),
            attempt.status,
          );
        }
      } else {
        for (const attempt of attemptRows) {
          recordAttempt(
            attempt.run_id,
            attempt.root_node_id,
            attempt.attempt_ordinal,
            attempt.attempt_id,
            attempt.status,
          );
        }
      }
    }

    const nodeRootByNodeId = new Map<string, string>();
    if (options.includePersistentOutput && latestAttemptByRunRoot.size > 0) {
      const neededNodeIds = new Set<string>();
      for (const row of rows) {
        if (row.node_id !== null && row.run_id !== null && latestAttemptByRunRoot.has(row.run_id)) {
          neededNodeIds.add(row.node_id);
        }
      }
      if (neededNodeIds.size > 0) {
        // A LEFT JOIN keeps json_each outermost: a WHERE on node, or a CROSS JOIN with this
        // partial index hint, lets SQLite scan the node index instead of probing each id.
        const nodes = yield* sql<{
          readonly node_id: string | null;
          readonly root_node_id: string | null;
        }>`
            SELECT node.node_id, node.root_node_id
            FROM json_each(${encodeIdList([...neededNodeIds])}) AS wanted
            LEFT JOIN orchestration_v2_projection_nodes AS node
              INDEXED BY orchestration_v2_projection_nodes_root_idx
              ON node.node_id = wanted.value AND node.root_node_id IS NOT NULL`;
        for (const node of nodes) {
          if (node.node_id !== null && node.root_node_id !== null) {
            nodeRootByNodeId.set(node.node_id, node.root_node_id);
          }
        }
      }
    }

    return rows.map((row): TimelineIndexItem => {
      const meta = metaByRowId.get(row.rowid);
      const attempt =
        options.includePersistentOutput && row.run_id !== null && row.node_id !== null
          ? latestAttemptByRunRoot
              .get(row.run_id)
              ?.get(nodeRootByNodeId.get(row.node_id) ?? row.node_id)
          : undefined;
      return {
        id: TurnItemId.make(row.turn_item_id),
        threadId,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
        parentItemId: meta?.parent_item_id == null ? null : TurnItemId.make(meta.parent_item_id),
        rowid: row.rowid,
        type: row.type,
        status: row.status,
        ordinal: row.ordinal,
        runStatus: row.run_id === null ? undefined : runStatuses.get(row.run_id),
        attemptId: attempt?.id ?? null,
        attemptStatus: attempt?.status ?? null,
        persistentOutput: options.includePersistentOutput && row.persistent_output === 1,
        ...(meta?.input_intent == null ? {} : { inputIntent: meta.input_intent }),
        ...(meta?.created_by == null ? {} : { createdBy: meta.created_by }),
        ...(meta?.message_id == null ? {} : { messageId: MessageId.make(meta.message_id) }),
      };
    });
  });

  const readTimelineIndex: (
    threadId: ThreadId,
    seen: ReadonlySet<ThreadId>,
    includeAttempts?: boolean,
  ) => Effect.Effect<TimelineIndex, ProjectionStoreV2Error> = Effect.fn(
    "ProjectionStore.readTimelineIndex",
  )(
    function* (threadId: ThreadId, seen: ReadonlySet<ThreadId>, includeAttempts = false) {
      // Independent reads go to the worker together instead of one round trip each.
      const [{ thread }, runs, attempts, [packed]] = yield* Effect.all(
        [
          getThreadRecords(threadId, []),
          // A fork reads a rolled-back run with a cancelled attempt as cancelled, so both need startedAt.
          sql<TimelineIndexRun>`
            SELECT run_id AS id, status, ordinal,
              CASE WHEN status IN ('cancelled', 'rolled_back')
                THEN json_extract(payload_json, '$.startedAt') END AS startedAt
            FROM orchestration_v2_projection_runs
            WHERE thread_id = ${threadId}
            ORDER BY ordinal ASC`,
          sql<TimelineIndexAttempt>`
            SELECT attempt_id AS id, run_id AS runId, root_node_id AS rootNodeId,
              attempt_ordinal AS attemptOrdinal, status
            FROM orchestration_v2_projection_run_attempts
            WHERE thread_id = ${threadId}`,
          // Copying one string from the worker costs a fraction of copying a row object per item.
          // The subquery takes its order from the covering index. An ORDER BY inside the
          // aggregate would sort every packed row again.
          sql<{ readonly items: string }>`
            SELECT json_group_array(json_array(
              rowid, turn_item_id, run_id, node_id, type, status, ordinal, persistent_output
            )) AS items
            FROM (
              SELECT item.rowid AS rowid, item.turn_item_id, item.run_id, item.node_id,
                item.type, item.status, item.ordinal,
                ${includeAttempts ? sql`item.inline_work_output` : sql`0`} AS persistent_output
              FROM orchestration_v2_projection_turn_items AS item
              WHERE item.thread_id = ${threadId} AND item.inline_work_output >= 0
              ORDER BY item.ordinal ASC, item.turn_item_id ASC
            )`,
        ],
        { concurrency: "unbounded" },
      );
      const records = { thread, runs, attempts };
      const rows = unpackTimelineRows(packed?.items ?? "[]");
      const runStatuses = new Map(runs.map((run) => [String(run.id), run.status]));
      const items = yield* hydrateTimelineIndexItems(threadId, rows, {
        includePersistentOutput: includeAttempts,
        preloadedRunStatuses: runStatuses,
        preloadedAttempts: attempts,
      });
      const local: Array<TimelineIndexRow> = items.map((item) => ({
        sourceThreadId: threadId,
        sourceItemId: item.id,
        visibility: "local",
        item,
      }));
      const isVisible = createOrchestrationV2TurnItemVisibility({
        runs,
        attempts,
        items,
      });
      const visible = local.filter((row) => isVisible(row.item));
      const fork = inheritedRunFork(thread);
      if (fork === null || seen.has(fork.threadId))
        return { records, threadIds: [threadId], local, visible };
      const source = yield* readTimelineIndex(
        fork.threadId,
        new Set([...seen, threadId]),
        includeAttempts,
      );
      const sourceRun = source.records.runs.find((run) => run.id === fork.runId);
      let inherited: Array<TimelineIndexRow> = [];
      if (sourceRun !== undefined) {
        const ordinals = forkMemberRunOrdinals(
          source.records.runs,
          yield* getForkSourceRunIds(threadId),
        );
        const isInheritedVisible = createInheritedTurnItemVisibility({
          runs: source.records.runs,
          attempts: source.records.attempts,
          items: source.local.map((row) => row.item),
        });
        inherited = [
          ...source.visible.filter(
            (row) => row.item.threadId !== fork.threadId || row.item.type === "fork",
          ),
          ...source.local.filter(
            (row) =>
              isInheritedVisible(row.item) &&
              isTurnItemAtOrBeforeRun({
                historyOrigin: source.records.thread.historyOrigin,
                itemRunId: row.item.runId,
                runOrdinalById: ordinals,
                sourceRunOrdinal: sourceRun.ordinal,
              }),
          ),
        ].map((row) => ({ ...row, visibility: "inherited" }));
      }
      const marker = makeForkMarkerTurnItem({
        targetProjection: records,
        sourceThreadId: fork.threadId,
        sourceRunId: fork.runId,
      });
      return {
        records,
        threadIds: [threadId, ...source.threadIds],
        local,
        visible: [
          ...inherited,
          {
            sourceThreadId: fork.threadId,
            sourceItemId: marker.id,
            visibility: "synthetic" as const,
            item: marker,
            synthetic: marker,
          },
          ...visible,
        ],
      };
    },
    (effect, threadId, _seen) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isProjectionStoreThreadNotFoundError(cause) || isProjectionStoreReadError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId, cause }),
        ),
      ),
  );

  // Every committed projection write appends a thread event, so the newest event across the
  // index's threads identifies its snapshot; apply also drops entries for replayed writes. Step
  // retention deletes items without an event, so their count is part of the version. Call
  // inside the read transaction. Without the index hint SQLite walks every newer V2 event.
  const timelineVersion = (threadId: ThreadId, threadIds: ReadonlyArray<ThreadId>) =>
    sql<{ version: string }>`SELECT COALESCE(MAX(sequence), 0) || ':' || COALESCE((
        SELECT SUM(item_count) FROM orchestration_v2_projection_thread_item_counts
        WHERE thread_id IN ${sql.in(threadIds)}
      ), 0) AS version
        FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2
        AND aggregate_kind = 'thread' AND stream_id IN ${sql.in(threadIds)}`.pipe(
      Effect.map((rows) => rows[0]?.version ?? ""),
      Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })),
    );
  const readSnapshotTimelineIndex = Effect.fn("ProjectionStore.readSnapshotTimelineIndex")(
    function* (threadId: ThreadId, includeAttempts: boolean) {
      const key = timelineIndexCacheKey(threadId, includeAttempts);
      const cached = timelineIndexes.get(key);
      const index =
        cached !== undefined &&
        (yield* timelineVersion(threadId, cached.index.threadIds)) === cached.version
          ? cached.index
          : yield* readTimelineIndex(threadId, new Set(), includeAttempts);
      const version =
        index === cached?.index
          ? cached.version
          : yield* timelineVersion(threadId, index.threadIds);
      timelineIndexes.delete(key);
      timelineIndexes.set(key, { version, index });
      const oldest = timelineIndexes.keys().next();
      if (timelineIndexes.size > TIMELINE_INDEX_CACHE_LIMIT && oldest.done !== true)
        timelineIndexes.delete(oldest.value);
      return index;
    },
  );
  /**
   * Index columns of the thread's own turn items that `where` selects, in timeline order. The
   * same columns as `readTimelineIndex`, which reads every row and stays as it is.
   */
  const readTimelineWindow = Effect.fn("ProjectionStore.readTimelineWindow")(function* (
    threadId: ThreadId,
    includePersistentOutput: boolean,
    where: Statement.Fragment,
    limit: Statement.Fragment = sql``,
    order: "ASC" | "DESC" = "ASC",
  ) {
    const rows = yield* sql<TimelineWindowBaseRow>`
        SELECT item.rowid AS rowid, item.turn_item_id, item.run_id, item.node_id,
          item.type, item.status, item.ordinal,
          ${includePersistentOutput ? sql`item.inline_work_output` : sql`0`} AS persistent_output
        FROM orchestration_v2_projection_turn_items AS item
        WHERE item.thread_id = ${threadId} AND item.inline_work_output >= 0 ${where}
        ORDER BY item.ordinal ${sql.literal(order)}, item.turn_item_id ${sql.literal(order)} ${limit}`;
    const orderedRows = order === "DESC" ? rows.toReversed() : rows;
    return yield* hydrateTimelineIndexItems(threadId, orderedRows, {
      includePersistentOutput,
    });
  });
  const openLocalTimeline = Effect.fn("ProjectionStore.openLocalTimeline")(function* (
    threadId: ThreadId,
    includePersistentOutput = false,
    allowInherited = false,
  ) {
    // A read that only the full index can answer left it cached, and it answers faster than
    // a window. The key is the one `readSnapshotTimelineIndex` uses.
    const cached = timelineIndexes.get(timelineIndexCacheKey(threadId, includePersistentOutput));
    if (
      cached !== undefined &&
      (yield* timelineVersion(threadId, cached.index.threadIds)) === cached.version
    )
      return null;
    // Checked in SQL, so a fork loads no runs and no thread here before the full index does.
    if (!allowInherited) {
      const ownRowsOnly = yield* sql`
        SELECT 1 FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
          AND NOT (json_extract(payload_json, '$.forkedFrom.type') IS 'run'
            AND json_extract(payload_json, '$.lineage.sideChat') IS NOT 1)`;
      if (ownRowsOnly.length === 0) return null;
    }
    const records = yield* getThreadRecords(threadId, []);
    const inheritsHistory = inheritedRunFork(records.thread) !== null;
    if (inheritsHistory && !allowInherited) return null;
    // Only these runs and attempts can hide rows, and their columns are all visibility reads.
    const [hidingRuns, superseded] = yield* Effect.all([
      sql<{ id: RunId; status: OrchestrationV2Run["status"] }>`
          SELECT run_id AS id, status FROM orchestration_v2_projection_runs
            INDEXED BY orchestration_v2_projection_runs_hidden_items_idx
          WHERE thread_id = ${threadId} AND status IN ('rolled_back', 'queued', 'cancelled')
            AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NULL)`,
      sql<{ runId: RunId; rootNodeId: NodeId; status: "superseded" }>`
          SELECT run_id AS runId, root_node_id AS rootNodeId, status
          FROM orchestration_v2_projection_run_attempts
          WHERE thread_id = ${threadId} AND status = 'superseded'`,
    ]);
    const stopRequests =
      superseded.length === 0
        ? []
        : yield* sql<{ run_id: string | null }>`
              SELECT DISTINCT run_id FROM orchestration_v2_projection_turn_items
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request' AND status <> 'cancelled'`;
    const isVisible = createOrchestrationV2TurnItemVisibility({
      runs: hidingRuns,
      attempts: superseded,
      items: stopRequests.map((row) => ({
        type: "run_interrupt_request" as const,
        runId: row.run_id === null ? null : RunId.make(row.run_id),
        nodeId: null,
      })),
    });
    // Only these runs can hide rows: every row of a rolled-back run, the queued turn of a
    // queued run or a cancelled one that never started, and the stop result of a replaced attempt.
    // So the hidden rows are found without reading the thread.
    const stoppedRuns = new Set(stopRequests.map((row) => row.run_id));
    const runsWithStatus = (...statuses: ReadonlyArray<OrchestrationV2Run["status"]>) =>
      hidingRuns.flatMap((run) => (statuses.includes(run.status) ? [String(run.id)] : []));
    const rolledBack = runsWithStatus("rolled_back");
    const heldInput = runsWithStatus("queued", "cancelled");
    const steered = [...new Set(superseded.map((attempt) => String(attempt.runId)))].filter(
      (runId) => !stoppedRuns.has(runId) && !rolledBack.includes(runId),
    );
    type HiddenCandidate = {
      turn_item_id: string;
      run_id: string;
      node_id: string | null;
      type: OrchestrationV2TurnItem["type"];
      ordinal: number;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]> | null;
    };
    const candidateColumns = sql`item.turn_item_id, item.run_id, item.node_id, item.type,
        item.ordinal, CASE WHEN item.type = 'user_message'
          THEN json_extract(item.payload_json, '$.inputIntent') END AS input_intent`;
    const [rolledBackRows, conversationRows] = yield* Effect.all([
      rolledBack.length === 0
        ? Effect.succeed([])
        : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM json_each(${encodeIdList(rolledBack)}) AS wanted
              CROSS JOIN orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
                ON item.thread_id = ${threadId} AND item.run_id = wanted.value`,
      heldInput.length + steered.length === 0
        ? Effect.succeed([])
        : sql<HiddenCandidate>`
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_queued_input_idx
              WHERE item.thread_id = ${threadId}
                AND item.type = 'user_message' AND json_valid(item.payload_json)
                AND json_extract(item.payload_json, '$.inputIntent') = 'queued_turn'
                AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(heldInput)}))
              UNION ALL
              SELECT ${candidateColumns}
              FROM orchestration_v2_projection_turn_items AS item
                INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
              WHERE item.thread_id = ${threadId} AND item.type = 'run_interrupt_result'
                AND item.run_id IN (SELECT value FROM json_each(${encodeIdList(steered)}))`,
    ]);
    const hidden = [...rolledBackRows, ...conversationRows].filter(
      (row) =>
        !isVisible({
          type: row.type,
          runId: RunId.make(row.run_id),
          nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
          ...(row.input_intent === null ? {} : { inputIntent: row.input_intent }),
        }),
    );
    /** Counts the visible rows that sort before the given ordinal and item id. */
    const visibleBefore = Effect.fn("ProjectionStore.countVisibleTimelineRows")(function* (
      ordinal: number,
      itemId = "",
    ) {
      // Ordinals may tie or skip; the row-value comparison keeps exact timeline order.
      const exactBefore = sql`(ordinal, turn_item_id) < (${ordinal}, ${itemId})`;
      const fineBucket = Math.floor(ordinal / ORDINAL_FINE_BUCKET_SIZE);
      const coarseBucket = Math.floor(fineBucket / ORDINAL_FINE_BUCKETS_PER_COARSE);
      const rows = Number.isSafeInteger(ordinal)
        ? yield* sql<{ count: number }>`
            SELECT
              COALESCE((
                SELECT SUM(item_count)
                FROM orchestration_v2_projection_turn_item_ordinal_buckets
                WHERE thread_id = ${threadId} AND level = 1 AND bucket < ${coarseBucket}
              ), 0)
              + COALESCE((
                SELECT SUM(item_count)
                FROM orchestration_v2_projection_turn_item_ordinal_buckets
                WHERE thread_id = ${threadId} AND level = 2
                  AND bucket >= ${coarseBucket * ORDINAL_FINE_BUCKETS_PER_COARSE}
                  AND bucket < ${fineBucket}
              ), 0)
              + (
                SELECT COUNT(*)
                FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId}
                  AND ordinal >= ${fineBucket * ORDINAL_FINE_BUCKET_SIZE} AND ${exactBefore}
              ) AS count`
        : yield* sql<{ count: number }>`
            SELECT COUNT(*) AS count FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ${exactBefore}`;
      const hiddenBefore = hidden.filter(
        (row) =>
          row.ordinal < ordinal ||
          (row.ordinal === ordinal &&
            Buffer.compare(Buffer.from(row.turn_item_id), Buffer.from(itemId)) < 0),
      );
      return (rows[0]?.count ?? 0) - hiddenBefore.length;
    });
    return {
      records,
      inheritsHistory,
      isVisible,
      hidden,
      visibleBefore,
      read: (where: Statement.Fragment, limit?: Statement.Fragment, order?: "ASC" | "DESC") =>
        readTimelineWindow(threadId, includePersistentOutput, where, limit, order),
    };
  });

  const invalidateTimeline = (threadId: ThreadId) => {
    for (const [key, cached] of timelineIndexes) {
      if (cached.index.threadIds.includes(threadId)) timelineIndexes.delete(key);
    }
  };
  return { readTimelineIndex, readSnapshotTimelineIndex, openLocalTimeline, invalidateTimeline };
}

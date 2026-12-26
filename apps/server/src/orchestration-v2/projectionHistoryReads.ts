const TimelineKey = Schema.Struct({ ordinal: Schema.Number, turn_item_id: Schema.String });
const encodeTimelineIntervals = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ from: Schema.optional(TimelineKey), to: TimelineKey })),
  ),
);
import { projectTurnItemForWire } from "./WireProjection.ts";
import type { OrchestrationV2ProjectedTurnItem } from "@liverary/contracts";
import { RunId, ThreadId, TurnItemId, NodeId } from "@liverary/contracts";
import {
  localTimelineRow,
  type makeProjectionTimeline,
  type IndexedTimelineRow,
  type TimelineIndexItem,
  type TimelineIndexRow,
} from "./projectionTimeline.ts";
import type { makeProjectionTurnFolds } from "./projectionTurnFolds.ts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreV2Error,
  controlReadError,
  snapshotReadError,
} from "./ProjectionStoreErrors.ts";
import {
  isFoldableTurnItemCandidate,
  isFoldableWorkItem,
  isThreadHistoryHumanUserMessage,
  isThreadHistoryUserTurn,
  isConversationHistoryItem,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_DETACH_MIN_ROWS,
  THREAD_HISTORY_DETACHED_LEAD_ROWS,
  THREAD_HISTORY_DETACHED_LEAD_TURNS,
  THREAD_HISTORY_DETACHED_PAGE_POLICY,
  THREAD_HISTORY_DETACHED_TRAILING_ROWS,
  missingInterruptRequests,
  DEFERRED_WORK_ITEM_TYPES,
  decodeThreadHistoryCursor,
  deferWorkHistoryRows,
  findCursorEndIndex,
  selectDeferredWorkPage,
  selectTurnFoldCandidateRuns,
  encodeThreadHistoryCursor,
  olderHistoryPagePolicy,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
  type DeferredWorkMode,
  type SelectTimelinePageResult,
  type ThreadHistoryPagePolicy,
  type ThreadHistoryPrefix,
  type TurnFoldCandidateRun,
} from "./threadHistoryPaging.ts";
import {
  type PayloadRow,
  encodeIdList,
  encodeTimelineSources,
  decodeSubagentPayload,
  decodeMessagePayload,
  decodeTurnItemPayload,
  decodeTurnItemPayloadSync,
  decodeRows,
} from "./projectionPayloads.ts";
import type { ProjectionStoreV2Shape, ProjectionTimelinePageOptions } from "./ProjectionStore.ts";

const isProjectionStoreReadError = Schema.is(ProjectionStoreReadError);

export function makeProjectionHistoryReads(
  sql: SqlClient.SqlClient,
  timeline: ReturnType<typeof makeProjectionTimeline>,
  turnFolds: ReturnType<typeof makeProjectionTurnFolds>,
  conversationIndexExcludedTypes: Statement.Fragment,
) {
  const { readSnapshotTimelineIndex, openLocalTimeline } = timeline;
  const { readLatestStartedRunId, makeTurnFoldHydrator } = turnFolds;
  type LocalTimeline = NonNullable<Effect.Success<ReturnType<typeof openLocalTimeline>>>;

  /** True when a visible human user message (optionally turn-starting only) sits before the ordinal. */
  const olderUserMessage = (local: LocalTimeline, ordinal: number, turnStartsOnly: boolean) =>
    sql<{
      run_id: string | null;
      node_id: string | null;
      input_intent: NonNullable<TimelineIndexItem["inputIntent"]>;
    }>`
        SELECT item.run_id, item.node_id,
          json_extract(item.payload_json, '$.inputIntent') AS input_intent
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
        WHERE item.thread_id = ${local.records.thread.id} AND item.type = 'user_message'
          AND item.ordinal < ${ordinal}
          ${turnStartsOnly ? sql`AND json_extract(item.payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')` : sql``}
          AND json_extract(item.payload_json, '$.createdBy') = 'user'
        ORDER BY item.ordinal DESC, item.turn_item_id DESC
        LIMIT ${local.hidden.length + 1}`.pipe(
      Effect.map((rows) =>
        rows.some((row) =>
          local.isVisible({
            type: "user_message",
            runId: row.run_id === null ? null : RunId.make(row.run_id),
            nodeId: row.node_id === null ? null : NodeId.make(row.node_id),
            inputIntent: row.input_intent,
          }),
        ),
      ),
    );
  const olderUserTurn = (local: LocalTimeline, ordinal: number) =>
    olderUserMessage(local, ordinal, true);

  /**
   * A notification starts a turn only as its run's first input. For each run whose first input
   * in `rows` is a notification, this finds whether an input row sits before the ordinal.
   */
  const runsStartedBefore = Effect.fn("ProjectionStore.runsStartedBefore")(function* (
    local: LocalTimeline,
    ordinal: number,
    rows: ReadonlyArray<TimelineIndexRow>,
  ) {
    const seen = new Set<string>();
    const unknown = new Set<string>();
    for (const { item } of rows) {
      if (item.runId === null) continue;
      if (item.type !== "user_message" && item.type !== "notification") continue;
      if (item.type === "notification" && !seen.has(item.runId)) unknown.add(item.runId);
      seen.add(item.runId);
    }
    if (unknown.size === 0) return new Set<string>();
    const counts = yield* sql<{ run_id: string; inputs: number }>`
        SELECT wanted.value AS run_id, (
          SELECT COUNT(*) FROM orchestration_v2_projection_turn_items AS input
            INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
          WHERE input.thread_id = ${local.records.thread.id}
            AND input.ordinal >= (
              SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
              WHERE run_id = wanted.value
            )
            AND input.ordinal < ${ordinal}
            AND input.type NOT IN ${conversationIndexExcludedTypes}
            AND input.type IN ('user_message', 'notification')
            AND input.run_id = wanted.value
        ) AS inputs
        FROM json_each(${encodeIdList([...unknown])}) AS wanted`;
    const isHiddenInput = (row: LocalTimeline["hidden"][number], runId: string) =>
      row.run_id === runId &&
      row.ordinal < ordinal &&
      (row.type === "user_message" || row.type === "notification");
    return new Set(
      counts.flatMap((row) =>
        row.inputs > local.hidden.filter((hidden) => isHiddenInput(hidden, row.run_id)).length
          ? [row.run_id]
          : [],
      ),
    );
  });

  /**
   * Selects an older history page from the rows near its cursor. The window grows until the
   * page ends inside rows whose inputs are all known, so `select` gives the page it gives on
   * the full index. Null when the cursor names no visible row, which needs the full index.
   */
  const selectHistoryPageInWindow = Effect.fn("ProjectionStore.selectHistoryPageInWindow")(
    function* <
      Selection extends {
        readonly page: SelectTimelinePageResult<IndexedTimelineRow>;
        readonly historyItems: ReadonlyArray<IndexedTimelineRow>;
      },
    >(
      local: LocalTimeline,
      input: {
        readonly cursor: string;
        readonly throughEntryId: string | undefined;
        readonly workMode: "deferred" | "work" | undefined;
        readonly deferWorkMode: DeferredWorkMode;
        readonly inlineLimit: number;
        readonly conversationOnly: boolean | undefined;
      },
      select: (
        indexed: ReadonlyArray<IndexedTimelineRow>,
        prefix?: ThreadHistoryPrefix,
        anchor?: TimelineIndexRow,
      ) => Effect.Effect<Selection, ProjectionStoreV2Error>,
    ) {
      const threadId = local.records.thread.id;
      const decoded = Result.try(() => decodeThreadHistoryCursor(input.cursor));
      if (Result.isFailure(decoded) || decoded.success.st !== threadId) return null;
      const cursor = decoded.success;
      // Looked up by key alone: with the thread in the query, SQLite scans the thread's index.
      const ends = (yield* sql<{ turn_item_id: string; thread_id: string; ordinal: number }>`
          SELECT turn_item_id, thread_id, ordinal FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id IN (${cursor.si}, ${input.throughEntryId ?? cursor.si})`).filter(
        (row) => row.thread_id === threadId,
      );
      const upper = ends.find((row) => row.turn_item_id === cursor.si)?.ordinal;
      if (upper === undefined) return null;
      /* Runs for each window this operation tries; the operation owns the span. */
      const indexFrom = Effect.fnUntraced(function* (
        items: ReadonlyArray<TimelineIndexItem>,
        from: number | null,
      ) {
        const base = from === null ? 0 : yield* local.visibleBefore(from);
        return items.filter(local.isVisible).map((item, offset): IndexedTimelineRow => ({
          ...localTimelineRow(item),
          position: base + offset,
          canonicalPosition: base + offset,
        }));
      });
      const isCursorRow = (row: TimelineIndexRow) => row.sourceItemId === cursor.si;
      // A fork's inherited rows sit below its own. Without a local user turn below the window,
      // whether an older turn exists depends on them. Only the conversation view reads it.
      const localOlderUserTurn = Effect.fnUntraced(function* (ordinal: number) {
        if (!local.inheritsHistory || input.conversationOnly !== true)
          return olderUserTurn(local, ordinal);
        return (yield* olderUserTurn(local, ordinal)) ? Effect.succeed(true) : null;
      });
      // The ordinals come from the stop request index, so this does not walk the thread.
      const interruptRequests = local
        .read(
          sql`AND item.type = 'run_interrupt_request' AND item.ordinal IN (
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_stop_request_idx
              WHERE thread_id = ${threadId} AND type = 'run_interrupt_request' AND status <> 'cancelled')`,
        )
        .pipe(Effect.flatMap((items) => indexFrom(items, null)));

      if (input.workMode === "work") {
        const throughEntryId = input.throughEntryId;
        if (throughEntryId === undefined) return null;
        const lower = ends.find((row) => row.turn_item_id === throughEntryId)?.ordinal;
        if (lower === undefined) return null;
        if (cursor.dt === true) {
          // Deferred-turn expansion (`dt: true`) reads the whole run so terminal and retained
          // reply selection agrees across every page of the expansion.
          let rangeFrom = lower;
          let rangeTo = upper;
          const [anchorMeta] = yield* sql<{ run_id: string | null }>`
              SELECT run_id FROM orchestration_v2_projection_turn_items
              WHERE turn_item_id = ${throughEntryId} AND thread_id = ${threadId}
              LIMIT 1`;
          if (anchorMeta?.run_id != null) {
            const [runExtent] = yield* sql<{ lower: number | null; higher: number | null }>`
                SELECT
                  (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                    WHERE run_id = ${anchorMeta.run_id}) AS lower,
                  (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                    WHERE run_id = ${anchorMeta.run_id}) AS higher`;
            if (runExtent?.lower != null && runExtent.lower < rangeFrom) {
              rangeFrom = runExtent.lower;
            }
            if (runExtent?.higher != null && runExtent.higher > rangeTo) {
              rangeTo = runExtent.higher;
            }
          }
          const indexed = yield* indexFrom(
            yield* local.read(sql`AND item.ordinal >= ${rangeFrom} AND item.ordinal <= ${rangeTo}`),
            rangeFrom,
          );
          if (!indexed.some(isCursorRow)) return null;
          if (!indexed.some((row) => row.sourceItemId === throughEntryId)) return null;
          const older = yield* localOlderUserTurn(rangeFrom);
          if (older === null) return null;
          return {
            indexed,
            selection: yield* select(indexed),
            prefix: undefined as ThreadHistoryPrefix | undefined,
            olderUserTurn: older,
            interruptRequests,
          };
        }
        // Page backward from the cursor so expanding a long work group reads near one page per
        // request instead of re-reading every metadata row back to the first item each time.
        let chunkSize = OLDER_THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
        let items: Array<TimelineIndexItem> = [];
        let reachedLower = false;
        let anchorRow: TimelineIndexRow | undefined;
        while (true) {
          const chunk =
            items.length === 0
              ? yield* local.read(
                  sql`AND (item.ordinal, item.turn_item_id) >= (${lower}, ${throughEntryId})
                      AND (item.ordinal, item.turn_item_id) <= (${upper}, ${cursor.si})`,
                  sql`LIMIT ${chunkSize}`,
                  "DESC",
                )
              : yield* local.read(
                  sql`AND (item.ordinal, item.turn_item_id) >= (${lower}, ${throughEntryId})
                      AND (item.ordinal, item.turn_item_id) < (${items[0]!.ordinal}, ${items[0]!.id})`,
                  sql`LIMIT ${chunkSize}`,
                  "DESC",
                );
          if (chunk.length < chunkSize) reachedLower = true;
          if (chunk.length > 0) {
            items = chunk.concat(items);
            if (items[0]!.ordinal === lower && items[0]!.id === throughEntryId) {
              reachedLower = true;
            }
          }
          const first = items[0];
          const base =
            first === undefined ? 0 : yield* local.visibleBefore(first.ordinal, first.id);
          const indexed = items.filter(local.isVisible).map((item, offset): IndexedTimelineRow => ({
            ...localTimelineRow(item),
            position: base + offset,
            canonicalPosition: base + offset,
          }));
          if (!indexed.some(isCursorRow)) return null;
          const anchorInChunk = indexed.some((row) => row.sourceItemId === throughEntryId);
          if (!anchorInChunk) {
            if (reachedLower) return null;
            if (anchorRow === undefined) {
              const [anchorItem] = yield* local.read(
                sql`AND item.ordinal = ${lower} AND item.turn_item_id = ${throughEntryId}`,
                sql`LIMIT 1`,
              );
              if (anchorItem === undefined || !local.isVisible(anchorItem)) return null;
              anchorRow = localTimelineRow(anchorItem);
            }
          }
          const selection = yield* select(
            indexed,
            undefined,
            anchorInChunk ? undefined : anchorRow,
          );
          if (reachedLower || selection.page.hasMoreHistory) {
            const older = yield* localOlderUserTurn(first === undefined ? lower : first.ordinal);
            if (older === null) return null;
            return {
              indexed,
              selection,
              prefix: undefined as ThreadHistoryPrefix | undefined,
              olderUserTurn: older,
              interruptRequests,
            };
          }
          chunkSize *= 2;
        }
      }

      const rowsBelow = (ordinal: number, count: number) =>
        sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ordinal < ${ordinal}
            ORDER BY ordinal DESC LIMIT 1 OFFSET ${count - 1}`.pipe(
          Effect.map((rows) => rows[0]?.ordinal ?? null),
        );
      // `trusted` is the lowest ordinal the page may reach. `lower` can sit below it, because
      // a run that folds work is read whole.
      let step = THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT;
      let trusted = yield* rowsBelow(upper, step);
      let lower = trusted;
      let higher = upper;
      let items = yield* local.read(
        lower === null
          ? sql`AND item.ordinal <= ${upper}`
          : sql`AND item.ordinal >= ${lower} AND item.ordinal <= ${upper}`,
      );
      const wholeRuns = new Set<string>();
      while (true) {
        if (input.workMode === "deferred") {
          // Folding needs every row of a run: its stop and error rows, and its group sizes.
          const folding = new Set<string>();
          const turnCandidates = new Set<string>();
          for (const item of items) {
            if (item.runId === null || wholeRuns.has(item.runId)) continue;
            if (item.ordinal > upper || (trusted !== null && item.ordinal < trusted)) continue;
            if (!local.isVisible(item)) continue;
            if (isFoldableWorkItem(item)) {
              folding.add(item.runId);
              turnCandidates.delete(item.runId);
            } else if (
              input.deferWorkMode === "turn" &&
              !folding.has(item.runId) &&
              isFoldableTurnItemCandidate(item)
            ) {
              turnCandidates.add(item.runId);
            }
          }
          if (turnCandidates.size > 0) {
            // In turn mode, only widen a run seen via non-work candidates when it actually has
            // a foldable work anchor and exceeds the inline limit.
            const matchingRuns = yield* sql<{ run_id: string }>`
                SELECT wanted.value AS run_id
                FROM json_each(${encodeIdList([...turnCandidates])}) AS wanted
                WHERE EXISTS (
                  SELECT 1 FROM orchestration_v2_projection_turn_items AS anchor
                  WHERE anchor.thread_id = ${threadId}
                    AND anchor.run_id = wanted.value
                    AND anchor.status = 'completed'
                    AND anchor.inline_work_output = 0
                    AND anchor.type IN ${sql.in(DEFERRED_WORK_ITEM_TYPES)}
                )
                AND (
                  SELECT 1 FROM orchestration_v2_projection_turn_items
                  WHERE run_id = wanted.value
                  LIMIT 1 OFFSET ${input.inlineLimit}
                ) IS NOT NULL`;
            for (const row of matchingRuns) folding.add(row.run_id);
            for (const runId of turnCandidates) wholeRuns.add(runId);
          }
          if (folding.size > 0) {
            const runs = encodeIdList([...folding]);
            const [extent] = yield* sql<{ lower: number | null; higher: number | null }>`
                SELECT MIN(run.lower) AS lower, MAX(run.higher) AS higher FROM (
                  SELECT
                    (SELECT MIN(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS lower,
                    (SELECT MAX(ordinal) FROM orchestration_v2_projection_turn_items
                      WHERE run_id = wanted.value) AS higher
                  FROM json_each(${runs}) AS wanted
                ) AS run`;
            if (extent?.lower != null && lower !== null && extent.lower < lower) {
              const below = yield* local.read(
                sql`AND item.ordinal >= ${extent.lower} AND item.ordinal < ${lower}`,
              );
              items = below.concat(items);
              lower = extent.lower;
            }
            if (extent?.higher != null && extent.higher > higher) {
              const newer = yield* local.read(
                sql`AND item.ordinal > ${higher} AND item.ordinal <= ${extent.higher}`,
              );
              items = items.concat(newer);
              higher = extent.higher;
            }
            for (const runId of folding) wholeRuns.add(runId);
          }
        }
        const indexed = yield* indexFrom(items, lower);
        const end = indexed.findIndex(isCursorRow);
        if (end < 0) return null;
        const older = lower === null ? Effect.succeed(false) : olderUserTurn(local, lower);
        const beforeEnd = indexed.slice(0, end);
        const hasWindowUserTurn = beforeEnd.some((row) => isThreadHistoryUserTurn(row.item));
        const prefixUserTurn = lower === null || hasWindowUserTurn ? false : yield* older;
        // Below the window a fork's prefix also holds its inherited rows, which only the full
        // index reads; a local user turn settles every prefix flag the page reads.
        if (local.inheritsHistory && !hasWindowUserTurn && !prefixUserTurn) return null;
        const hasWindowHumanMessage =
          hasWindowUserTurn || beforeEnd.some((row) => isThreadHistoryHumanUserMessage(row.item));
        const prefixHumanMessage =
          lower === null || prefixUserTurn || hasWindowHumanMessage
            ? false
            : yield* olderUserMessage(local, lower, false);
        const prefix: ThreadHistoryPrefix | undefined =
          lower === null
            ? undefined
            : {
                hasUserTurn: prefixUserTurn,
                hasHumanUserMessage: prefixHumanMessage,
                startedRuns: yield* runsStartedBefore(local, lower, indexed),
              };
        const selection = yield* select(indexed, prefix);
        // Without its row the cursor falls back to a position, which only the full index has.
        if (!selection.historyItems.some(isCursorRow)) return null;
        // A page that reaches a fork's first own row continues into its inherited rows.
        if (lower === null && local.inheritsHistory && !selection.page.hasMoreHistory) return null;
        const oldest = selection.page.oldestScanned;
        if (
          lower === null ||
          (trusted !== null &&
            oldest !== undefined &&
            oldest !== selection.historyItems[0] &&
            oldest.item.ordinal >= trusted)
        ) {
          return { indexed, selection, prefix, olderUserTurn: older, interruptRequests };
        }
        step *= 2;
        trusted = trusted === null ? null : yield* rowsBelow(trusted, step);
        if (trusted === null || trusted < lower) {
          const below = yield* local.read(
            trusted === null
              ? sql`AND item.ordinal < ${lower}`
              : sql`AND item.ordinal >= ${trusted} AND item.ordinal < ${lower}`,
          );
          items = below.concat(items);
          lower = trusted;
        }
      }
    },
  );

  // A row the window read already found is fetched by rowid: its text key costs an index seek
  // per row, a disk read each on a cold page. A rowid that no longer holds the row falls back.
  const timelineItemRow = (wanted: Statement.Fragment) => sql`COALESCE(
      (SELECT found.rowid FROM orchestration_v2_projection_turn_items AS found
        WHERE found.rowid = json_extract(${wanted}.value, '$.rowid')
          AND found.turn_item_id = json_extract(${wanted}.value, '$.id')),
      (SELECT keyed.rowid FROM orchestration_v2_projection_turn_items AS keyed
        WHERE keyed.turn_item_id = json_extract(${wanted}.value, '$.id'))
    )`;
  const readThreadHistoryPage = (
    threadId: ThreadId,
    cursor: string,
    throughEntryId?: string,
    conversationOnly?: boolean,
    mode?: "deferred" | "deferred-turns" | "work" | "detached" | "detached-turns",
    /** Replaces the policy an older page takes from its cursor and target. */
    pagePolicy?: ThreadHistoryPagePolicy,
    retainEntryId = throughEntryId,
  ) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          // A client that can hold a gap still takes deferred pages; only a far jump differs.
          const detach = mode === "detached" || mode === "detached-turns";
          const deferWorkMode: DeferredWorkMode =
            conversationOnly !== true && (mode === "deferred-turns" || mode === "detached-turns")
              ? "turn"
              : "work";
          const workMode: "deferred" | "work" | undefined =
            mode === "work" ? "work" : mode !== undefined ? "deferred" : undefined;
          const decodedCursor = Result.try(() => decodeThreadHistoryCursor(cursor));
          const isDeferredTurnWork =
            workMode === "work" &&
            Result.isSuccess(decodedCursor) &&
            decodedCursor.success.dt === true;
          const deferredTurnSubagents = isDeferredTurnWork
            ? decodedCursor.success.ds !== false
            : undefined;
          const withWork = workMode !== undefined;
          const withTurnFoldMeta =
            (workMode === "deferred" && deferWorkMode === "turn") || isDeferredTurnWork;
          // A jump to a target entry selects from the whole index.
          const local =
            (workMode === "work") === (throughEntryId !== undefined)
              ? yield* openLocalTimeline(threadId, withWork, true)
              : null;
          const full = local === null ? yield* readSnapshotTimelineIndex(threadId, withWork) : null;
          if ((local ?? full)?.records.thread.deletedAt !== null)
            return yield* new ProjectionStoreThreadNotFoundError({ threadId });
          const revisions = yield* sql<{
            sequence: number;
          }>`SELECT COALESCE(MAX(sequence), 0) AS sequence
          FROM orchestration_events WHERE application_event_version = 2
          AND aggregate_kind = 'thread' AND stream_id = ${threadId}`;
          const snapshotSequence = revisions[0]?.sequence ?? 0;
          const latestStartedRunId =
            workMode === "deferred" && deferWorkMode === "turn"
              ? yield* readLatestStartedRunId(threadId)
              : null;
          const inlineLimit =
            throughEntryId === undefined || detach ? THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT : 1;
          const hydrateTurnFoldRuns = makeTurnFoldHydrator(threadId);
          // Undo on a fork's source rolls back a run the fork still inherits. Only completed runs
          // issue `dt` cursors, so expanding one plans that inherited run as completed again.
          const restoreInheritedTurnFoldRun = (rows: ReadonlyArray<IndexedTimelineRow>) => {
            const anchorRow = rows.find((row) => row.sourceItemId === throughEntryId);
            const runId = anchorRow?.item.runId;
            if (
              anchorRow?.visibility !== "inherited" ||
              runId == null ||
              anchorRow.item.runStatus !== "rolled_back"
            )
              return rows;
            return rows.map((row) =>
              row.visibility === "inherited" &&
              row.sourceThreadId === anchorRow.sourceThreadId &&
              row.item.runId === runId
                ? { ...row, item: { ...row.item, runStatus: "completed" as const } }
                : row,
            );
          };
          const select = Effect.fn("ProjectionStore.selectHistoryPageRows")(function* (
            rows: ReadonlyArray<IndexedTimelineRow>,
            prefix?: ThreadHistoryPrefix,
            anchor?: TimelineIndexRow,
          ) {
            const indexed = isDeferredTurnWork ? restoreInheritedTurnFoldRun(rows) : rows;
            const policy =
              workMode === "work"
                ? OLDER_THREAD_HISTORY_PAGE_POLICY
                : yield* Effect.try({
                    try: () =>
                      pagePolicy ??
                      olderHistoryPagePolicy({ items: indexed, cursor, throughEntryId }),
                    catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
                  });
            const selectedRuns: ReadonlyArray<TurnFoldCandidateRun> = !withTurnFoldMeta
              ? []
              : isDeferredTurnWork
                ? (() => {
                    const anchorRow =
                      indexed.find((row) => row.sourceItemId === throughEntryId) ?? anchor;
                    return anchorRow !== undefined &&
                      anchorRow.item.runId !== null &&
                      anchorRow.item.runStatus === "completed"
                      ? [
                          {
                            key: `${anchorRow.sourceThreadId}:${anchorRow.item.runId}`,
                            sourceThreadId: anchorRow.sourceThreadId,
                            runId: anchorRow.item.runId,
                          },
                        ]
                      : [];
                  })()
                : yield* Effect.try({
                    try: () =>
                      selectTurnFoldCandidateRuns({
                        items: indexed,
                        cursor,
                        policy,
                        inlineLimit,
                        retainEntryId,
                        prefix,
                      }),
                    catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
                  });
            const planningRows = yield* hydrateTurnFoldRuns(indexed, selectedRuns);
            const turnFoldRunKeys =
              workMode === "deferred" && deferWorkMode === "turn"
                ? new Set(selectedRuns.map((run) => run.key))
                : undefined;
            return yield* Effect.try({
              try: () => {
                // A jump that cannot leave a gap loads every row between the window and its
                // target, so the work on the way all stays folded until its turn is opened.
                // Pages around a gap fold alike, so rows they share are the same rows.
                const historyItems =
                  workMode === "deferred"
                    ? deferWorkHistoryRows(
                        planningRows,
                        inlineLimit,
                        retainEntryId,
                        deferWorkMode,
                        latestStartedRunId,
                        turnFoldRunKeys,
                      )
                    : planningRows;
                // Folding can hide the cursor's row: a snapshot folds no work in a thread with no
                // user turn. The page then ends at the first row kept from the cursor on.
                const cursorRow =
                  planningRows[findCursorEndIndex(planningRows, decodeThreadHistoryCursor(cursor))];
                const end =
                  cursorRow === undefined
                    ? -1
                    : historyItems.findIndex(
                        (row) => row.canonicalPosition >= cursorRow.canonicalPosition,
                      );
                const page =
                  workMode === "work"
                    ? selectDeferredWorkPage({
                        items: planningRows,
                        cursor,
                        throughEntryId,
                        anchor,
                        snapshotSequence,
                        rowEncodedBytes: () => 0,
                      })
                    : selectHistoryPageFromCursor({
                        items: historyItems,
                        cursor,
                        exclusiveEndIndex: end === -1 ? historyItems.length : end,
                        snapshotSequence,
                        rowEncodedBytes: () => 0,
                        policy,
                        prefix,
                      });
                return { policy, page, historyItems };
              },
              catch: (cause) => new ProjectionStoreReadError({ threadId, cause }),
            });
          });
          const window =
            local === null
              ? null
              : yield* selectHistoryPageInWindow(
                  local,
                  {
                    cursor,
                    throughEntryId,
                    workMode,
                    deferWorkMode,
                    inlineLimit,
                    conversationOnly,
                  },
                  select,
                );
          const whole = Effect.gen(function* () {
            const index = full ?? (yield* readSnapshotTimelineIndex(threadId, withWork));
            const indexed = index.visible.map((row, position): IndexedTimelineRow => ({
              ...row,
              position,
              canonicalPosition: position,
            }));
            const selection = yield* select(indexed);
            return {
              indexed,
              selection,
              prefix: undefined as ThreadHistoryPrefix | undefined,
              olderUserTurn: Effect.succeed(false),
              interruptRequests: Effect.succeed(indexed),
            };
          });
          const {
            indexed,
            selection,
            prefix: windowPrefix,
            olderUserTurn,
            interruptRequests,
          } = window ?? (yield* whole);
          const { page } = selection;
          const policy = workMode === "work" ? OLDER_THREAD_HISTORY_PAGE_POLICY : selection.policy;
          const end = (page.items.at(-1)?.canonicalPosition ?? -1) + 1;
          const hasUserTurns =
            conversationOnly === true &&
            (indexed.some(
              (row) => row.canonicalPosition < end && isThreadHistoryUserTurn(row.item),
            ) ||
              (yield* olderUserTurn));
          const encodeSources = (rows: ReadonlyArray<IndexedTimelineRow>) =>
            encodeTimelineSources(
              rows.flatMap((row) =>
                row.synthetic
                  ? []
                  : [
                      {
                        threadId: row.sourceThreadId,
                        id: row.sourceItemId,
                        rowid: row.item.rowid,
                      },
                    ],
              ),
            );
          const materialize = Effect.fn("ProjectionStore.materializeHistoryRows")(function* (
            rows: ReadonlyArray<IndexedTimelineRow>,
          ) {
            if (rows.length === 0) return [];
            const sources = yield* encodeSources(rows);
            const payloads = yield* sql<{
              thread_id: string;
              turn_item_id: string;
              payload_json: string;
            }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM json_each(${sources}) AS wanted
          CROSS JOIN orchestration_v2_projection_turn_items AS item
            ON item.rowid = ${timelineItemRow(sql`wanted`)}
          WHERE item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
            const byIdentity = new Map(
              payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
            );
            // One synchronous pass: a jump materializes thousands of rows, and a fiber
            // step per row costs more than decoding it.
            return yield* Effect.try({
              try: () =>
                rows.map((row) => {
                  const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
                  if (row.synthetic === undefined && payload === undefined)
                    throw new ProjectionStoreReadError({ threadId });
                  const item = row.synthetic ?? decodeTurnItemPayloadSync(payload);
                  return {
                    position: row.canonicalPosition,
                    visibility: row.visibility,
                    sourceThreadId: row.sourceThreadId,
                    sourceItemId: row.sourceItemId,
                    item: projectTurnItemForWire(
                      row.item.deferredWork === undefined
                        ? item
                        : { ...item, deferredWork: row.item.deferredWork },
                    ),
                  };
                }),
              catch: (cause) =>
                isProjectionStoreReadError(cause)
                  ? cause
                  : new ProjectionStoreReadError({ threadId, cause }),
            });
          });
          const candidates = hasUserTurns
            ? page.items.filter((row) => isConversationHistoryItem(row.item))
            : page.items;
          const projectedBytes = new WeakMap<OrchestrationV2ProjectedTurnItem, number>();
          const materializeBounded = Effect.gen(function* () {
            if (candidates.length === 0) return [];
            const sources = yield* encodeSources(candidates);
            const candidateMessageIds = isDeferredTurnWork
              ? [
                  ...new Set(
                    candidates.flatMap((row) =>
                      row.item.type === "assistant_message" &&
                      row.sourceThreadId === threadId &&
                      row.item.messageId !== undefined
                        ? [String(row.item.messageId)]
                        : [],
                    ),
                  ),
                ]
              : [];
            const [sizes, messageSizes] = yield* Effect.all([
              sql<{
                thread_id: string;
                turn_item_id: string;
                bytes: number;
                subagent_id: string | null;
                subagent_bytes: number;
              }>`
                  SELECT
                    item.thread_id,
                    item.turn_item_id,
                    octet_length(item.payload_json) AS bytes,
                    CASE
                      WHEN item.type = 'subagent' AND item.thread_id = ${threadId}
                        THEN json_extract(item.payload_json, '$.subagentId')
                    END AS subagent_id,
                    CASE
                      WHEN item.type = 'subagent' AND item.thread_id = ${threadId}
                        THEN COALESCE((
                          SELECT octet_length(sub.payload_json)
                          FROM orchestration_v2_projection_subagents AS sub
                          WHERE sub.thread_id = ${threadId}
                            AND sub.subagent_id = json_extract(item.payload_json, '$.subagentId')
                        ), 0)
                      ELSE 0
                    END AS subagent_bytes
                  FROM json_each(${sources}) AS wanted
                  CROSS JOIN orchestration_v2_projection_turn_items AS item
                    ON item.rowid = ${timelineItemRow(sql`wanted`)}
                  WHERE item.turn_item_id = json_extract(wanted.value, '$.id')
                    AND item.thread_id = json_extract(wanted.value, '$.threadId')`,
              candidateMessageIds.length === 0
                ? Effect.succeed([] as ReadonlyArray<{ message_id: string; bytes: number }>)
                : sql<{ message_id: string; bytes: number }>`
                      SELECT message.message_id, octet_length(message.payload_json) AS bytes
                      FROM json_each(${encodeIdList(candidateMessageIds)}) AS wanted
                      CROSS JOIN orchestration_v2_projection_messages AS message
                        ON message.message_id = wanted.value
                      WHERE message.thread_id = ${threadId}`,
            ]);
            const rawSizes = new Map<string, number>();
            const rawSubagentIdByItemKey = new Map<string, string>();
            const rawSubagentSizes = new Map<string, number>();
            for (const row of sizes) {
              const key = `${row.thread_id}:${row.turn_item_id}`;
              rawSizes.set(key, row.bytes);
              if (row.subagent_id !== null) {
                rawSubagentIdByItemKey.set(key, row.subagent_id);
                rawSubagentSizes.set(row.subagent_id, row.subagent_bytes);
              }
            }
            const rawMessageSizes = new Map(messageSizes.map((row) => [row.message_id, row.bytes]));
            const loaded: OrchestrationV2ProjectedTurnItem[] = [];
            const countedRawMessageIds = new Set<string>();
            const countedWireMessageIds = new Set<string>();
            const countedRawSubagentIds = new Set<string>();
            const countedWireSubagentIds = new Set<string>();
            let wireBytes = 0;
            let exhaustedBudget = false;
            let end = candidates.length;
            while (end > 0 && !exhaustedBudget) {
              const remainingBytes = policy.maxEncodedBytes - wireBytes;
              let start = end;
              let rawBytes = 0;
              while (start > 0) {
                const row = candidates[start - 1]!;
                const itemKey = `${row.sourceThreadId}:${row.sourceItemId}`;
                const messageId =
                  isDeferredTurnWork &&
                  row.item.type === "assistant_message" &&
                  row.sourceThreadId === threadId &&
                  row.item.messageId !== undefined
                    ? String(row.item.messageId)
                    : null;
                const messageBytes =
                  messageId !== null && !countedRawMessageIds.has(messageId)
                    ? (rawMessageSizes.get(messageId) ?? 0)
                    : 0;
                const subagentId = rawSubagentIdByItemKey.get(itemKey) ?? null;
                const subagentBytes =
                  subagentId !== null && !countedRawSubagentIds.has(subagentId)
                    ? (rawSubagentSizes.get(subagentId) ?? 0)
                    : 0;
                const bytes = (rawSizes.get(itemKey) ?? 0) + messageBytes + subagentBytes;
                if (start < end && rawBytes + bytes > remainingBytes) break;
                rawBytes += bytes;
                if (messageId !== null) countedRawMessageIds.add(messageId);
                if (subagentId !== null) countedRawSubagentIds.add(subagentId);
                start -= 1;
              }
              const batch = yield* materialize(candidates.slice(start, end));
              for (const row of batch.reverse()) {
                const messageId =
                  isDeferredTurnWork &&
                  row.item.type === "assistant_message" &&
                  row.sourceThreadId === threadId
                    ? String(row.item.messageId)
                    : null;
                const messageBytes =
                  messageId !== null && !countedWireMessageIds.has(messageId)
                    ? (rawMessageSizes.get(messageId) ?? 0)
                    : 0;
                if (messageId !== null) countedWireMessageIds.add(messageId);
                const subagentId =
                  row.item.type === "subagent" && row.sourceThreadId === threadId
                    ? String(row.item.subagentId)
                    : null;
                const subagentBytes =
                  subagentId !== null && !countedWireSubagentIds.has(subagentId)
                    ? (rawSubagentSizes.get(subagentId) ?? 0)
                    : 0;
                if (subagentId !== null) countedWireSubagentIds.add(subagentId);
                // Measure the zero-based page position the wire carries, not the canonical one
                // that inherited rows shift. Counting backwards spends the same digits.
                const rowBytes = projectedRowEncodedBytes({ ...row, position: loaded.length });
                const bytes = rowBytes + messageBytes + subagentBytes;
                projectedBytes.set(row, bytes);
                wireBytes += bytes;
                // Keep the first excluded row so the selector knows to emit a continuation.
                exhaustedBudget = loaded.length > 0 && wireBytes > policy.maxEncodedBytes;
                loaded.push(row);
                if (exhaustedBudget) break;
              }
              end = start;
            }
            return loaded.reverse();
          });
          const items = yield* materializeBounded;
          const beforeStart = items[0]?.position ?? page.items[0]?.canonicalPosition;
          const beforePage =
            beforeStart === undefined
              ? []
              : indexed.filter((row) => row.canonicalPosition < beforeStart);
          const pass2StartedRuns = new Set<string>(windowPrefix?.startedRuns);
          for (const row of beforePage) {
            if (
              row.item.runId != null &&
              (row.item.type === "user_message" || row.item.type === "notification")
            ) {
              pass2StartedRuns.add(row.item.runId);
            }
          }
          const pass2Prefix: ThreadHistoryPrefix | undefined =
            workMode === "work"
              ? undefined
              : {
                  hasUserTurn:
                    windowPrefix?.hasUserTurn === true ||
                    beforePage.some((row) => isThreadHistoryUserTurn(row.item)),
                  hasHumanUserMessage:
                    windowPrefix?.hasHumanUserMessage === true ||
                    beforePage.some((row) => isThreadHistoryHumanUserMessage(row.item)),
                  startedRuns: pass2StartedRuns,
                };
          const bounded = selectRecentTimelineWindow({
            items,
            snapshotSequence,
            policy,
            prefix: pass2Prefix,
            rowEncodedBytes: (row) => projectedBytes.get(row) ?? projectedRowEncodedBytes(row),
            ...(isDeferredTurnWork
              ? { deferredTurn: true, deferredSubagents: deferredTurnSubagents }
              : {}),
          });
          const requests =
            workMode === "work"
              ? []
              : yield* materialize(
                  missingInterruptRequests(
                    bounded.items.some((row) => row.item.type === "run_interrupt_result")
                      ? yield* interruptRequests
                      : [],
                    bounded.items,
                  ),
                );
          const pageItems = [...requests, ...bounded.items].map((row, position) => ({
            ...row,
            position,
          }));
          const rows = conversationOnly
            ? pageItems.filter((row) => isConversationHistoryItem(row.item))
            : pageItems;
          // A bounded snapshot keeps only recent or active subagents.
          const subagentIds = rows.flatMap(({ sourceThreadId, item }) =>
            item.type === "subagent" && sourceThreadId === threadId ? [item.subagentId] : [],
          );
          const subagents =
            subagentIds.length === 0
              ? []
              : yield* sql<PayloadRow>`
            SELECT payload_json FROM orchestration_v2_projection_subagents
            WHERE thread_id = ${threadId}
              AND subagent_id IN (SELECT value FROM json_each(${encodeIdList(subagentIds)}))
            ORDER BY COALESCE(started_at, ''), subagent_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeSubagentPayload, threadId)));
          const hasMoreHistory = bounded.hasMoreHistory || page.hasMoreHistory;
          const hasEarlierUserMessage =
            workMode === "work" || !hasMoreHistory
              ? undefined
              : bounded.hasMoreHistory
                ? bounded.hasEarlierUserMessage
                : page.hasEarlierUserMessage;
          const messageIds = isDeferredTurnWork
            ? rows.flatMap(({ sourceThreadId, item }) =>
                item.type === "assistant_message" && sourceThreadId === threadId
                  ? [item.messageId]
                  : [],
              )
            : [];
          const messages =
            messageIds.length === 0
              ? []
              : yield* sql<PayloadRow>`
            SELECT message.payload_json
            FROM json_each(${encodeIdList([...new Set(messageIds)])}) AS wanted
            CROSS JOIN orchestration_v2_projection_messages AS message
              ON message.message_id = wanted.value
            WHERE message.thread_id = ${threadId}
            ORDER BY message.created_at ASC, message.message_id ASC
          `.pipe(Effect.flatMap(decodeRows(decodeMessagePayload, threadId)));
          return {
            snapshotSequence,
            items: rows,
            nextCursor: bounded.hasMoreHistory ? bounded.nextCursor : page.nextCursor,
            hasMoreHistory,
            ...(hasEarlierUserMessage === true ? { hasEarlierUserMessage: true as const } : {}),
            ...(isDeferredTurnWork ? { deferredTurn: true as const } : {}),
            ...(subagents.length === 0 ? {} : { subagents }),
            ...(messages.length === 0 ? {} : { messages }),
          };
        }),
      )
      .pipe(Effect.mapError(controlReadError(threadId)));

  /**
   * The page around an entry far before `cursor`, for a client that can hold a gap. It is
   * a page that ends some way past the entry, so it reads only the rows near it. Null
   * when the entry is near the cursor, absent, or not reached by that page.
   */
  const readDetachedHistoryPage = Effect.fn("ProjectionStore.readDetachedHistoryPage")(
    function* (
      threadId: ThreadId,
      cursor: string,
      throughEntryId: string,
      conversationOnly?: boolean,
      deferWorkMode: DeferredWorkMode = "work",
    ) {
      const decoded = Result.try(() => decodeThreadHistoryCursor(cursor));
      if (Result.isFailure(decoded) || decoded.success.st !== threadId) return null;
      // A fork shows rows of other threads, which a client cannot place beside a gap.
      const forked = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId} AND json_extract(payload_json, '$.forkedFrom.type') IS 'run'`;
      if (forked.length > 0) return null;
      const ordinalOf = (rows: ReadonlyArray<{ ordinal: number }>) => rows[0]?.ordinal;
      const from =
        ordinalOf(
          yield* sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_turn_items
            WHERE turn_item_id = ${decoded.success.si} AND thread_id = ${threadId}`,
        ) ?? decoded.success.o;
      const target =
        ordinalOf(
          yield* sql<{ ordinal: number }>`
              SELECT ordinal FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_message_ordinal_idx
              WHERE thread_id = ${threadId}
                AND json_extract(payload_json, '$.messageId') = ${throughEntryId}
                AND type IN ('user_message', 'assistant_message') AND json_valid(payload_json)
              ORDER BY ordinal LIMIT 1`,
        ) ??
        ordinalOf(
          yield* sql<{ ordinal: number }>`
              SELECT ordinal FROM orchestration_v2_projection_turn_items
              WHERE turn_item_id = ${throughEntryId} AND thread_id = ${threadId}`,
        );
      if (from === undefined || target === undefined || target >= from) return null;
      const [between] = yield* sql<{ rows: number }>`
          SELECT COUNT(*) AS rows FROM (
            SELECT 1 FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ordinal > ${target} AND ordinal < ${from}
            LIMIT ${THREAD_HISTORY_DETACH_MIN_ROWS + 1}
          )`;
      if ((between?.rows ?? 0) <= THREAD_HISTORY_DETACH_MIN_ROWS) return null;
      // Matches are stepped through forwards, and what follows one is read with it, so the
      // page runs well past the match and keeps only a little before it.
      const rowPast = (rows: number) =>
        sql<{ id: string; ordinal: number }>`
            SELECT turn_item_id AS id, ordinal FROM orchestration_v2_projection_turn_items
            WHERE thread_id = ${threadId} AND ordinal > ${target} AND ordinal < ${from}
            ORDER BY ordinal LIMIT 1 OFFSET ${rows}`.pipe(Effect.map((found) => found[0]));
      const lead = yield* rowPast(THREAD_HISTORY_DETACHED_LEAD_ROWS);
      const near = yield* rowPast(THREAD_HISTORY_DETACHED_TRAILING_ROWS);
      // Ending where a turn starts keeps the gap between turns. The page holds a bounded
      // number of turns, so it ends before it would hold too many to reach back to the match.
      const turns =
        lead === undefined
          ? []
          : yield* sql<{ id: string; ordinal: number }>`
                SELECT turn_item_id AS id, ordinal FROM orchestration_v2_projection_turn_items
                  INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
                WHERE thread_id = ${threadId} AND type = 'user_message'
                  AND ordinal > ${target} AND ordinal <= ${lead.ordinal}
                  AND json_extract(payload_json, '$.createdBy') = 'user'
                  AND json_extract(payload_json, '$.inputIntent') IN ('turn_start', 'queued_turn')
                ORDER BY ordinal LIMIT ${THREAD_HISTORY_DETACHED_LEAD_TURNS}`;
      const turn = turns.at(-1);
      const [reach] =
        turn === undefined || turns.length === THREAD_HISTORY_DETACHED_LEAD_TURNS
          ? []
          : yield* sql<{ rows: number }>`
                SELECT COUNT(*) AS rows FROM orchestration_v2_projection_turn_items
                WHERE thread_id = ${threadId} AND ordinal > ${target} AND ordinal < ${turn.ordinal}`;
      const primary =
        turn !== undefined &&
        (reach === undefined || reach.rows * 2 >= THREAD_HISTORY_DETACHED_LEAD_ROWS)
          ? turn
          : lead;
      // A page can hit its byte bound before reaching the match. Retry with a closer boundary.
      for (const end of [primary, near?.id === primary?.id ? undefined : near]) {
        if (end === undefined) continue;
        const page = yield* readThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: TurnItemId.make(end.id),
            position: 0,
            ordinal: end.ordinal,
          }),
          undefined,
          conversationOnly,
          deferWorkMode === "turn" ? "deferred-turns" : "deferred",
          THREAD_HISTORY_DETACHED_PAGE_POLICY,
          throughEntryId,
        );
        const reached = page.items.some(
          ({ item }) =>
            item.id === throughEntryId ||
            ("messageId" in item && item.messageId === throughEntryId),
        );
        if (reached) {
          const { hasEarlierUserMessage: _, ...rest } = page;
          return { ...rest, detached: true as const };
        }
      }
      return null;
    },
    (effect, threadId) => effect.pipe(Effect.mapError(controlReadError(threadId))),
  );

  const getThreadHistoryPage: ProjectionStoreV2Shape["getThreadHistoryPage"] = (
    threadId,
    cursor,
    throughEntryId,
    conversationOnly,
    mode,
  ) =>
    (mode === "detached" || mode === "detached-turns") && throughEntryId !== undefined
      ? Effect.gen(function* () {
          const around = yield* readDetachedHistoryPage(
            threadId,
            cursor,
            throughEntryId,
            conversationOnly,
            conversationOnly !== true && mode === "detached-turns" ? "turn" : "work",
          );
          return (
            around ??
            (yield* readThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, mode))
          );
        })
      : readThreadHistoryPage(threadId, cursor, throughEntryId, conversationOnly, mode);

  /** Page from the requested end. Positions count all visible items, even in the messages view. */
  const readLocalTimelinePage = Effect.fn("ProjectionStore.readLocalTimelinePage")(function* (
    local: LocalTimeline,
    options: ProjectionTimelinePageOptions,
  ) {
    const threadId = local.records.thread.id;
    // The shell's per-thread count excludes items written before their run. The timeline shows them.
    const [total] = yield* sql<{ count: number }>`
      SELECT COALESCE(SUM(item_count), 0) AS count
      FROM orchestration_v2_projection_turn_item_ordinal_buckets
      WHERE thread_id = ${threadId} AND level = 1`;
    const totalItems = (total?.count ?? 0) - local.hidden.length;
    const empty = { page: [], totalItems, hasMore: false, hasEarlier: false };
    if (totalItems === 0) return empty;
    const after = options.afterPosition ?? -1;
    if (options.itemId !== undefined) {
      const [item] = yield* local.read(sql`AND item.turn_item_id = ${options.itemId}`);
      if (item === undefined || !local.isVisible(item)) return empty;
      const position = yield* local.visibleBefore(item.ordinal, item.id);
      // As in the full index, bounds affect the flags but never exclude the requested item.
      return {
        page: options.limit === 0 ? [] : [{ ...localTimelineRow(item), position }],
        totalItems,
        hasMore:
          options.beforePosition === undefined
            ? options.limit === 0
            : position >= options.beforePosition,
        hasEarlier: options.limit === 0 && position <= after,
      };
    }
    const hiddenIds = local.hidden.map((row) => row.turn_item_id);
    const visible =
      hiddenIds.length === 0
        ? sql``
        : sql`AND turn_item_id NOT IN (SELECT value FROM json_each(${encodeIdList(hiddenIds)}))`;
    const allItems = sql`FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} ${visible}`;
    const activity = options.view === "activity";
    const matches = activity
      ? allItems
      : sql`FROM orchestration_v2_projection_turn_items
          INDEXED BY orchestration_v2_projection_turn_items_conversation_idx
          WHERE thread_id = ${threadId} ${visible}
            AND type NOT IN ${conversationIndexExcludedTypes}
            AND type IN ('user_message', 'assistant_message', 'proposed_plan')`;

    // The cursor is a visible position. Find its key from the nearer end, skipping the
    // lookup entirely for the first page in either direction.
    const descending = options.beforePosition !== undefined;
    const edge = descending
      ? Math.min(options.beforePosition, totalItems)
      : Math.min(after, totalItems - 1);
    const nearerEnd = edge >= totalItems / 2;
    const order = sql.literal(nearerEnd ? "DESC" : "ASC");
    const boundary =
      edge < 0 || edge >= totalItems
        ? undefined
        : (yield* sql<typeof TimelineKey.Type>`
            SELECT ordinal, turn_item_id ${allItems}
            ORDER BY ordinal ${order}, turn_item_id ${order}
            LIMIT 1 OFFSET ${nearerEnd ? totalItems - 1 - edge : edge}`)[0];

    const direction = sql.literal(descending ? "DESC" : "ASC");
    const past = sql.literal(descending ? "<" : ">");
    const through = sql.literal(descending ? ">=" : "<=");
    const cursor = boundary && sql`(${boundary.ordinal}, ${boundary.turn_item_id})`;
    const keys = yield* sql<typeof TimelineKey.Type>`
      SELECT ordinal, turn_item_id ${matches}
      ${cursor ? sql`AND (ordinal, turn_item_id) ${past} ${cursor}` : sql``}
      ORDER BY ordinal ${direction}, turn_item_id ${direction}
      LIMIT ${Math.min(totalItems, options.limit) + 1}`;
    const hasOppositePage =
      cursor !== undefined &&
      (activity ||
        (yield* sql`
          SELECT 1 ${matches}
          AND (ordinal, turn_item_id) ${through} ${cursor} LIMIT 1`).length > 0);

    // Count disjoint intervals on the covering index, excluding the previous message
    // and including the current one. The item id breaks ordinal ties in both directions.
    const selected = keys.slice(0, options.limit);
    const intervals = activity
      ? []
      : selected.map((to, i) => ({ from: selected[i - 1] ?? boundary, to }));
    const distances =
      intervals.length === 0
        ? []
        : yield* sql<{ distance: number }>`
            SELECT (
              SELECT COUNT(*) ${allItems}
                AND (ordinal, turn_item_id) ${past} (
                  COALESCE(json_extract(gap.value, '$.from.ordinal'), ${descending ? Number.POSITIVE_INFINITY : -1}),
                  json_extract(gap.value, '$.from.turn_item_id'))
                AND (ordinal, turn_item_id) ${through} (
                  json_extract(gap.value, '$.to.ordinal'), json_extract(gap.value, '$.to.turn_item_id'))
            ) AS distance
            FROM json_each(${yield* encodeTimelineIntervals(intervals)}) AS gap
            ORDER BY gap.key`;
    let position = edge;
    const page: Array<Omit<TimelineIndexRow, "item"> & { position: number }> = [];
    for (const [i, key] of selected.entries()) {
      position += (descending ? -1 : 1) * (distances[i]?.distance ?? 1);
      if (position <= after) break;
      page.push({
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make(key.turn_item_id),
        position,
        visibility: "local",
      });
    }
    if (descending) page.reverse();
    return {
      page,
      totalItems,
      hasEarlier: descending ? keys.length > page.length : hasOppositePage,
      hasMore: descending ? hasOppositePage : keys.length > page.length,
    };
  });

  const getTimelinePage: ProjectionStoreV2Shape["getTimelinePage"] = (threadId, options) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          // With crossed bounds or a zero-size backward page the two flags use different cursors.
          const { afterPosition = -1, beforePosition } = options;
          const local =
            options.attachmentId === undefined &&
            Number.isSafeInteger(options.limit) &&
            options.limit >= 0 &&
            Number.isSafeInteger(afterPosition) &&
            afterPosition >= -1 &&
            (beforePosition === undefined ||
              (options.limit > 0 &&
                beforePosition > afterPosition &&
                (beforePosition === Number.POSITIVE_INFINITY ||
                  Number.isSafeInteger(beforePosition))))
              ? yield* openLocalTimeline(threadId)
              : null;
          const whole = Effect.gen(function* () {
            const index = yield* readSnapshotTimelineIndex(threadId, false);
            const attachmentOwners =
              options.attachmentId === undefined
                ? undefined
                : new Set(
                    (yield* sql<{ thread_id: string; turn_item_id: string }>`
          SELECT item.thread_id, item.turn_item_id
          FROM orchestration_v2_projection_turn_items AS item,
            json_each(item.payload_json, '$.attachments') AS attachment
          WHERE item.thread_id IN ${sql.in([...new Set(index.visible.map((row) => row.sourceThreadId))])}
            AND item.type = 'user_message'
            AND json_extract(attachment.value, '$.id') = ${options.attachmentId}`).map(
                      (row) => `${row.thread_id}:${row.turn_item_id}`,
                    ),
                  );
            const inView = index.visible
              .map((row, position) => ({ ...row, position }))
              .filter((row) =>
                options.itemId === undefined
                  ? options.view === "activity" ||
                    ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type)
                  : row.sourceItemId === options.itemId,
              )
              .filter(
                (row) => attachmentOwners?.has(`${row.sourceThreadId}:${row.sourceItemId}`) ?? true,
              );
            const before = options.beforePosition ?? Number.POSITIVE_INFINITY;
            const matching =
              options.itemId === undefined
                ? inView.filter(
                    (row) => row.position > (options.afterPosition ?? -1) && row.position < before,
                  )
                : inView;
            const page =
              options.beforePosition === undefined
                ? matching.slice(0, options.limit)
                : matching.slice(Math.max(0, matching.length - options.limit));
            const pageStart = page[0]?.position ?? (options.afterPosition ?? -1) + 1;
            return {
              page,
              totalItems: index.visible.length,
              hasMore:
                options.beforePosition === undefined
                  ? matching.length > page.length
                  : (inView.at(-1)?.position ?? -1) >= before,
              hasEarlier: (inView[0]?.position ?? Number.POSITIVE_INFINITY) < pageStart,
            };
          });
          const { page, totalItems, hasMore, hasEarlier } =
            local === null ? yield* whole : yield* readLocalTimelinePage(local, options);
          const sources = yield* encodeTimelineSources(
            page
              .filter((row) => row.synthetic === undefined)
              .map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
          );
          const payloads = yield* sql<{
            thread_id: string;
            turn_item_id: string;
            payload_json: string;
          }>`
          SELECT item.thread_id, item.turn_item_id, item.payload_json
          FROM orchestration_v2_projection_turn_items item JOIN json_each(${sources}) wanted
          ON item.thread_id = json_extract(wanted.value, '$.threadId')
            AND item.turn_item_id = json_extract(wanted.value, '$.id')`;
          const byIdentity = new Map(
            payloads.map((row) => [`${row.thread_id}:${row.turn_item_id}`, row.payload_json]),
          );
          const items = yield* Effect.forEach(page, (row) =>
            Effect.gen(function* () {
              if (row.synthetic !== undefined)
                return {
                  position: row.position,
                  sourceThreadId: row.sourceThreadId,
                  sourceItemId: row.sourceItemId,
                  visibility: row.visibility,
                  item: row.synthetic,
                };
              const payload = byIdentity.get(`${row.sourceThreadId}:${row.sourceItemId}`);
              if (payload === undefined)
                return yield* new ProjectionStoreReadError({
                  threadId,
                  cause: "Timeline item disappeared during snapshot",
                });
              const item = yield* decodeTurnItemPayload(payload).pipe(
                Effect.mapError(
                  (cause) => new ProjectionStoreReadError({ threadId: row.sourceThreadId, cause }),
                ),
              );
              return {
                position: row.position,
                sourceThreadId: row.sourceThreadId,
                sourceItemId: row.sourceItemId,
                visibility: row.visibility,
                item,
              };
            }),
          );
          return { items, totalItems, hasMore, hasEarlier };
        }),
      )
      .pipe(Effect.mapError(snapshotReadError(threadId)));

  return { getThreadHistoryPage, getTimelinePage };
}

import {
  OrchestrationV2ProjectedTurnItemJson,
  OrchestrationV2ThreadProjectionJson,
  OrchestrationV2TurnItemJson,
} from "@liverary/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { yieldToHostTimer } from "./hostYield.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./orchestrationCache.ts";

/**
 * A thread followed live keeps every item it streams, so its projection can grow
 * to hundreds of MB. Larger ones are not cached; reopening loads the bounded window.
 */
const THREAD_CACHE_MAX_JSON_LENGTH = 4 * 1024 * 1024;

const ROWS_PER_CHUNK = 32;
const WORK_SLICE_MS = 2;

const EncodedRows = Schema.Array(Schema.Unknown);
const ProjectionWithEncodedRows = OrchestrationV2ThreadProjectionJson.mapFields((fields) => ({
  ...fields,
  messages: EncodedRows,
  runs: EncodedRows,
  turnItems: EncodedRows,
  visibleTurnItems: EncodedRows,
}));
const encodeFullEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredOrchestrationThreadSnapshot.mapFields((fields) => ({
      ...fields,
      snapshot: fields.snapshot.mapFields((snapshotFields) => ({
        ...snapshotFields,
        projection: ProjectionWithEncodedRows,
      })),
    })),
  ),
);
const encodeMessageChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.messages);
const encodeRunChunk = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson.fields.runs);
// Projection array codecs also filter unknown union members on decode; encode known rows directly.
const encodeTurnItemChunk = Schema.encodeEffect(Schema.Array(OrchestrationV2TurnItemJson));
const encodeVisibleRowHeaders = Schema.encodeEffect(
  Schema.Array(
    OrchestrationV2ProjectedTurnItemJson.mapFields((fields) => ({
      ...fields,
      item: Schema.Unknown,
    })),
  ),
);
const encodeVisibleRowChunk = Schema.encodeEffect(
  Schema.Array(OrchestrationV2ProjectedTurnItemJson),
);

type StoredThread = Pick<
  typeof StoredOrchestrationThreadSnapshot.Type,
  "environmentId" | "threadId" | "snapshot"
>;
type Projection = StoredThread["snapshot"]["projection"];

interface EncodedRow {
  readonly encoded: unknown;
  readonly length: number;
}

/**
 * Thread saves yield while encoding, so they can finish after a later save, a
 * removal, or an environment clear. Those supersede any save still in flight
 * for the thread or environment; only in-flight saves are tracked.
 */
export function makeThreadCacheWriteOrder() {
  const inFlight = new Map<string, { readonly environmentId: string; current: boolean }>();
  const threadKey = (environmentId: string, threadId: string) =>
    `${environmentId}\u0000${threadId}`;
  const supersede = (key: string) => {
    const save = inFlight.get(key);
    if (save === undefined) return;
    save.current = false;
    inFlight.delete(key);
  };
  return {
    save: <A, E, R>(
      environmentId: string,
      threadId: string,
      run: (isLatest: () => boolean) => Effect.Effect<A, E, R>,
    ) =>
      Effect.suspend(() => {
        const key = threadKey(environmentId, threadId);
        supersede(key);
        const save = { environmentId, current: true };
        inFlight.set(key, save);
        return run(() => save.current).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (inFlight.get(key) === save) inFlight.delete(key);
            }),
          ),
        );
      }),
    removeThread: (environmentId: string, threadId: string) => {
      supersede(threadKey(environmentId, threadId));
    },
    clearEnvironment: (environmentId: string) => {
      for (const [key, save] of inFlight) {
        if (save.environmentId === environmentId) supersede(key);
      }
    },
  };
}

/**
 * Turn items, messages, and runs are immutable and the projection reducer keeps
 * unchanged ones by reference, so each encoder caches encoded rows and checks
 * the time slice budget before yielding to the host between chunks.
 * Encodes to none once the rows exceed `maxJsonLength`, before the envelope.
 */
export function makeStoredThreadSnapshotEncoder(options: {
  readonly yieldToHost?: Effect.Effect<void>;
  readonly maxJsonLength?: number;
}) {
  const yieldToHost = options.yieldToHost ?? yieldToHostTimer;
  const maxJsonLength = options.maxJsonLength ?? THREAD_CACHE_MAX_JSON_LENGTH;
  const encodedMessages = new WeakMap<object, EncodedRow>();
  const encodedRuns = new WeakMap<object, EncodedRow>();
  const encodedTurnItems = new WeakMap<object, EncodedRow>();
  const encodedVisibleRows = new WeakMap<object, EncodedRow>();

  return Effect.fnUntraced(function* (stored: StoredThread) {
    let hasWorked = false;
    let sliceStartedMs = yield* Clock.currentTimeMillis;
    let length = 0;
    const encodeRows =
      /* Runs once per thread save inside the traced store call; avoid a span per row list. */
      Effect.fnUntraced(function* <Row extends object>(
        rows: ReadonlyArray<Row>,
        cache: WeakMap<object, EncodedRow>,
        encodeChunk: (
          chunk: ReadonlyArray<Row>,
        ) => Effect.Effect<ReadonlyArray<unknown>, Schema.SchemaError>,
      ) {
        let misses: Array<Row> = [];
        const encodeMisses = Effect.gen(function* () {
          // A host timer per 32 cheap rows can cost more than encoding them; batch within a 2 ms slice.
          if (hasWorked && (yield* Clock.currentTimeMillis) - sliceStartedMs >= WORK_SLICE_MS) {
            yield* yieldToHost;
            sliceStartedMs = yield* Clock.currentTimeMillis;
          }
          hasWorked = true;
          const chunk = yield* encodeChunk(misses);
          chunk.forEach((encoded, index) => {
            const row = { encoded, length: JSON.stringify(encoded).length };
            cache.set(misses[index]!, row);
            length += row.length;
          });
          misses = [];
        });
        for (const row of rows) {
          const cached = cache.get(row);
          if (cached === undefined) misses.push(row);
          else length += cached.length;
          if (misses.length === ROWS_PER_CHUNK) yield* encodeMisses;
          if (length > maxJsonLength) return undefined;
        }
        if (misses.length > 0) yield* encodeMisses;
        if (length > maxJsonLength) return undefined;
        return rows.map((row) => cache.get(row)!.encoded);
      });
    const encodeVisibleRowsChunk = Effect.fnUntraced(function* (
      rows: ReadonlyArray<Projection["visibleTurnItems"][number]>,
    ) {
      // Reuse encoded turnItems only by exact object identity; inherited rows can share IDs.
      const reusedIndices: Array<number> = [];
      const reusedHeaders: Array<
        Omit<Projection["visibleTurnItems"][number], "item"> & { readonly item: unknown }
      > = [];
      const freshIndices: Array<number> = [];
      const freshRows: Array<Projection["visibleTurnItems"][number]> = [];
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        const cachedItem = encodedTurnItems.get(row.item);
        if (cachedItem !== undefined) {
          reusedIndices.push(index);
          reusedHeaders.push({ ...row, item: cachedItem.encoded });
        } else {
          freshIndices.push(index);
          freshRows.push(row);
        }
      }
      if (freshRows.length === 0) return yield* encodeVisibleRowHeaders(reusedHeaders);
      if (reusedHeaders.length === 0) return yield* encodeVisibleRowChunk(freshRows);
      const [encodedReused, encodedFresh] = yield* Effect.all([
        encodeVisibleRowHeaders(reusedHeaders),
        encodeVisibleRowChunk(freshRows),
      ]);
      const combined = new Array<unknown>(rows.length);
      reusedIndices.forEach((targetIndex, i) => {
        combined[targetIndex] = encodedReused[i];
      });
      freshIndices.forEach((targetIndex, i) => {
        combined[targetIndex] = encodedFresh[i];
      });
      return combined;
    });
    const encodeProjectionRows =
      /* Runs once per thread save inside the traced store call. */
      Effect.fnUntraced(function* (projection: Projection) {
        const turnItems = yield* encodeRows(
          projection.turnItems,
          encodedTurnItems,
          encodeTurnItemChunk,
        );
        if (turnItems === undefined) return undefined;
        const visibleTurnItems = yield* encodeRows(
          projection.visibleTurnItems,
          encodedVisibleRows,
          encodeVisibleRowsChunk,
        );
        if (visibleTurnItems === undefined) return undefined;
        const messages = yield* encodeRows(
          projection.messages,
          encodedMessages,
          encodeMessageChunk,
        );
        if (messages === undefined) return undefined;
        const runs = yield* encodeRows(projection.runs, encodedRuns, encodeRunChunk);
        if (runs === undefined) return undefined;
        if (hasWorked) yield* yieldToHost;
        return { ...projection, turnItems, visibleTurnItems, messages, runs };
      });

    const { snapshot } = stored;
    const projection = yield* encodeProjectionRows(snapshot.projection);
    if (projection === undefined) return Option.none<string>();
    const payload = yield* encodeFullEnvelope({
      ...stored,
      schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
      snapshot: { ...snapshot, projection },
    });
    // The rest of the projection is not budgeted row by row; a huge one still stays out.
    return payload.length > maxJsonLength ? Option.none<string>() : Option.some(payload);
  });
}

import { type ProviderThreadId } from "@liverary/contracts";
import {
  type CommandId,
  isDeliveredProviderTurn,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextSourcePoint,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type RunId,
  type ThreadId,
} from "@liverary/contracts";
import { historicalMessage } from "@liverary/provider-core/server/handoffBudget";
import type { IdAllocatorV2 } from "@liverary/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { CommandPolicyV2Shape } from "./CommandPolicy.ts";
import {
  startedByScheduledFreshRun,
  contextBoundaryOrdinal,
  providerThreadsRetiredByCompaction,
} from "./contextBoundary.ts";
import {
  type ContextHandoffServiceV2Shape,
  readInheritedHandoffItems,
  visibleDeltaRunOrdinals,
} from "./ContextHandoffService.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { providerTurnForRun } from "./messageDispatchRecords.ts";
import { mapDispatchError, OrchestratorProjectionError } from "./OrchestratorErrors.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export function providerThreadForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderThread | undefined {
  return run.providerThreadId === null
    ? undefined
    : projection.providerThreads.find((candidate) => candidate.id === run.providerThreadId);
}

export function contextSourcePointForRun(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerTurns" | "attempts"
  >,
  run: OrchestrationV2Run,
): OrchestrationV2ContextSourcePoint {
  const providerThread = providerThreadForRun(projection, run);
  const providerTurn = providerTurnForRun(projection, run);
  return {
    threadId: projection.thread.id,
    runId: run.id,
    ...(run.checkpointId === null ? {} : { checkpointId: run.checkpointId }),
    ...(providerThread?.nativeThreadRef === null || providerThread?.nativeThreadRef === undefined
      ? {}
      : { providerThreadRef: providerThread.nativeThreadRef }),
    ...(providerTurn?.nativeTurnRef === null || providerTurn?.nativeTurnRef === undefined
      ? {}
      : { providerTurnRef: providerTurn.nativeTurnRef }),
  };
}

function handoffSource(
  projection: OrchestrationV2ThreadProjection,
  item: OrchestrationV2TurnItem | undefined,
  run: OrchestrationV2Run | undefined,
) {
  if (item === undefined) {
    return run === undefined
      ? null
      : {
          sourceProviderInstanceId: run.providerInstanceId,
          sourcePoint: contextSourcePointForRun(projection, run),
        };
  }
  const source = projection.providerThreads.find((thread) => thread.id === item.providerThreadId);
  if (source === undefined) return null;
  return {
    sourceProviderInstanceId: source.providerInstanceId,
    sourcePoint: {
      threadId: projection.thread.id,
      turnItemId: item.id,
      ...(source.nativeThreadRef ? { providerThreadRef: source.nativeThreadRef } : {}),
    },
  };
}

export function providerThreadPredatesBoundary(
  providerThread: Pick<OrchestrationV2ProviderThread, "firstRunOrdinal">,
  boundary: number,
): boolean {
  return (
    boundary > 0 &&
    (providerThread.firstRunOrdinal === null || providerThread.firstRunOrdinal < boundary)
  );
}

export function rootProviderThreadsForProvider(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >,
  providerInstanceId: ProviderInstanceId,
  retiredByCompaction: ReadonlySet<ProviderThreadId>,
): ReadonlyArray<OrchestrationV2ProviderThread> {
  const boundary = contextBoundaryOrdinal(projection);
  return projection.providerThreads
    .filter(
      (providerThread) =>
        providerThread.providerInstanceId === providerInstanceId &&
        providerThread.appThreadId === projection.thread.id &&
        providerThread.ownerNodeId === null &&
        !providerThreadPredatesBoundary(providerThread, boundary) &&
        !startedByScheduledFreshRun(projection, providerThread) &&
        !retiredByCompaction.has(providerThread.id),
    )
    .toSorted(
      (left, right) =>
        (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0) ||
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    );
}

function isHandoffSourceRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    // A queued request cancelled before it started never reached any provider.
    (run.status === "cancelled" && run.startedAt !== null)
  );
}

function lastDeliveredRunForProviderThread(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "providerTurns">,
  providerThreadId: OrchestrationV2ProviderThread["id"],
): OrchestrationV2Run | undefined {
  return projection.runs.findLast(
    (run) =>
      isHandoffSourceRun(run) &&
      run.providerThreadId === providerThreadId &&
      (run.status === "completed" ||
        projection.providerTurns.some(
          (turn) => turn.runAttemptId === run.activeAttemptId && isDeliveredProviderTurn(turn),
        )),
  );
}

export interface ProviderHistory {
  readonly boundary: number;
  readonly previous: OrchestrationV2ProviderThread | undefined;
  readonly latestHandoffRun: OrchestrationV2Run | undefined;
  readonly hasCompletedRun: boolean;
  readonly nativeItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly legacyImportItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

export function makeProviderHandoff({
  projectionStore,
  idAllocator,
  commandPolicy,
  contextHandoffService,
}: {
  projectionStore: ProjectionStoreV2Shape;
  idAllocator: IdAllocatorV2["Service"];
  commandPolicy: CommandPolicyV2Shape;
  contextHandoffService: ContextHandoffServiceV2Shape;
}) {
  const providerSessionIdFor = ({
    capabilities,
    providerInstanceId,
    threadId,
  }: {
    readonly capabilities: OrchestrationV2ProviderCapabilities;
    readonly providerInstanceId: ProviderInstanceId;
    readonly threadId: ThreadId;
  }) =>
    capabilities.sessions.supportsMultipleProviderThreadsPerSession
      ? Effect.succeed(idAllocator.derive.providerSession({ providerInstanceId }))
      : idAllocator.allocate.providerSession({ providerInstanceId, threadId });

  const readHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId | null>) =>
    projectionStore
      .getHandoffItems(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readBoundedHandoffItems = (threadId: ThreadId, runIds?: ReadonlyArray<RunId>) =>
    projectionStore
      .getBoundedHandoffItems(threadId, runIds)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const readUnseenNativeHandoffItems = Effect.fn("Orchestrator.readUnseenNativeHandoffItems")(
    function* (
      projection: OrchestrationV2ThreadProjection,
      items: ReadonlyArray<OrchestrationV2TurnItem>,
      target: OrchestrationV2ProviderThread | undefined,
      contextBoundary: number,
    ) {
      const candidates = items.filter((item) => {
        if (item.runId !== null || item.nativeItemRef === null) return false;
        const source = projection.providerThreads.find(
          (thread) => thread.id === item.providerThreadId,
        );
        if (source === undefined || providerThreadPredatesBoundary(source, contextBoundary))
          return false;
        return !(
          target?.nativeThreadRef &&
          source.driver === target.driver &&
          source.nativeThreadRef?.nativeId === target.nativeThreadRef.nativeId
        );
      });
      const targetNativeId = target?.nativeThreadRef?.nativeId;
      if (candidates.length === 0 || targetNativeId === undefined) return candidates;
      const { contextHandoffs } = yield* projectionStore
        .getThreadRecords(projection.thread.id, ["contextHandoffs"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
          ),
        );
      const delivered = new Map(
        contextHandoffs
          .toSorted(
            (left, right) =>
              DateTime.toEpochMillis(left.updatedAt) - DateTime.toEpochMillis(right.updatedAt),
          )
          .flatMap((handoff) =>
            handoff.toProviderThreadId === target?.id &&
            handoff.delivery?.nativeThreadId === targetNativeId &&
            handoff.delivery.status !== "pending"
              ? (handoff.history?.messages ?? [])
                  .filter((message) => handoff.delivery?.itemIds.includes(message.itemId))
                  .map((message) => [message.itemId, message] as const)
              : [],
          ),
      );
      return candidates.filter((item) => {
        const current = historicalMessage(item);
        const previous = delivered.get(item.id);
        return (
          current !== null && (previous?.text !== current.text || previous.role !== current.role)
        );
      });
    },
  );

  const readInheritedItems = (thread: OrchestrationV2AppThread, forDigest = false) =>
    readInheritedHandoffItems(
      forDigest
        ? { ...projectionStore, getBoundedHandoffItems: projectionStore.getHandoffItems }
        : projectionStore,
      thread,
    ).pipe(
      Effect.mapError((cause) => new OrchestratorProjectionError({ threadId: thread.id, cause })),
    );

  const readProviderThreadsRetiredByCompaction = (
    projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "providerThreads" | "runs" | "turnItems"
    >,
  ): Effect.Effect<ReadonlySet<ProviderThreadId>, OrchestratorProjectionError> =>
    new Set(
      projection.providerThreads.flatMap((providerThread) =>
        providerThread.appThreadId === projection.thread.id && providerThread.ownerNodeId === null
          ? [providerThread.providerInstanceId]
          : [],
      ),
    ).size < 2
      ? Effect.succeed(new Set())
      : projectionStore
          .getThreadRecords(projection.thread.id, ["turnItems"], {
            turnItemTypes: ["compaction"],
            turnItemStatuses: ["completed"],
          })
          .pipe(
            Effect.map((records) =>
              providerThreadsRetiredByCompaction(projection, records.turnItems),
            ),
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
            ),
          );
  const readProviderHistory = Effect.fn("Orchestrator.readProviderHistory")(function* (
    projection: OrchestrationV2ThreadProjection,
    previous: OrchestrationV2ProviderThread | undefined,
    boundary: number,
    freshContext: boolean,
  ) {
    const imported = projection.thread.historyOrigin === "v1_import" && boundary === 0;
    const items =
      !freshContext &&
      (imported || projection.providerThreads.some((thread) => thread.nativeThreadRef !== null))
        ? yield* readHandoffItems(projection.thread.id, [null])
        : [];
    return {
      previous,
      boundary,
      latestHandoffRun: projection.runs.findLast(isHandoffSourceRun),
      hasCompletedRun: projection.runs.some((run) => run.status === "completed"),
      legacyImportItems: imported ? items.filter((item) => item.nativeItemRef === null) : [],
      nativeItems:
        items.length === 0
          ? []
          : yield* readUnseenNativeHandoffItems(projection, items, previous, boundary),
    } satisfies ProviderHistory;
  });

  const prepareProviderHandoff = Effect.fn("Orchestrator.prepareProviderHandoff")(
    function* (input: {
      readonly projection: OrchestrationV2ThreadProjection;
      readonly history: ProviderHistory;
      readonly target: OrchestrationV2ProviderThread;
      readonly commandId: CommandId;
      readonly runId: RunId;
      readonly createdBy: OrchestrationV2ContextTransfer["createdBy"];
      readonly now: DateTime.Utc;
      readonly capabilities: OrchestrationV2ProviderCapabilities;
      readonly delivery: "queued" | "immediate";
      readonly includeRuns: boolean;
      readonly inheritedFrom: OrchestrationV2ProviderThread | undefined;
    }) {
      const { projection, history, target, commandId, runId, now } = input;
      const { previous, latestHandoffRun, nativeItems, legacyImportItems, boundary } = history;
      const threadId = projection.thread.id;
      const providerInstanceId = target.providerInstanceId;
      const full = previous?.nativeThreadRef == null;
      const lastDelivered =
        previous === undefined || (!input.includeRuns && nativeItems.length === 0)
          ? undefined
          : lastDeliveredRunForProviderThread(projection, previous.id);
      const coveredRuns =
        !input.includeRuns || latestHandoffRun === undefined
          ? []
          : projection.runs.filter(
              (run) =>
                isHandoffSourceRun(run) &&
                run.ordinal >= boundary &&
                run.ordinal > (lastDelivered?.ordinal ?? 0) &&
                run.ordinal <= latestHandoffRun.ordinal,
            );
      // A rewound side chat can still have its fork history with no remaining local runs.
      const inherited =
        full &&
        boundary === 0 &&
        (coveredRuns.length > 0 || nativeItems.length > 0 || input.inheritedFrom !== undefined)
          ? yield* readInheritedItems(projection.thread)
          : [];
      const source =
        handoffSource(
          projection,
          nativeItems.at(-1),
          coveredRuns.length > 0 ? latestHandoffRun : undefined,
        ) ??
        (inherited.length > 0 && input.inheritedFrom !== undefined
          ? {
              sourceProviderInstanceId: input.inheritedFrom.providerInstanceId,
              sourcePoint: { threadId },
            }
          : null);
      if (source === null) return { handoff: null, coveredRuns, events: [] };
      const { sourceProviderInstanceId, sourcePoint } = source;

      const items = [
        // Inherited history precedes this thread's runs and has its own ordinal space.
        ...inherited,
        ...[
          ...(full && history.hasCompletedRun ? legacyImportItems : []),
          ...nativeItems,
          ...(coveredRuns.length === 0
            ? []
            : yield* readBoundedHandoffItems(
                threadId,
                coveredRuns.map((run) => run.id),
              )),
        ].toSorted(
          (left, right) => left.ordinal - right.ordinal || left.id.localeCompare(right.id),
        ),
      ];
      const dispatchError = mapDispatchError({ commandId, type: "message.dispatch" });
      const transferId = yield* idAllocator.allocate
        .contextTransfer({
          sourceThreadId: threadId,
          targetThreadId: threadId,
          type: "provider_handoff",
        })
        .pipe(dispatchError);
      yield* commandPolicy.ensureContextHandoff({
        commandId,
        threadId,
        providerInstanceId,
        capabilities: input.capabilities,
        strategy: full ? "full_thread_summary" : "delta_context",
      });
      const handoff = yield* contextHandoffService
        .prepareProviderHandoff({
          threadId,
          targetRunId: runId,
          transferId,
          fromProviderThreadIds: Array.from(
            new Set(
              [...coveredRuns, ...nativeItems].flatMap((source) =>
                source.providerThreadId == null ? [] : [source.providerThreadId],
              ),
            ),
          ),
          toProviderThreadId: target.id,
          fromProviderInstanceId: sourceProviderInstanceId,
          toProviderInstanceId: providerInstanceId,
          coveredRunOrdinals: visibleDeltaRunOrdinals(projection, items),
          runs: projection.runs,
          strategy: full ? "full_thread_summary" : "delta_since_target_last_seen",
          items,
          createdAt: now,
        })
        .pipe(dispatchError);
      const transfer: OrchestrationV2ContextTransfer = {
        id: transferId,
        type: "provider_handoff",
        sourceThreadId: threadId,
        targetThreadId: threadId,
        sourcePoint,
        basePoint:
          lastDelivered === undefined || (input.delivery === "queued" && full)
            ? null
            : contextSourcePointForRun(projection, lastDelivered),
        sourceProviderInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: runId,
        status: "consumed",
        resolution: {
          strategy: full ? "portable_context" : "delta_context",
          contextHandoffId: handoff.id,
        },
        createdBy: input.createdBy,
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: now,
      };
      const metadata = { threadId, runId, providerInstanceId, occurredAt: now };
      const events: Array<UnallocatedDomainEvent> = [
        { ...metadata, type: "context-transfer.created", payload: transfer },
        { ...metadata, type: "context-handoff.updated", payload: handoff },
      ];
      return { handoff, coveredRuns, events };
    },
  );

  return {
    providerSessionIdFor,
    readHandoffItems,
    readInheritedItems,
    readProviderThreadsRetiredByCompaction,
    readProviderHistory,
    prepareProviderHandoff,
  };
}

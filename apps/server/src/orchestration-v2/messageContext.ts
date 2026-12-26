import {
  type ProviderThreadId,
  type OrchestrationV2Run,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  RunId,
} from "@liverary/contracts";
import { makeTurnSessionPlan } from "./turnSessionPlan.ts";
import { type MessageCommand } from "./messageDispatchRecords.ts";
import { contextBoundaryOrdinal, startedByScheduledFreshRun } from "./contextBoundary.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { CommandPolicyV2 } from "./CommandPolicy.ts";
import { ContextHandoffServiceV2 } from "./ContextHandoffService.ts";
import { makeForkHandoff } from "./forkHandoff.ts";

import { type UnallocatedDomainEvent } from "./EventSink.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import {
  makeProviderHandoff,
  type ProviderHistory,
  providerThreadPredatesBoundary,
} from "./providerHandoff.ts";
import { OrchestratorDispatchError, mapDispatchError } from "./OrchestratorErrors.ts";

/** Run ordinals can skip values: a queued run moves past newer runs when it starts. */
export function nextRunOrdinal(projection: Pick<OrchestrationV2ThreadProjection, "runs">): number {
  return projection.runs.reduce((max, run) => Math.max(max, run.ordinal), 0) + 1;
}

export function pendingForkTransferForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): OrchestrationV2ContextTransfer | undefined {
  return projection.contextTransfers.find(
    (transfer) =>
      transfer.type === "fork" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

/** A fork transfer still pending when a fresh run starts would bring the parent's context back. */
export function forkTransferSupersededEvent(
  transfer: OrchestrationV2ContextTransfer,
  runId: RunId,
  providerInstanceId: ProviderInstanceId,
  now: DateTime.Utc,
): UnallocatedDomainEvent {
  return {
    type: "context-transfer.updated",
    threadId: transfer.targetThreadId,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: {
      ...transfer,
      status: "superseded",
      error: "Superseded by a fresh session.",
      updatedAt: now,
    },
  };
}

export function pendingMergeBackTransfersForThread(
  projection: Pick<OrchestrationV2ThreadProjection, "contextTransfers" | "thread">,
): ReadonlyArray<OrchestrationV2ContextTransfer> {
  return projection.contextTransfers.filter(
    (transfer) =>
      transfer.type === "merge_back" &&
      transfer.targetThreadId === projection.thread.id &&
      transfer.status === "pending",
  );
}

export function latestContextTransfer(
  transfers: ReadonlyArray<OrchestrationV2ContextTransfer>,
): OrchestrationV2ContextTransfer | undefined {
  return transfers.reduce<OrchestrationV2ContextTransfer | undefined>((latest, transfer) => {
    if (latest === undefined) {
      return transfer;
    }
    return DateTime.toEpochMillis(transfer.updatedAt) >= DateTime.toEpochMillis(latest.updatedAt)
      ? transfer
      : latest;
  }, undefined);
}

function shouldPrepareLegacyImportHandoff(input: {
  readonly hasNativeHistory?: boolean;
  readonly hasCompletedRun: boolean;
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly legacyImportItemCount: number;
}): boolean {
  return (
    input.historyOrigin === "v1_import" &&
    !input.hasNativeHistory &&
    !input.hasCompletedRun &&
    input.legacyImportItemCount > 0
  );
}

export function appendContextHandoffId(
  handoffIds: OrchestrationV2ProviderThread["handoffIds"],
  handoffId: OrchestrationV2ContextHandoff["id"] | null,
): OrchestrationV2ProviderThread["handoffIds"] {
  return handoffId === null ? handoffIds : Array.from(new Set([...handoffIds, handoffId]));
}

/** The provider thread a message continues: the active one, unless a fresh-session schedule run started it or it predates the latest fresh start. */
export function conversationProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
): OrchestrationV2ProviderThread | undefined {
  const active = projection.providerThreads.find(
    (candidate) => candidate.id === projection.thread.activeProviderThreadId,
  );
  if (active === undefined) return active;
  const boundary = contextBoundaryOrdinal(projection);
  // A pre-clear session that is still alive (background work) can become active again on its updates.
  if (
    !startedByScheduledFreshRun(projection, active) &&
    !providerThreadPredatesBoundary(active, boundary)
  ) {
    return active;
  }
  return (
    projection.providerThreads
      .filter(
        (candidate) =>
          candidate.appThreadId === projection.thread.id &&
          candidate.ownerNodeId === null &&
          candidate.lastRunOrdinal !== null &&
          !providerThreadPredatesBoundary(candidate, boundary) &&
          !startedByScheduledFreshRun(projection, candidate),
      )
      .toSorted((left, right) => (right.lastRunOrdinal ?? 0) - (left.lastRunOrdinal ?? 0))[0] ??
    active
  );
}

/** The session that asked a question, when a fresh scheduled run started it: only it knows what the answer is about. */
export function askingScheduledSession(
  projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "runs" | "turnItems">,
  askingProviderThreadId: ProviderThreadId | undefined,
): OrchestrationV2ProviderThread | undefined {
  if (askingProviderThreadId === undefined) return undefined;
  const asking = projection.providerThreads.find(
    (candidate) => candidate.id === askingProviderThreadId,
  );
  return asking !== undefined &&
    startedByScheduledFreshRun(projection, asking) &&
    !providerThreadPredatesBoundary(asking, contextBoundaryOrdinal(projection))
    ? asking
    : undefined;
}

/**
 * Wakes and fresh starts act on the active session; a message continues the conversation. A
 * delegated task's completion goes back to the session its dispatching run ran on, and a resumed
 * run stays on its own.
 */
export function dispatchProviderThread(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "runs" | "turnItems"
  >,
  message: Pick<
    OrchestrationV2ConversationMessage,
    "notification" | "delegatedCompletion" | "askingProviderThreadId"
  > &
    Pick<OrchestrationV2Run, "manualContinuationOfRunId" | "usageLimitContinuationOfRunId">,
  freshContext: boolean,
): OrchestrationV2ProviderThread | undefined {
  if (freshContext || message.notification !== undefined) {
    return projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    );
  }
  const asking = askingScheduledSession(projection, message.askingProviderThreadId);
  if (asking !== undefined) return asking;
  const parentRunId =
    message.delegatedCompletion?.parentRunId ??
    message.manualContinuationOfRunId ??
    message.usageLimitContinuationOfRunId;
  const parentProviderThreadId =
    parentRunId === undefined
      ? undefined
      : projection.runs.find((run) => run.id === parentRunId)?.providerThreadId;
  const parentProviderThread = projection.providerThreads.find(
    (candidate) => candidate.id === parentProviderThreadId,
  );
  return parentProviderThread !== undefined &&
    !providerThreadPredatesBoundary(parentProviderThread, contextBoundaryOrdinal(projection))
    ? parentProviderThread
    : conversationProviderThread(projection);
}

export const makeMessageContext = Effect.gen(function* () {
  const commandPolicy = yield* CommandPolicyV2;
  const contextHandoffService = yield* ContextHandoffServiceV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStoreV2;
  const { planTurnSessions, sessionHasBackgroundWork } = yield* makeTurnSessionPlan;
  const {
    readHandoffItems,
    readInheritedItems,
    readProviderHistory,
    readProviderThreadsRetiredByCompaction,
    prepareProviderHandoff,
    providerSessionIdFor,
  } = makeProviderHandoff({ projectionStore, idAllocator, commandPolicy, contextHandoffService });
  const { prepareFork, prepareMergeBack } = makeForkHandoff({
    projectionStore,
    contextHandoffService,
    commandPolicy,
    readHandoffItems,
    readInheritedItems,
  });

  const prepareMessageContext = Effect.fn("Orchestrator.prepareMessageContext")(function* (input: {
    readonly command: MessageCommand;
    readonly projection: OrchestrationV2ThreadProjection;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly runId: RunId;
    readonly now: DateTime.Utc;
    readonly history: ProviderHistory;
    readonly capabilities: OrchestrationV2ProviderCapabilities | undefined;
    readonly includeRuns: boolean;
    readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
    readonly hasNativeHistory: boolean;
    readonly pendingFork: OrchestrationV2ContextTransfer | undefined;
    readonly pendingMerge: OrchestrationV2ContextTransfer | undefined;
    readonly supersededMerges: ReadonlyArray<OrchestrationV2ContextTransfer>;
  }) {
    const { command, projection, runId, now, history, capabilities, providerThread: base } = input;
    const { threadId, commandId } = command;
    const { providerInstanceId } = base;
    const scope = { threadId, runId, providerInstanceId, occurredAt: now };
    const target = capabilities && {
      command,
      thread: projection.thread,
      runId,
      providerThread: base,
      now,
      capabilities,
    };
    const fork = target && input.pendingFork && (yield* prepareFork(target, input.pendingFork));
    const switched =
      capabilities &&
      (yield* prepareProviderHandoff({
        projection,
        history,
        target: base,
        commandId,
        runId,
        createdBy: command.createdBy,
        now,
        capabilities,
        delivery: "immediate",
        includeRuns: input.includeRuns,
        inheritedFrom:
          input.includeRuns && input.pendingFork === undefined
            ? input.activeProviderThread
            : undefined,
      }).pipe(
        Effect.catchTags({
          CommandPolicyCapabilityUnsupportedError: (cause) =>
            new OrchestratorDispatchError({ commandId, commandType: command.type, cause }),
        }),
      ));
    const prepareImport =
      capabilities === undefined
        ? shouldPrepareLegacyImportHandoff({
            hasNativeHistory: input.hasNativeHistory,
            historyOrigin: projection.thread.historyOrigin,
            hasCompletedRun: history.hasCompletedRun,
            legacyImportItemCount: history.legacyImportItems.length,
          })
        : input.includeRuns &&
          base.nativeThreadRef === null &&
          !history.hasCompletedRun &&
          history.legacyImportItems.length > 0;
    const imported = prepareImport
      ? yield* contextHandoffService
          .prepareLegacyImport({
            threadId,
            targetRunId: runId,
            toProviderThreadId: base.id,
            toProviderInstanceId: providerInstanceId,
            items: history.legacyImportItems,
            createdAt: now,
          })
          .pipe(mapDispatchError(command))
      : null;
    const merge =
      target && input.pendingMerge && (yield* prepareMergeBack(target, input.pendingMerge));
    const handoffs = [fork?.portable, fork?.digest, switched?.handoff, imported];
    const providerThread: OrchestrationV2ProviderThread = {
      ...base,
      ...(capabilities === undefined
        ? {}
        : {
            status: base.status === "error" ? "error" : "active",
            firstRunOrdinal: base.firstRunOrdinal ?? base.lastRunOrdinal,
          }),
      forkedFrom: fork?.forkedFrom ?? base.forkedFrom,
      handoffIds: handoffs.reduce<OrchestrationV2ProviderThread["handoffIds"]>(
        (ids, handoff) => appendContextHandoffId(ids, handoff?.id ?? null),
        base.handoffIds,
      ),
    };
    const events: UnallocatedDomainEvent[] = [];
    if (fork?.started) events.push(fork.started);
    events.push({
      type: "provider-thread.updated",
      threadId,
      providerInstanceId,
      occurredAt: now,
      ...(capabilities === undefined ? { driver: providerThread.driver } : {}),
      payload: providerThread,
    });
    for (const handoff of [fork?.portable, fork?.digest, imported]) {
      if (handoff) events.push({ ...scope, type: "context-handoff.updated", payload: handoff });
    }
    if (switched) events.push(...switched.events);
    if (merge) events.push({ ...scope, type: "context-handoff.updated", payload: merge.handoff });
    for (const superseded of input.supersededMerges) {
      events.push({
        ...scope,
        type: "context-transfer.updated",
        payload: {
          ...superseded,
          status: "superseded",
          error:
            input.pendingMerge === undefined
              ? "Superseded while consuming merge-back transfer."
              : `Superseded by merge-back transfer ${input.pendingMerge.id}.`,
          updatedAt: now,
        },
      });
    }
    if (merge) events.push(merge.consumed);
    const context = fork?.portable ?? switched?.handoff ?? merge?.handoff ?? imported;
    const divider =
      fork?.portable && fork.visibleSource
        ? { handoff: fork.portable, title: "Fork context", coveredRuns: [fork.visibleSource] }
        : switched?.handoff
          ? {
              handoff: switched.handoff,
              title: "Provider handoff",
              coveredRuns: switched.coveredRuns,
            }
          : merge
            ? {
                handoff: merge.handoff,
                title: "Merge-back context",
                coveredRuns: [merge.sourceRun],
              }
            : imported && capabilities
              ? { handoff: imported, title: "Imported context", coveredRuns: [] }
              : null;
    return {
      events,
      contextHandoffId: context?.id ?? null,
      divider,
      sourceSelection: fork?.visibleSource?.modelSelection,
      consumedFork: fork?.consumed,
    };
  });

  return {
    planTurnSessions,
    sessionHasBackgroundWork,
    readHandoffItems,
    readProviderHistory,
    readProviderThreadsRetiredByCompaction,
    prepareProviderHandoff,
    providerSessionIdFor,
    prepareMessageContext,
  };
});

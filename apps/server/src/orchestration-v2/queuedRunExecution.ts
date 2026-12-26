import { startedByScheduledFreshRun } from "./contextBoundary.ts";
import {
  CommandId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
} from "@liverary/contracts";
import type { IdAllocatorV2 } from "@liverary/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { CheckpointServiceV2 } from "./CheckpointService.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { OrchestratorDispatchError } from "./OrchestratorErrors.ts";
import { followsCurrentConversation } from "./QueuedRunOrder.ts";
import type { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import { pendingProviderThread } from "./messageDispatchRecords.ts";
import {
  providerThreadPredatesBoundary,
  rootProviderThreadsForProvider,
} from "./providerHandoff.ts";

export const readQueuedExecution = Effect.fn("Orchestrator.readQueuedExecution")(function* (
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "nodes" | "attempts" | "turnItems" | "providerThreads" | "checkpointScopes"
  >,
  queuedRun: OrchestrationV2Run,
  queuedMessage: OrchestrationV2ConversationMessage | undefined,
) {
  const commandId = CommandId.make(`command:system:start-queued:${queuedRun.id}`);
  const rootNodeId = queuedRun.rootNodeId;
  const attemptId = queuedRun.activeAttemptId;
  const providerThreadId = queuedRun.providerThreadId;
  if (rootNodeId === null || attemptId === null || providerThreadId === null) {
    return yield* new OrchestratorDispatchError({
      commandId,
      commandType: "message.dispatch",
      cause: `Queued run ${queuedRun.id} is missing execution identity.`,
    });
  }

  const rootNode = projection.nodes.find((candidate) => candidate.id === rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === attemptId);
  const legacyQueuedTurnItem = projection.turnItems.find(
    (candidate): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
      candidate.type === "user_message" &&
      candidate.runId === queuedRun.id &&
      candidate.messageId === queuedRun.userMessageId,
  );
  const storedProviderThread = projection.providerThreads.find(
    (candidate) => candidate.id === providerThreadId,
  );
  const storedCheckpointScope = projection.checkpointScopes.find(
    (scope) => scope.id === rootNode?.checkpointScopeId,
  );
  if (
    rootNode === undefined ||
    attempt === undefined ||
    queuedMessage === undefined ||
    storedProviderThread === undefined ||
    (rootNode.checkpointScopeId !== null && storedCheckpointScope === undefined)
  ) {
    return yield* new OrchestratorDispatchError({
      commandId,
      commandType: "message.dispatch",
      cause: `Queued run ${queuedRun.id} is missing projection state.`,
    });
  }
  return {
    commandId,
    queuedRun,
    queuedMessage,
    rootNode,
    attempt,
    legacyQueuedTurnItem,
    storedProviderThread,
    storedCheckpointScope,
  };
});

type QueuedExecution = Effect.Success<ReturnType<typeof readQueuedExecution>>;

// A fresh start can only use its own still-unclaimed reservation. A normal
// turn can follow a native conversation that advanced while it waited.
export function queuedProviderThreadFor({
  projection,
  execution,
  activeProviderThread,
  contextBoundary,
  derive,
  driver,
  retiredByCompaction,
  now,
}: {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "providerThreads" | "thread" | "runs" | "turnItems"
  >;
  readonly execution: QueuedExecution;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly contextBoundary: number;
  readonly derive: IdAllocatorV2["Service"]["derive"];
  readonly driver: OrchestrationV2ProviderThread["driver"];
  readonly retiredByCompaction: ReadonlySet<ProviderThreadId>;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  const { queuedMessage, queuedRun, storedProviderThread } = execution;
  const { providerInstanceId } = queuedRun;
  const freshContext = queuedRun.freshContext === true;
  const sameProvider = storedProviderThread.providerInstanceId === providerInstanceId;
  if (freshContext) {
    if (
      sameProvider &&
      storedProviderThread.firstRunOrdinal === null &&
      storedProviderThread.nativeThreadRef === null
    ) {
      return storedProviderThread;
    }
  } else {
    const active =
      activeProviderThread?.providerInstanceId === providerInstanceId
        ? activeProviderThread
        : undefined;
    // An earlier queued account switch can resume the shared row instead of this reservation.
    const followsLatestContext =
      followsCurrentConversation(queuedMessage) ||
      !sameProvider ||
      (queuedMessage.notification === undefined &&
        activeProviderThread !== undefined &&
        activeProviderThread.id !== storedProviderThread.id &&
        startedByScheduledFreshRun(projection, storedProviderThread) &&
        !startedByScheduledFreshRun(projection, activeProviderThread)) ||
      retiredByCompaction.has(storedProviderThread.id) ||
      providerThreadPredatesBoundary(storedProviderThread, contextBoundary) ||
      (storedProviderThread.nativeThreadRef === null &&
        active !== undefined &&
        active.nativeThreadRef !== null);
    if (!followsLatestContext) return storedProviderThread;
    if (active && !providerThreadPredatesBoundary(active, contextBoundary)) return active;
    const latest = rootProviderThreadsForProvider(
      projection,
      providerInstanceId,
      retiredByCompaction,
    )[0];
    if (latest) return latest;
  }

  // Never replace another instance's reservation after an edit or a fresh start.
  const suffix = freshContext ? ":fresh" : sameProvider ? "" : `:${providerInstanceId}`;
  return pendingProviderThread(derive, {
    driver,
    nativeThreadId: `pending:${queuedRun.id}${suffix}`,
    threadId: queuedRun.threadId,
    providerInstanceId,
    now,
  });
}

export const prepareQueuedExecution = Effect.fn("Orchestrator.prepareQueuedExecution")(function* ({
  execution,
  thread,
  providerThreadId,
  now,
  checkpointService,
  runtimePolicy,
}: {
  readonly execution: QueuedExecution;
  readonly thread: OrchestrationV2AppThread;
  readonly providerThreadId: ProviderThreadId;
  readonly now: DateTime.Utc;
  readonly checkpointService: CheckpointServiceV2["Service"];
  readonly runtimePolicy: RuntimePolicyV2["Service"];
}) {
  const { queuedRun, storedCheckpointScope, storedProviderThread, rootNode, attempt } = execution;
  const { providerInstanceId } = queuedRun;
  // The thread may have moved between worktree and checkout while this message waited.
  const cwd =
    storedCheckpointScope !== undefined && storedCheckpointScope.cwd === thread.worktreePath
      ? storedCheckpointScope.cwd
      : ((yield* runtimePolicy.resolve({
          includeWorkspace: false,
          thread,
          modelSelection: queuedRun.modelSelection,
        })).cwd ??
        thread.worktreePath ??
        process.cwd());
  const reusable = storedCheckpointScope?.cwd === cwd ? storedCheckpointScope : undefined;
  if (
    reusable &&
    storedProviderThread.id === providerThreadId &&
    attempt.providerInstanceId === providerInstanceId
  )
    return [];
  const checkpointScope =
    reusable ??
    (yield* checkpointService.prepareRootRunScope({
      threadId: thread.id,
      runId: queuedRun.id,
      rootNodeId: rootNode.id,
      providerThreadId,
      cwd,
      createdAt: now,
    }));
  const identity = {
    threadId: thread.id,
    runId: queuedRun.id,
    nodeId: rootNode.id,
    providerInstanceId,
    occurredAt: now,
  };
  return [
    {
      ...identity,
      type: "checkpoint-scope.created",
      payload: { ...checkpointScope, providerThreadId },
    },
    {
      ...identity,
      type: "node.updated",
      payload: { ...rootNode, providerThreadId, checkpointScopeId: checkpointScope.id },
    },
    {
      ...identity,
      type: "run-attempt.updated",
      payload: { ...attempt, providerInstanceId, providerThreadId },
    },
  ] satisfies ReadonlyArray<UnallocatedDomainEvent>;
});

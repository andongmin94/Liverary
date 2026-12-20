import {
  isOrchestrationV2RunTerminal,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type RunId,
} from "@liverary/contracts";
import type * as DateTime from "effect/DateTime";
import { disposeCohort } from "./delegatedCompletion.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";

export function planThreadWorkCancellation(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "attempts" | "nodes" | "subagents" | "thread" | "runtimeRequests"
  >,
  operation: "archive" | "delete",
  now: DateTime.Utc,
  pendingRequestItems: OrchestrationV2ThreadProjection["turnItems"] = [],
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"] = [],
) {
  const runEvents: UnallocatedDomainEvent[] = [];
  const workEvents: UnallocatedDomainEvent[] = [];
  const deliveryEvents: UnallocatedDomainEvent[] = [];
  const cancelled = new Map<RunId, OrchestrationV2Run>();
  const parents = new Map<RunId, OrchestrationV2Run>();
  const tasks = Map.groupBy(
    projection.subagents.filter((task) => task.origin === "app_owned" && task.runId !== null),
    (task) => task.runId,
  );
  const cohortIds = new Set<RunId>();
  for (const run of projection.runs) {
    const cancel =
      operation === "archive"
        ? run.status === "queued" || run.status === "preparing"
        : !isOrchestrationV2RunTerminal(run.status);
    if (cancel) {
      const payload: OrchestrationV2Run = {
        ...run,
        status: "cancelled",
        queuePosition: null,
        completedAt: now,
      };
      cancelled.set(run.id, payload);
      runEvents.push({
        type: "run.updated",
        threadId: run.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload,
      });
    }
    if (run.delegatedCompletion !== undefined) cohortIds.add(run.id);
    if (run.delegatedCompletion !== undefined || tasks.has(run.id)) {
      // Disposing a delivery must not restore the run's status from before the cancellation.
      parents.set(run.id, cancelled.get(run.id) ?? run);
    }
  }
  for (const attempt of projection.attempts) {
    const run = cancelled.get(attempt.runId);
    if (run === undefined || (attempt.status !== "pending" && attempt.status !== "running")) {
      continue;
    }
    workEvents.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: attempt.runId,
      nodeId: attempt.rootNodeId,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  for (const node of projection.nodes) {
    const run = node.runId === null ? undefined : cancelled.get(node.runId);
    if (run === undefined || !["pending", "running", "waiting"].includes(node.status)) {
      continue;
    }
    workEvents.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: node.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...node, status: "cancelled", completedAt: now },
    });
  }

  if (providerTurns.length > 0) {
    const activeRunByAttemptId = new Map(
      projection.attempts.flatMap((attempt) => {
        const run = cancelled.get(attempt.runId);
        return run === undefined ? [] : [[attempt.id, run] as const];
      }),
    );
    for (const providerTurn of providerTurns) {
      const run =
        providerTurn.runAttemptId === null
          ? undefined
          : activeRunByAttemptId.get(providerTurn.runAttemptId);
      if (
        run === undefined ||
        (providerTurn.status !== "pending" && providerTurn.status !== "running")
      ) {
        continue;
      }
      workEvents.push({
        type: "provider-turn.updated",
        threadId: projection.thread.id,
        runId: run.id,
        nodeId: providerTurn.nodeId,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...providerTurn, status: "cancelled", completedAt: now },
      });
    }
  }
  const pendingRequests = projection.runtimeRequests.filter(
    (request) => request.status === "pending",
  );
  if (pendingRequests.length > 0) {
    const pendingRequestIds = new Set(pendingRequests.map((request) => request.id));
    const pendingRequestNodeIds = new Set(pendingRequests.map((request) => request.nodeId));
    for (const request of pendingRequests) {
      workEvents.push({
        type: "runtime-request.updated",
        threadId: projection.thread.id,
        nodeId: request.nodeId,
        occurredAt: now,
        payload: {
          ...request,
          status: "cancelled",
          responseCapability: {
            type: "not_resumable",
            reason:
              operation === "archive" ? "The thread was archived." : "The thread was deleted.",
          },
          resolvedAt: now,
        },
      });
    }
    for (const node of projection.nodes.filter(
      (candidate) =>
        pendingRequestNodeIds.has(candidate.id) &&
        (candidate.runId === null || !cancelled.has(candidate.runId)) &&
        ["pending", "running", "waiting"].includes(candidate.status),
    )) {
      workEvents.push({
        type: "node.updated",
        threadId: projection.thread.id,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        occurredAt: now,
        payload: { ...node, status: "cancelled", completedAt: now },
      });
    }
    for (const item of pendingRequestItems) {
      if (
        (item.type !== "approval_request" && item.type !== "user_input_request") ||
        !pendingRequestIds.has(item.requestId) ||
        !["pending", "running", "waiting"].includes(item.status)
      ) {
        continue;
      }
      workEvents.push({
        type: "turn-item.updated",
        threadId: projection.thread.id,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        occurredAt: now,
        payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
      });
    }
  }

  for (const runId of tasks.keys()) if (runId !== null) cohortIds.add(runId);
  for (const runId of cohortIds) {
    const parent = parents.get(runId);
    if (parent === undefined) continue;
    const plan = disposeCohort(parent, tasks.get(runId) ?? [], "disposed", now);
    deliveryEvents.push(...plan.events);
  }
  return { runEvents, workEvents, deliveryEvents };
}

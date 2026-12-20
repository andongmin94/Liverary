import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadProjection,
} from "@liverary/contracts";
import {
  applyProjectionRecord,
  isThreadActivity,
  upsertById,
} from "@liverary/shared/orchestrationV2Projection";
import { createOrchestrationV2TurnItemVisibility } from "@liverary/shared/orchestrationV2Timeline";
import { applyThreadPullRequestLinkUpdate } from "../sourceControl/threadPullRequests.ts";

export function activeLocalTurnItems(
  projection: OrchestrationV2ThreadProjection,
): Array<OrchestrationV2ProjectedTurnItem> {
  const isVisible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items: projection.turnItems,
  });
  return projection.turnItems.filter(isVisible).map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: item.threadId,
    sourceItemId: item.id,
    item,
  }));
}

export function withLocalVisibleTurnItems(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  return {
    ...projection,
    visibleTurnItems: activeLocalTurnItems(projection),
  };
}

export function emptyProjection<
  Init extends Pick<
    Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }>,
    "payload" | "occurredAt"
  >,
>(event: Init): OrchestrationV2ThreadProjection {
  return {
    thread: event.payload,
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: event.payload.updatedAt,
  };
}

export function applyToProjection(
  projection: OrchestrationV2ThreadProjection,
  event: OrchestrationV2DomainEvent,
): OrchestrationV2ThreadProjection {
  if (event.type === "thread.pull-request-link-updated") {
    return {
      ...projection,
      thread: applyThreadPullRequestLinkUpdate(projection.thread, event.payload),
    };
  }

  // SQL also updates the stored thread timestamp on each non-thread event.
  const base =
    event.type.startsWith("thread.") || !isThreadActivity(event)
      ? projection
      : { ...projection, thread: { ...projection.thread, updatedAt: event.occurredAt } };
  if (event.type === "turn-item.updated") {
    return withLocalVisibleTurnItems({
      ...base,
      updatedAt: event.cleanup === true ? projection.updatedAt : event.occurredAt,
      turnItems: upsertById(base.turnItems, event.payload),
    });
  }
  const next = applyProjectionRecord(base, event);
  switch (event.type) {
    case "run.created":
    case "run.updated":
    case "run-attempt.created":
    case "run-attempt.updated":
      return withLocalVisibleTurnItems(next);
    default:
      return next;
  }
}

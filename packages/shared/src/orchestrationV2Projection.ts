import {
  applyOrchestrationV2ThreadVisit,
  isQueuedProviderThreadPlaceholder,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import { restoreSubagentBodies } from "./orchestrationV2DedupedBodies.ts";

export function upsertById<T extends { readonly id: string }>(
  items: ReadonlyArray<T>,
  next: T,
  merge?: (current: T | undefined, next: T) => T,
): Array<T> {
  const index = items.findIndex((item) => item.id === next.id);
  const value = merge ? merge(index === -1 ? undefined : items[index], next) : next;
  if (index === -1) return [...items, value];
  const updated = [...items];
  updated[index] = value;
  return updated;
}

/** The projection stamps what adapters leave out of the tasks it stores. */
export const pendingBackgroundTasksNeedStamps = (
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) =>
  tasks.some(
    (task) =>
      task.runId === undefined ||
      (task.needsUserAction === true && task.needsUserActionAt === undefined),
  );

/**
 * Adapters resend whole rosters without runs, so a task keeps the run it first appeared under.
 * A wait that needs the user keeps the time it was marked, so a snooze outlasts later runs.
 */
export function attributePendingBackgroundTasks(
  next: OrchestrationV2ProviderThread,
  previous: Pick<OrchestrationV2ProviderThread, "pendingBackgroundTasks"> | undefined,
  event: Pick<OrchestrationV2DomainEvent, "runId" | "occurredAt">,
): OrchestrationV2ProviderThread {
  const tasks = next.pendingBackgroundTasks ?? [];
  if (!pendingBackgroundTasksNeedStamps(tasks)) return next;
  const known = new Map(
    (previous?.pendingBackgroundTasks ?? []).map((task) => [task.taskId, task]),
  );
  return {
    ...next,
    pendingBackgroundTasks: tasks.map((task) => {
      const prior = known.get(task.taskId);
      const owner = task.runId ?? (prior === undefined ? event.runId : prior.runId);
      const markedAt =
        task.needsUserAction !== true
          ? undefined
          : (task.needsUserActionAt ??
            (prior?.needsUserAction === true ? prior.needsUserActionAt : undefined) ??
            DateTime.formatIso(event.occurredAt));
      return {
        ...task,
        ...(owner === undefined ? {} : { runId: owner }),
        ...(markedAt === undefined ? {} : { needsUserActionAt: markedAt }),
      };
    }),
  };
}

export function preserveProviderTurnUsage(
  current: OrchestrationV2ProviderTurn | undefined,
  next: OrchestrationV2ProviderTurn,
): OrchestrationV2ProviderTurn {
  if (next.tokenUsage !== undefined || current?.tokenUsage === undefined) return next;
  return { ...next, tokenUsage: current.tokenUsage };
}

export const RECORDED_RUN_FIELDS = [
  "originCommandId",
  "delegatedCompletion",
  "restartCancelledBackgroundWork",
  "explicitQueue",
] as const satisfies ReadonlyArray<keyof OrchestrationV2Run>;

function preserveRunRecordedFields(
  current: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): OrchestrationV2Run {
  if (current === undefined) return next;
  const updated = { ...next };
  for (const field of RECORDED_RUN_FIELDS) {
    if (next[field] === undefined && current[field] !== undefined) {
      Object.assign(updated, { [field]: current[field] });
    }
  }
  // Only a submission sets the output. A lifecycle write can carry an older value.
  if (current.output !== undefined) updated.output = current.output;
  return updated;
}

function preserveCompletionDelivery(
  current: OrchestrationV2Subagent | undefined,
  next: OrchestrationV2Subagent,
): OrchestrationV2Subagent {
  if (next.completionDelivery !== undefined || current?.completionDelivery === undefined) {
    return next;
  }
  return { ...next, completionDelivery: current.completionDelivery };
}

/** Both replay and live updates persist these records. Each reader builds its own visible rows. */
export function isThreadActivity(event: OrchestrationV2DomainEvent) {
  return (
    event.cleanup !== true &&
    event.type !== "provider-session.attached" &&
    event.type !== "provider-session.updated" &&
    event.type !== "provider-session.detached"
  );
}

export function applyProjectionRecord(
  projection: OrchestrationV2ThreadProjection,
  event: Exclude<
    OrchestrationV2DomainEvent,
    { readonly type: "thread.pull-request-link-updated" | "turn-item.updated" }
  >,
): OrchestrationV2ThreadProjection {
  // Background cleanup and provider session lifecycle events are not thread activity.
  const base = isThreadActivity(event)
    ? { ...projection, updatedAt: event.occurredAt }
    : projection;
  switch (event.type) {
    case "thread.created":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.deleted":
    case "thread.settled":
    case "thread.unsettled":
    case "thread.snoozed":
    case "thread.unsnoozed":
    case "thread.auto-settle-set":
    case "thread.pinned":
    case "thread.unpinned":
    case "thread.pin-reordered":
    case "thread.metadata-updated":
    case "thread.runtime-mode-updated":
    case "thread.interaction-mode-updated":
    case "thread.model-selection-updated":
    case "thread.provider-switched":
    case "thread.guest-share-updated":
    case "thread.active-reordered":
    case "thread.tags-updated":
    case "thread.tool-overrides-updated":
    case "thread.pull-request-synced":
    case "thread.issue-synced":
      return {
        ...projection,
        thread: event.payload,
        updatedAt: event.payload.updatedAt,
      };
    case "thread.visited":
    case "thread.marked-unread":
      return {
        ...projection,
        thread: event.payload,
      };
    case "thread.visit-recorded":
      return {
        ...projection,
        thread: applyOrchestrationV2ThreadVisit(projection.thread, event.payload),
      };
    case "run.created":
    case "run.updated":
      return { ...base, runs: upsertById(base.runs, event.payload, preserveRunRecordedFields) };
    case "run.background-work-cancelled":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId
            ? {
                ...run,
                restartCancelledBackgroundWork: event.payload.restartCancelledBackgroundWork,
              }
            : run,
        ),
      };
    case "run.output-submitted":
      return {
        ...base,
        runs: base.runs.map((run) =>
          run.id === event.payload.runId ? { ...run, output: event.payload.output } : run,
        ),
      };
    case "run-attempt.created":
    case "run-attempt.updated":
      return { ...base, attempts: upsertById(base.attempts, event.payload) };
    case "node.updated":
      return { ...base, nodes: upsertById(base.nodes, event.payload) };
    case "subagent.updated":
      return {
        ...base,
        subagents: upsertById(base.subagents, event.payload, (previous, next) =>
          preserveCompletionDelivery(previous, restoreSubagentBodies(next, previous)),
        ),
      };
    case "provider-session.attached":
    case "provider-session.updated":
      return {
        ...projection,
        providerSessions: upsertById(projection.providerSessions, event.payload),
      };
    case "provider-session.detached":
      return {
        ...projection,
        providerSessions: projection.providerSessions.filter(
          (session) => session.id !== event.payload.providerSessionId,
        ),
      };
    case "provider-thread.updated":
      return {
        ...base,
        thread:
          event.payload.appThreadId === base.thread.id &&
          !isQueuedProviderThreadPlaceholder(event.payload)
            ? { ...base.thread, activeProviderThreadId: event.payload.id }
            : base.thread,
        providerThreads: upsertById(base.providerThreads, event.payload, (previous, next) =>
          attributePendingBackgroundTasks(next, previous, event),
        ),
      };
    case "provider-turn.updated":
      return {
        ...base,
        providerTurns: upsertById(base.providerTurns, event.payload, preserveProviderTurnUsage),
      };
    case "runtime-request.updated":
      return { ...base, runtimeRequests: upsertById(base.runtimeRequests, event.payload) };
    case "message.updated":
      return { ...base, messages: upsertById(base.messages, event.payload) };
    case "plan.updated":
      return { ...base, plans: upsertById(base.plans, event.payload) };

    case "checkpoint-scope.created":
      return { ...base, checkpointScopes: upsertById(base.checkpointScopes, event.payload) };
    case "checkpoint.captured":
      return { ...base, checkpoints: upsertById(base.checkpoints, event.payload) };
    case "checkpoint.rollback-requested":
      return base;
    case "context-handoff.updated":
      return { ...base, contextHandoffs: upsertById(base.contextHandoffs, event.payload) };
    case "context-transfer.created":
    case "context-transfer.updated":
      return { ...base, contextTransfers: upsertById(base.contextTransfers, event.payload) };
  }
}

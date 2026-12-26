import type { delegatedDeliveryStartRetry } from "./RestartBackgroundNote.ts";
type RetryPlan = ReturnType<typeof delegatedDeliveryStartRetry>;
import type {
  MessageId,
  NodeId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DelegatedCompletionCohort,
  OrchestrationV2DelegatedCompletionDelivery,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import {
  isOrchestrationV2RunLive as isLiveRun,
  isOrchestrationV2RunTerminal,
} from "@liverary/contracts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "messages" | "subagents"
>;

export function isTerminalDelegatedTaskStatus(
  status: OrchestrationV2Subagent["status"] | OrchestrationV2Run["status"],
) {
  return status !== "rolled_back" && isOrchestrationV2RunTerminal(status);
}

export function delegatedTaskTerminalStatus(status: OrchestrationV2Run["status"]) {
  if (status === "rolled_back") return "cancelled" as const;
  return isTerminalDelegatedTaskStatus(status) ? status : null;
}

const DELEGATED_RESULT_INLINE_BYTES = 16_000;

export function delegatedCompletionWakeDetail(
  taskIds: ReadonlyArray<string>,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
): string {
  let remainingBytes = DELEGATED_RESULT_INLINE_BYTES;
  return taskIds
    .map((taskId) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      // A follow-up gets a fresh task id; the child thread links it to the task delegate_task returned.
      const thread = task?.childThreadId == null ? "" : ` in child thread ${task.childThreadId}`;
      const label = `Delegated task ${taskId}${task?.title == null ? "" : ` (${task.title})`}${thread}${task === undefined ? " reached a terminal state" : ` [${task.status}]`}`;
      if (task?.result != null) {
        const detail = `${label}:\n${task.result}`;
        const bytes = Buffer.byteLength(detail);
        if (bytes <= remainingBytes) {
          remainingBytes -= bytes;
          return detail;
        }
      }
      return `${label}. Use task_status with taskId ${taskId} to read the result.`;
    })
    .join("\n\n");
}

export function deliveryRecords(
  projection: Pick<Projection, "messages" | "runs">,
  delivery: OrchestrationV2DelegatedCompletionDelivery | null | undefined,
) {
  const message =
    delivery == null ? undefined : projection.messages.find((row) => row.id === delivery.messageId);
  const run =
    message?.runId == null ? undefined : projection.runs.find((row) => row.id === message.runId);
  return { message, run };
}

export function updateDeliveryMessage(
  message: OrchestrationV2ConversationMessage,
  parentRunId: RunId,
  delivery: OrchestrationV2DelegatedCompletionDelivery,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  now: DateTime.Utc,
): OrchestrationV2ConversationMessage {
  const { taskIds, generation } = delivery;
  return {
    ...message,
    text: delegatedCompletionWakeDetail(taskIds, tasks),
    delegatedCompletion: { parentRunId, generation, taskIds },
    updatedAt: now,
  };
}

function isResolved(task: OrchestrationV2Subagent) {
  const state = task.completionDelivery?.state;
  return state === "acknowledged" || state === "delivered" || state === "disposed";
}

function canWakeParent(task: OrchestrationV2Subagent, parent: OrchestrationV2Run) {
  return task.completionWake === "always" || !isLiveRun(parent);
}

function withDeliveryState(
  task: OrchestrationV2Subagent,
  state: "claimed" | "pending" | "delivered" | "disposed",
): OrchestrationV2Subagent {
  return { ...task, completionDelivery: { state, observedByRunId: null } };
}

export function completionTaskEvent(
  task: OrchestrationV2Subagent,
  occurredAt: DateTime.Utc,
  runId = task.runId,
): UnallocatedDomainEvent {
  return {
    type: "subagent.updated",
    threadId: task.threadId,
    ...(runId === null ? {} : { runId }),
    nodeId: task.id,
    driver: task.driver,
    providerInstanceId: task.providerInstanceId,
    occurredAt,
    payload: task,
  };
}

export function completionParentEvent(
  parent: OrchestrationV2Run,
  occurredAt: DateTime.Utc,
): UnallocatedDomainEvent {
  return {
    type: "run.updated",
    threadId: parent.threadId,
    runId: parent.id,
    ...(parent.rootNodeId === null ? {} : { nodeId: parent.rootNodeId }),
    providerInstanceId: parent.providerInstanceId,
    occurredAt,
    payload: parent,
  };
}

interface DeliveryPlan {
  readonly task: OrchestrationV2Subagent;
  readonly parentRun?: OrchestrationV2Run;
  readonly message?: OrchestrationV2ConversationMessage;
  readonly offer: boolean;
}

export function delegatedCompletionPlanEvents(
  { parentRun, message }: Pick<DeliveryPlan, "parentRun" | "message">,
  occurredAt: DateTime.Utc,
): ReadonlyArray<UnallocatedDomainEvent> {
  if (!parentRun) return [];
  const events = [completionParentEvent(parentRun, occurredAt)];
  if (message) {
    events.push({
      type: "message.updated",
      threadId: parentRun.threadId,
      ...(message.runId === null ? {} : { runId: message.runId }),
      ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
      providerInstanceId: parentRun.providerInstanceId,
      occurredAt,
      payload: message,
    });
  }
  return events;
}

// Local and linked tasks change the parent in the same order. A remote
// provider thread belongs to the other environment and never replaces a local one.
export function delegatedTaskEvents(
  records: Pick<OrchestrationV2ThreadProjection, "nodes" | "turnItems">,
  update: Pick<DeliveryPlan, "task" | "parentRun" | "message">,
): ReadonlyArray<UnallocatedDomainEvent> {
  const { task } = update;
  const { threadId, driver, status, updatedAt: occurredAt, completedAt } = task;
  const scope = { threadId, driver, occurredAt };
  const events: UnallocatedDomainEvent[] = [
    {
      ...scope,
      type: "subagent.updated",
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      payload: task,
    },
    ...delegatedCompletionPlanEvents(update, occurredAt),
  ];
  const node = records.nodes.find((row) => row.id === task.id);
  if (node !== undefined) {
    events.push({
      ...scope,
      type: "node.updated",
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      payload: {
        ...node,
        status,
        completedAt,
        ...(task.remoteChild === undefined ? { providerThreadId: task.providerThreadId } : {}),
      },
    });
  }
  const item = records.turnItems.find(
    (row) => row.type === "subagent" && row.subagentId === task.id,
  );
  if (item?.type === "subagent") {
    events.push({
      ...scope,
      type: "turn-item.updated",
      ...(item.runId === null ? {} : { runId: item.runId }),
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      payload: { ...item, status, result: task.result, completedAt, updatedAt: occurredAt },
    });
  }
  return events;
}

type DeliveryOutcome =
  | { readonly type: "accepted"; readonly messageId: MessageId; readonly now: DateTime.Utc }
  | { readonly type: "ended"; readonly run: OrchestrationV2Run; readonly retryPlan?: RetryPlan };

export function makeDelegatedCompletionPlanner<E>(
  allocateMessageId: (threadId: ThreadId) => Effect.Effect<MessageId, E>,
) {
  const reserve = (parent: OrchestrationV2Run, taskIds: ReadonlyArray<NodeId>) => {
    const cohort = parent.delegatedCompletion;
    const generation = cohort?.nextGeneration ?? 1;
    return allocateMessageId(parent.threadId).pipe(
      Effect.map((messageId): OrchestrationV2DelegatedCompletionCohort => ({
        ...cohort,
        disposition: "open",
        nextGeneration: generation + 1,
        delivery: { generation, messageId, taskIds },
      })),
    );
  };

  const planDelegatedCompletionDelivery = Effect.fn(
    "orchestrationV2.planDelegatedCompletionDelivery",
  )(function* (input: {
    readonly parentProjection: Projection;
    readonly parentRun: OrchestrationV2Run | undefined;
    readonly task: OrchestrationV2Subagent;
    readonly now: DateTime.Utc;
  }): Effect.fn.Return<DeliveryPlan, E> {
    const { task, parentRun, parentProjection, now } = input;
    if (isResolved(task)) return { task, offer: false };
    const { thread } = parentProjection;
    const cohort = parentRun?.delegatedCompletion;
    if (
      !parentRun ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      (cohort !== undefined && cohort.disposition !== "open")
    ) {
      return { task: withDeliveryState(task, "disposed"), offer: false };
    }
    // A settled-only task still has a blocking wait on its live spawning turn.
    if (!canWakeParent(task, parentRun)) return { task, offer: false };
    if (!cohort?.delivery) {
      return {
        task: withDeliveryState(task, "claimed"),
        parentRun: { ...parentRun, delegatedCompletion: yield* reserve(parentRun, [task.id]) },
        offer: true,
      };
    }
    const { delivery } = cohort;
    const { run, message } = deliveryRecords(parentProjection, delivery);
    // Once delivery starts, only its acceptance or terminal event can reserve a successor.
    if (run && (run.status !== "queued" || run.userMessageId !== delivery.messageId)) {
      return { task: withDeliveryState(task, "pending"), offer: false };
    }
    const next = { ...delivery, taskIds: Array.from(new Set([...delivery.taskIds, task.id])) };
    return {
      task: withDeliveryState(task, "claimed"),
      parentRun: { ...parentRun, delegatedCompletion: { ...cohort, delivery: next } },
      ...(run && message
        ? {
            message: updateDeliveryMessage(
              message,
              parentRun.id,
              next,
              parentProjection.subagents.map((row) => (row.id === task.id ? task : row)),
              now,
            ),
          }
        : {}),
      offer: run === undefined,
    };
  });

  const settleTasks = Effect.fn("Orchestrator.settleDelegatedTasks")(function* (
    projection: Pick<Projection, "thread" | "subagents">,
    parentRun: OrchestrationV2Run,
    cohort: OrchestrationV2DelegatedCompletionCohort,
    taskIds: ReadonlySet<NodeId>,
    state: "accepted" | "cancelled" | "ended" | "reopened",
    now: DateTime.Utc,
    retryPlan?: RetryPlan,
  ) {
    const canReserve =
      cohort.delivery == null &&
      cohort.disposition === "open" &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null;
    const pending: NodeId[] = [];
    const events: UnallocatedDomainEvent[] = [];
    let reopened = false;
    let retryDelayMs: number | undefined;
    for (const task of projection.subagents) {
      const owned = task.origin === "app_owned" && task.runId === parentRun.id;
      const selected =
        taskIds.has(task.id) &&
        (state === "accepted" || owned) &&
        task.completionDelivery?.state === (state === "reopened" ? "delivered" : "claimed");
      if (selected && state === "reopened") reopened = true;
      const retryTask = selected && retryPlan?.retryTaskIds.has(task.id) === true;
      if (retryTask) retryDelayMs = retryPlan.delayMs;
      const retry = selected && (state === "cancelled" || state === "reopened" || retryTask);
      // Acceptance can arrive mid-turn. A terminal wake also releases settled-only siblings.
      const reserveTask =
        canReserve &&
        owned &&
        (task.completionDelivery?.state === "pending" || retry) &&
        isTerminalDelegatedTaskStatus(task.status) &&
        (state !== "accepted" || canWakeParent(task, parentRun));
      if (!reserveTask && !selected) continue;
      if (reserveTask) pending.push(task.id);
      const next = reserveTask ? "claimed" : retry ? "pending" : "delivered";
      events.push(
        completionTaskEvent(
          { ...withDeliveryState(task, next), updatedAt: now },
          now,
          parentRun.id,
        ),
      );
    }
    if (state === "reopened" && !reopened) return;
    const delegatedCompletion = pending.length > 0 ? yield* reserve(parentRun, pending) : cohort;
    const updated = { ...parentRun, delegatedCompletion };
    // Acceptance is scoped to the parent run, while the terminal event carries its root node.
    events.push(
      state === "accepted"
        ? {
            type: "run.updated",
            threadId: parentRun.threadId,
            runId: parentRun.id,
            providerInstanceId: parentRun.providerInstanceId,
            occurredAt: now,
            payload: updated,
          }
        : completionParentEvent(updated, now),
    );
    return { retryDelayMs, events, parentRunId: parentRun.id, offer: pending.length > 0 };
  });

  const settleDelegatedDelivery = Effect.fn("Orchestrator.settleDelegatedDelivery")(function* (
    projection: Projection,
    outcome: DeliveryOutcome,
  ) {
    const messageId = outcome.type === "accepted" ? outcome.messageId : outcome.run.userMessageId;
    const ownership = projection.messages.find((row) => row.id === messageId)?.delegatedCompletion;
    if (!ownership) return;
    const parentRun = projection.runs.find((run) => run.id === ownership.parentRunId);
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      !parentRun ||
      !cohort ||
      !delivery ||
      delivery.messageId !== messageId ||
      delivery.generation !== ownership.generation ||
      (outcome.type === "accepted" && cohort.disposition !== "open")
    )
      return;

    const now = outcome.type === "accepted" ? outcome.now : yield* DateTime.now;
    return yield* settleTasks(
      projection,
      parentRun,
      { ...cohort, delivery: null },
      new Set(delivery.taskIds),
      outcome.type === "accepted"
        ? "accepted"
        : outcome.run.status === "cancelled"
          ? "cancelled"
          : "ended",
      now,
      outcome.type === "ended" ? outcome.retryPlan : undefined,
    );
  });
  return { planDelegatedCompletionDelivery, settleDelegatedDelivery, settleTasks };
}

export function disposeDelegatedDelivery(input: {
  readonly projection: Pick<Projection, "runs" | "messages" | "subagents">;
  readonly parentRunId: RunId;
  readonly disposition: "stopped" | "disposed";
  readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
  readonly keepTransferredReply?: boolean;
  readonly now: DateTime.Utc;
}) {
  const { projection, parentRunId, disposition, interruptedWakeTaskIds, now } = input;
  const parent = projection.runs.find((run) => run.id === parentRunId);
  if (!parent) return;
  const tasks = projection.subagents.filter(
    (task) => task.origin === "app_owned" && task.runId === parentRunId,
  );
  if (!parent.delegatedCompletion && tasks.length === 0) return;
  const { events, keepSiblings } = disposeCohort(
    parent,
    tasks,
    disposition,
    now,
    interruptedWakeTaskIds,
    input.keepTransferredReply,
  );
  const { run } = deliveryRecords(projection, parent.delegatedCompletion?.delivery);
  return { events, queuedRun: !keepSiblings && run?.status === "queued" ? run : undefined };
}

export function disposeCohort(
  parent: OrchestrationV2Run,
  tasks: ReadonlyArray<OrchestrationV2Subagent>,
  disposition: "stopped" | "disposed",
  now: DateTime.Utc,
  interruptedWakeTaskIds?: ReadonlyArray<NodeId>,
  keepTransferredReply = false,
) {
  const cohort = parent.delegatedCompletion;
  // Interrupting just a wake leaves other outstanding results for its terminal handler.
  const interrupted =
    interruptedWakeTaskIds && cohort?.disposition === "open"
      ? new Set(interruptedWakeTaskIds)
      : undefined;
  const events: UnallocatedDomainEvent[] = [];
  let keepSiblings = keepTransferredReply;
  for (const task of tasks) {
    if (isResolved(task)) continue;
    if (interrupted && !interrupted.has(task.id)) {
      keepSiblings = true;
      continue;
    }
    events.push(
      completionTaskEvent({ ...withDeliveryState(task, "disposed"), updatedAt: now }, now),
    );
  }
  const delegatedCompletion: OrchestrationV2DelegatedCompletionCohort =
    keepSiblings && cohort
      ? cohort
      : {
          disposition: cohort?.disposition === "disposed" ? "disposed" : disposition,
          nextGeneration: cohort?.nextGeneration ?? 1,
          delivery: null,
        };
  return {
    events: [completionParentEvent({ ...parent, delegatedCompletion }, now), ...events],
    keepSiblings,
  };
}

import {
  isCompactionCommandMessage,
  type RunId,
  ORCHESTRATION_V2_ACTIVE_RUN_STATUSES as ACTIVE_RUN_STATUSES,
  OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts";
import { providerTurnForRun } from "./messageDispatchRecords.ts";
import { backgroundWorkHoldsCompletion } from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { followUpOwnerRun } from "./CommandPolicy.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import { mapDispatchError } from "./OrchestratorErrors.ts";

// Provider wakes can start follow-up work; monitor updates only report progress.
// Dispatch takes the parent's lock for follow-ups because intake writes the parent.
export function mayStartSubagentFollowup(
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
): boolean {
  if (command.scheduledTaskId !== undefined || command.restartContinuationOfRunId !== undefined)
    return false;
  if (isCompactionCommandMessage({ role: "user", ...command })) return false;
  if (command.notification !== undefined)
    return (
      command.notification.source.kind !== "monitor" || command.notification.outcome !== "updated"
    );
  return (
    command.createdBy === "user" ||
    command.creationSource === "mcp" ||
    command.usageLimitContinuationOfRunId !== undefined
  );
}

export const makeSubagentFollowupRecorder = Effect.fn("Orchestrator.makeSubagentFollowupRecorder")(
  function* ({
    emit,
    nextTurnItemOrdinal,
  }: Pick<Effect.Success<typeof makeCommandRecords>, "emit" | "nextTurnItemOrdinal">) {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectionStore = yield* ProjectionStoreV2;
    const providerAdapters = yield* ProviderAdapterRegistryV2;

    const recordSubagentFollowup = Effect.fn("Orchestrator.recordSubagentFollowup")(function* (
      command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      answeredRunId?: RunId,
    ) {
      if (!mayStartSubagentFollowup(command)) return;
      const pending = yield* Ref.get(events);
      const message = pending
        .flatMap((event) =>
          event.type === "message.updated" && event.payload.id === command.messageId
            ? [event.payload]
            : [],
        )
        .at(-1);
      if (message?.runId == null) return;
      // Only new attempts can own tasks; steers join an existing snapshot that cannot settle newly bound tasks.
      const startsAttempt = pending.some(
        (event) =>
          (event.type === "run.created" && event.payload.id === message.runId) ||
          (event.type === "run-attempt.created" && event.payload.runId === message.runId),
      );
      if (!startsAttempt) return;
      const child = yield* projectionStore.getThread(command.threadId);
      const parentThreadId = child.lineage.parentThreadId;
      // Any thread's send, a sibling's included, is work the parent waits on; a run the child
      // queues for itself continues its current task instead.
      if (
        child.lineage.relationshipToParent !== "subagent" ||
        parentThreadId === null ||
        (command.notification === undefined &&
          command.createdBy !== "user" &&
          command.usageLimitContinuationOfRunId === undefined &&
          command.senderThreadId === child.id)
      )
        return;
      const run =
        pending
          .flatMap((event) =>
            (event.type === "run.created" || event.type === "run.updated") &&
            event.payload.id === message.runId
              ? [event.payload]
              : [],
          )
          .at(-1) ?? (yield* projectionStore.getRun(command.threadId, message.runId));
      if (run === undefined || run.delegatedTaskId !== undefined) return;
      // An answer to a recovered question continues the task of the run that asked it.
      const answeredTaskId =
        answeredRunId === undefined
          ? undefined
          : (yield* projectionStore.getRun(command.threadId, answeredRunId))?.delegatedTaskId;
      const parent = yield* projectionStore
        .getThreadRecords(parentThreadId, ["runs", "subagents"], {
          // Every run followUpOwnerRun can pick, so a long parent's history stays unread.
          runStatuses: ACTIVE_RUN_STATUSES,
          includeLatestExecutedRun: true,
          subagentIds: [
            ...(child.forkedFrom?.type === "node" ? [child.forkedFrom.nodeId] : []),
            ...(answeredTaskId === undefined ? [] : [answeredTaskId]),
          ],
        })
        .pipe(mapDispatchError(command));
      const original = parent.subagents.find(
        (task) =>
          task.origin === "app_owned" &&
          task.childThreadId === child.id &&
          task.id === (child.forkedFrom?.type === "node" ? child.forkedFrom.nodeId : undefined),
      );
      if (original === undefined || original.result === null) return;
      // A follow-up that a child run names always ends with a result, so one still missing its
      // result has an open status and this filter skips nothing a wake can join.
      const { subagents: followupTasks } =
        command.notification === undefined || answeredRunId !== undefined
          ? parent
          : yield* projectionStore
              .getThreadRecords(parentThreadId, ["subagents"], {
                subagentChildThreadIds: [child.id],
                subagentStatuses: ["idle", "pending", "running", "waiting"],
              })
              .pipe(mapDispatchError(command));
      const openFollowups = followupTasks.filter(
        (task) =>
          task.origin === "app_owned" &&
          task.childThreadId === child.id &&
          task.cancelledRunId === undefined &&
          task.result === null,
      );
      // A wake continues the follow-up whose run started the held work, else the latest, while it
      // is open, as it continues the original task.
      let latestFollowupId = answeredTaskId;
      if (answeredRunId === undefined && openFollowups.length > 0) {
        const records = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs", "providerThreads"])
          .pipe(mapDispatchError(command));
        const workRunIds = new Set(
          records.providerThreads.flatMap((thread) =>
            (thread.pendingBackgroundTasks ?? []).flatMap((task) =>
              task.runId !== undefined && backgroundWorkHoldsCompletion([task]) ? [task.runId] : [],
            ),
          ),
        );
        const followups = records.runs
          .filter((row) => row.id !== run.id && row.delegatedTaskId !== undefined)
          .toSorted((a, b) => b.ordinal - a.ordinal);
        latestFollowupId = (followups.find((row) => workRunIds.has(row.id)) ?? followups[0])
          ?.delegatedTaskId;
      }
      const openFollowup = openFollowups.find((task) => task.id === latestFollowupId);
      if (openFollowup !== undefined) {
        yield* emit(
          events,
          command,
        )({
          type: "run.updated",
          threadId: child.id,
          runId: run.id,
          occurredAt: message.createdAt,
          payload: { ...run, delegatedTaskId: openFollowup.id },
        });
        return;
      }
      const owner = followUpOwnerRun(parent.runs);
      if (owner === null || owner.rootNodeId === null) return;
      const ownerRecords = yield* projectionStore
        .getRunProviderRecords(parentThreadId, owner.id, owner.rootNodeId)
        .pipe(mapDispatchError(command));
      const now = message.createdAt;
      const adapter = yield* providerAdapters.get(run.providerInstanceId);
      const taskId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
      const task: OrchestrationV2Subagent = {
        ...original,
        createdBy: command.createdBy,
        driver: adapter.driver,
        id: taskId,
        runId: owner.id,
        parentNodeId: owner.rootNodeId,
        providerInstanceId: run.providerInstanceId,
        providerThreadId: run.providerThreadId,
        model: run.modelSelection.model,
        modelSelection: run.modelSelection,
        prompt: command.text,
        title: child.title,
        completionWake: "always",
        completionDelivery: { state: "pending", observedByRunId: null },
        status: run.status === "queued" ? (run.queueHeld === true ? "idle" : "pending") : "running",
        progress: undefined,
        cancelledRunId: undefined,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const node: OrchestrationV2ExecutionNode = {
        id: taskId,
        threadId: parentThreadId,
        runId: owner.id,
        parentNodeId: owner.rootNodeId,
        rootNodeId: owner.rootNodeId,
        kind: "subagent",
        status: task.status,
        countsForRun: false,
        providerThreadId: run.providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.delegatedTaskTurnItem({ commandId: command.commandId }),
        threadId: parentThreadId,
        runId: owner.id,
        nodeId: taskId,
        providerThreadId: owner.providerThreadId,
        providerTurnId: providerTurnForRun(ownerRecords, owner)?.id ?? null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* nextTurnItemOrdinal(parent),
        status: task.status,
        title: child.title,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "subagent",
        subagentId: taskId,
        origin: "app_owned",
        driver: task.driver,
        providerInstanceId: task.providerInstanceId,
        childThreadId: child.id,
        prompt: command.text,
        result: null,
      };
      const emitEvent = emit(events, command);
      // Stop disposed the results owed at the time; a follow-up started after it is owed a wake again.
      // Re-read the owner so a terminal update since `parent` was read is kept.
      const currentOwner =
        owner.delegatedCompletion?.disposition === "stopped"
          ? (yield* projectionStore
              .getThreadRecords(parentThreadId, ["runs"], { runIds: [owner.id] })
              .pipe(mapDispatchError(command))).runs[0]
          : undefined;
      if (currentOwner?.delegatedCompletion?.disposition === "stopped") {
        yield* emitEvent({
          type: "run.updated",
          threadId: parentThreadId,
          runId: currentOwner.id,
          nodeId: owner.rootNodeId,
          providerInstanceId: currentOwner.providerInstanceId,
          occurredAt: now,
          payload: {
            ...currentOwner,
            delegatedCompletion: {
              ...currentOwner.delegatedCompletion,
              disposition: "open",
              reopenedAfterStop: true,
            },
          },
        });
      }
      yield* emitEvent({
        type: "run.updated",
        threadId: child.id,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, delegatedTaskId: taskId },
      });
      yield* emitEvent({
        type: "node.updated",
        threadId: parentThreadId,
        runId: owner.id,
        nodeId: taskId,
        occurredAt: now,
        payload: node,
      });
      yield* emitEvent({
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: owner.id,
        nodeId: taskId,
        occurredAt: now,
        payload: task,
      });
      yield* emitEvent({
        type: "turn-item.updated",
        threadId: parentThreadId,
        runId: owner.id,
        nodeId: taskId,
        occurredAt: now,
        payload: turnItem,
      });
    });

    return recordSubagentFollowup;
  },
);

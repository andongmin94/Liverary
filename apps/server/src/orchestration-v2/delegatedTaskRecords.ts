import { isOrchestrationV2RunActive, isOrchestrationV2WorkActive } from "@liverary/contracts";
import type {
  OrchestrationV2DomainEvent,
  NodeId,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import {
  SUBAGENT_RESULT_TURN_ITEM_TYPES,
  delegatedTaskProgress,
  delegatedTaskReportRuns,
  monitorUpdateRunIds,
} from "@liverary/provider-core/server/subagentProjection";
import { runRanAfter } from "@liverary/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { EffectOutboxError } from "./EffectOutbox.ts";

import { OrchestratorProjectionError } from "./OrchestratorErrors.ts";
import type { ProjectionRecords, ProjectionStoreV2Shape } from "./ProjectionStore.ts";

const DELEGATED_CHILD_RUN_WINDOW = 20;

export type DelegatedChildControls = ProjectionRecords<
  "runs" | "messages" | "subagents" | "providerThreads" | "turnItems"
> & {
  /** Set when `runs` holds only what ran since this run, plus older unfinished and task runs. */
  readonly runsFloor?: OrchestrationV2Run | undefined;
};

/**
 * Callers pass the task's latest work run. A cancel also covers it when the run the cancel stopped
 * can never be a result: it ended before starting, or it completed as a monitor acknowledgement.
 */
export function cancelCoversRun(
  controls: Pick<DelegatedChildControls, "runs" | "messages">,
  cancelledRunId: RunId | undefined,
  run: OrchestrationV2Run,
): boolean {
  if (cancelledRunId === run.id) return true;
  if (cancelledRunId === undefined) return false;
  const cancelled = controls.runs.find((candidate) => candidate.id === cancelledRunId);
  if (cancelled === undefined || cancelled.completedAt === null) return false;
  const neverResult =
    cancelled.startedAt === null ||
    (cancelled.status === "completed" &&
      monitorUpdateRunIds(controls.messages, [cancelled]).has(cancelled.id));
  return neverResult && runRanAfter(cancelled, run);
}

function ranSince(run: OrchestrationV2Run, floor: OrchestrationV2Run): boolean {
  return run.id === floor.id || runRanAfter(run, floor);
}

/** The walk back to a report is exact when it stops at a run that ran since the floor. */
function reportRunsRead(
  controls: DelegatedChildControls,
  run: OrchestrationV2Run,
  reportRuns: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  const floor = controls.runsFloor;
  if (floor === undefined || run.status !== "completed") return true;
  const oldest = reportRuns.at(-1) ?? run;
  if (!ranSince(oldest, floor)) return false;
  const monitorRuns = monitorUpdateRunIds(controls.messages, controls.runs);
  return controls.runs.some(
    (candidate) =>
      candidate.id !== run.id &&
      candidate.startedAt !== null &&
      candidate.status !== "rolled_back" &&
      !monitorRuns.has(candidate.id) &&
      runRanAfter(oldest, candidate) &&
      ranSince(candidate, floor),
  );
}

// A delegated task has the same ID as the node behind its timeline item.
export function delegatedTaskFilter(id: NodeId) {
  return {
    subagentIds: [id],
    nodeIds: [id],
    turnItemNodeIds: [id],
    turnItemTypes: ["subagent"],
  } as const;
}

export function boundChildTasks(child: ProjectionRecords<"runs">) {
  const ids = new Set(child.runs.flatMap((run) => run.delegatedTaskId ?? []));
  if (child.thread.forkedFrom?.type === "node") ids.add(child.thread.forkedFrom.nodeId);
  return ids;
}

export function makeDelegatedTaskReader(
  projectionStore: Pick<
    ProjectionStoreV2Shape,
    "getThread" | "getThreadRecords" | "getDelegatedChildControls"
  >,
) {
  /**
   * Thread lineage and fork origin are immutable, so this
   * is safe to read without holding either thread's dispatch lock.
   */
  const appOwnedSubagentParentThreadId = Effect.fn("Orchestrator.appOwnedSubagentParentThreadId")(
    function* (childThreadId: ThreadId) {
      const childThread = yield* projectionStore.getThread(childThreadId);
      const lineage = childThread.lineage;
      return lineage.relationshipToParent === "subagent" &&
        lineage.parentThreadId !== null &&
        childThread.forkedFrom?.type === "node"
        ? lineage.parentThreadId
        : undefined;
    },
  );

  const readDelegatedCompletionPlanRecords =
    /* The delegated task operation that calls this owns the span. */
    Effect.fnUntraced(
      function* (parentThreadId: ThreadId, task: OrchestrationV2Subagent) {
        const {
          thread,
          runs: [parentRun],
        } = yield* projectionStore.getThreadRecords(parentThreadId, ["runs"], {
          runIds: task.runId === null ? [] : [task.runId],
        });
        const delivery = parentRun?.delegatedCompletion?.delivery;
        if (delivery == null) return { thread, parentRun, runs: [], messages: [], subagents: [] };
        const { messages } = yield* projectionStore.getThreadRecords(parentThreadId, ["messages"], {
          messageIds: [delivery.messageId],
          messageRoles: ["user"],
        });
        const deliveryRunId = messages[0]?.runId;
        if (deliveryRunId == null) return { thread, parentRun, messages, runs: [], subagents: [] };
        const { runs, subagents } = yield* projectionStore.getThreadRecords(
          parentThreadId,
          ["runs", "subagents"],
          {
            runIds: [deliveryRunId],
            subagentIds: [...delivery.taskIds, task.id],
          },
        );
        return { thread, parentRun, runs, messages, subagents };
      },
      (effect, threadId) =>
        effect.pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ),
    );

  const readAllDelegatedChildControls = (childThreadId: ThreadId) =>
    projectionStore.getThreadRecords(
      childThreadId,
      ["runs", "messages", "subagents", "providerThreads", "turnItems"],
      {
        messageRoles: ["user"],
        delegatedTaskMessagesOnly: true,
        turnItemTypes: ["user_message"],
        turnItemStatuses: ["pending"],
      },
    );

  const readDelegatedChildControls = Effect.fn("Orchestrator.readDelegatedChildControls")(
    function* (
      childThreadId: ThreadId,
      taskIds: ReadonlyArray<NodeId>,
      options?: Parameters<typeof delegatedTaskProgress>[1],
    ) {
      // Progress tells a held wake from a held message the user wrote by the run's message.
      const withHeldMessages = Effect.fn("Orchestrator.readHeldRunMessages")(function* <
        A extends Omit<DelegatedChildControls, "runsFloor">,
      >(read: A) {
        const heldRunIds = read.runs.flatMap((run) =>
          run.status === "queued" && run.queueHeld === true ? [run.id] : [],
        );
        if (heldRunIds.length === 0) return read;
        const { messages } = yield* projectionStore.getThreadRecords(childThreadId, ["messages"], {
          messageRoles: ["user"],
          messageRunIds: heldRunIds,
        });
        return { ...read, messages: [...read.messages, ...messages] };
      });
      const controls: DelegatedChildControls = yield* withHeldMessages(
        yield* projectionStore.getDelegatedChildControls(childThreadId, {
          taskIds,
          windowSize: DELEGATED_CHILD_RUN_WINDOW,
        }),
      );
      const progress = delegatedTaskProgress(controls, options);
      // The latest result may have ended before the runs read above; then read them all.
      if (
        controls.runsFloor !== undefined &&
        (progress.resultRun === undefined || !ranSince(progress.resultRun, controls.runsFloor))
      ) {
        const all = yield* withHeldMessages(yield* readAllDelegatedChildControls(childThreadId));
        return { controls: all, progress: delegatedTaskProgress(all, options) };
      }
      return { controls, progress };
    },
  );

  const readDelegatedResult = Effect.fn("Orchestrator.readDelegatedResult")(function* (
    childControls: DelegatedChildControls,
    childRun: OrchestrationV2Run,
  ) {
    const childThreadId = childControls.thread.id;
    // A run queued behind the report can end the task without saying anything.
    let reportRuns = delegatedTaskReportRuns(childControls, childRun);
    if (!reportRunsRead(childControls, childRun, reportRuns)) {
      reportRuns = delegatedTaskReportRuns(
        yield* readAllDelegatedChildControls(childThreadId),
        childRun,
      );
    }
    const resultRunIds = [childRun.id, ...reportRuns.map((run) => run.id)];
    const childResult = yield* projectionStore.getThreadRecords(
      childThreadId,
      ["messages", "turnItems", "providerTurns", "attempts"],
      {
        messageRoles: ["assistant"],
        messageRunIds: resultRunIds,
        turnItemRunIds: resultRunIds,
        turnItemTypes: [...SUBAGENT_RESULT_TURN_ITEM_TYPES, "run_interrupt_request"],
        providerTurnAttemptIds: [childRun, ...reportRuns].flatMap(
          (run) => run.activeAttemptId ?? [],
        ),
        attemptIds: childRun.activeAttemptId === null ? [] : [childRun.activeAttemptId],
      },
    );
    // A steered run's attempt can point at a provider turn that another attempt started.
    const attemptTurnId = childResult.attempts[0]?.providerTurnId;
    const steeredTurns =
      attemptTurnId == null ||
      childResult.providerTurns.some((turn) => turn.runAttemptId === childRun.activeAttemptId)
        ? []
        : (yield* projectionStore.getThreadRecords(childThreadId, ["providerTurns"], {
            providerTurnIds: [attemptTurnId],
          })).providerTurns;
    return {
      ...childControls,
      runs: reportRuns,
      messages: childResult.messages,
      turnItems: childResult.turnItems,
      providerTurns: [...childResult.providerTurns, ...steeredTurns],
      attempts: childResult.attempts,
    };
  });

  const readIdleOrphans = Effect.fn("Orchestrator.readIdleOrphans")(function* (
    parentThreadId: ThreadId,
    records: ReadonlyArray<OrchestrationV2Subagent>,
    pending: ReadonlyArray<OrchestrationV2DomainEvent>,
    awaitsRestart: (run: OrchestrationV2Run) => Effect.Effect<boolean, EffectOutboxError>,
  ) {
    const updated = new Map<NodeId, OrchestrationV2Subagent>();
    for (const event of pending) {
      if (event.type === "subagent.updated") updated.set(event.payload.id, event.payload);
    }
    const active = records
      .map((task) => updated.get(task.id) ?? task)
      .filter((task) => task.origin === "app_owned" && isOrchestrationV2WorkActive(task.status));
    const orphans = new Set<NodeId>();
    for (const [threadId, tasks] of Map.groupBy(active, (task) => task.childThreadId)) {
      if (threadId === null) continue;
      const child = yield* projectionStore
        .getThreadRecords(threadId, ["runs", "providerThreads", "runtimeRequests", "turnItems"], {
          includeUnfinishedRuns: true,
          runDelegatedTaskIds: tasks.map((task) => task.id),
          runtimeRequestStatuses: ["pending"],
          turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
          turnItemStatuses: ["pending", "running", "waiting"],
        })
        .pipe(
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        );
      if (
        child === null ||
        child.thread.lineage.parentThreadId !== parentThreadId ||
        child.thread.lineage.relationshipToParent !== "subagent" ||
        child.runs.some((run) => run.status === "queued" || isOrchestrationV2RunActive(run)) ||
        child.providerThreads.some(
          (owner) => owner.status === "active" || (owner.pendingBackgroundTasks?.length ?? 0) > 0,
        ) ||
        child.runtimeRequests.length > 0 ||
        child.turnItems.length > 0
      )
        continue;
      const bound = boundChildTasks(child);
      const unbound = tasks.filter((task) => !bound.has(task.id));
      if (unbound.length === 0 || Option.isSome(yield* Effect.findFirst(child.runs, awaitsRestart)))
        continue;
      for (const task of unbound) orphans.add(task.id);
    }
    return active.filter((task) => orphans.has(task.id));
  });

  return {
    appOwnedSubagentParentThreadId,
    readDelegatedChildControls,
    readDelegatedCompletionPlanRecords,
    readDelegatedResult,
    readIdleOrphans,
  };
}

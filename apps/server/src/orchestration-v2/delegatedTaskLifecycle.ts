import { BackgroundCompactions } from "./BackgroundCompactionService.ts";

import { MessageId } from "@liverary/contracts";
import {
  CommandId,
  isOrchestrationV2RunLive as isLiveRun,
  isOrchestrationV2WorkActive,
  type NodeId,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import { delegatedTaskEvents, delegatedTaskTerminalStatus } from "./delegatedCompletion.ts";
import {
  cancelCoversRun,
  delegatedTaskFilter,
  type makeDelegatedTaskReader,
  type DelegatedChildControls,
} from "./delegatedTaskRecords.ts";
import { commandThreadId } from "./dispatchReceipts.ts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Schedule from "effect/Schedule";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
  runOutcome,
} from "./RestartBackgroundNote.ts";
import { type UnallocatedDomainEvent } from "./EventSink.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { type makeCommandRecords } from "./commandRecords.ts";
import { type makeDelegatedCompletionDelivery } from "./DelegatedCompletionDelivery.ts";
import { type makeMessageContext } from "./messageContext.ts";
import { type makeRunStopCommands } from "./runStopCommands.ts";
import { contextSourcePointForRun } from "./providerHandoff.ts";
import {
  subagentResultForRun,
  delegatedTaskProgress,
} from "@liverary/provider-core/server/subagentProjection";
import { mapDispatchError } from "./OrchestratorErrors.ts";
import type { OrchestratorV2Shape } from "./Orchestrator.ts";

// Startup recovery settles whatever is still missed after this window.
const parentTaskSyncRetry = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
  Schedule.upTo({ duration: Duration.hours(1) }),
);

type Dispatch = OrchestratorV2Shape["dispatch"];

export const makeDelegatedTaskLifecycle = Effect.fn("Orchestrator.makeDelegatedTaskLifecycle")(
  function* (
    {
      appOwnedSubagentParentThreadId,
      readDelegatedChildControls,
      readDelegatedCompletionPlanRecords,
      readDelegatedResult,
    }: Pick<
      ReturnType<typeof makeDelegatedTaskReader>,
      | "appOwnedSubagentParentThreadId"
      | "readDelegatedChildControls"
      | "readDelegatedCompletionPlanRecords"
      | "readDelegatedResult"
    >,
    {
      planDelegatedCompletionDelivery,
      offerDelegatedCompletionDelivery,
      offerChildTaskDeliveries,
    }: Pick<
      Effect.Success<ReturnType<typeof makeDelegatedCompletionDelivery>>,
      | "planDelegatedCompletionDelivery"
      | "offerDelegatedCompletionDelivery"
      | "offerChildTaskDeliveries"
    >,
    {
      writeSystemEvents,
      childAwaitsFollowUp,
      sessionHasBackgroundWork,
      dispatchWithReceipt,
      dispatchWithReceiptEffect,
    }: {
      readonly writeSystemEvents: Effect.Success<typeof makeCommandRecords>["writeSystemEvents"];
      readonly childAwaitsFollowUp: Effect.Success<
        ReturnType<typeof makeRunStopCommands>
      >["childAwaitsFollowUp"];
      readonly sessionHasBackgroundWork: Effect.Success<
        typeof makeMessageContext
      >["sessionHasBackgroundWork"];
      readonly dispatchWithReceipt: Dispatch;
      readonly dispatchWithReceiptEffect: (
        command: Parameters<Dispatch>[0],
        cascadeIds?: ReadonlyArray<ThreadId>,
        cancelledTask?: OrchestrationV2Subagent,
      ) => ReturnType<Dispatch>;
    },
  ) {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectionStore = yield* ProjectionStoreV2;
    const backgroundCompactions = yield* BackgroundCompactions;
    const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;

    // A finished delegate otherwise keeps its provider process until the idle timeout. Callers hold
    // the parent lock; the child lock orders this after any follow-up that started a run meanwhile.
    const releaseFinishedDelegateSessions = Effect.fn(
      "Orchestrator.releaseFinishedDelegateSessions",
    )(
      function* (childThreadId: ThreadId, resultRunId: RunId, taskId: NodeId) {
        yield* threadDispatch.withLock(
          childThreadId,
          Effect.gen(function* () {
            const { controls: child, progress } = yield* readDelegatedChildControls(childThreadId, [
              taskId,
            ]);
            // Unawaited background tasks still allow a result but die with the process; the idle
            // timer keeps their process pinned.
            if (
              progress.state !== "result_available" ||
              child.providerThreads.some(
                (thread) => (thread.pendingBackgroundTasks ?? []).length > 0,
              )
            )
              return;
            const { providerSessions } = yield* projectionStore.getThreadRecords(childThreadId, [
              "providerSessions",
            ]);
            for (const session of providerSessions) {
              // Shared processes unload their threads themselves; only a per-thread process lingers.
              if (
                session.status === "stopped" ||
                session.status === "error" ||
                session.capabilities.sessions.supportsMultipleProviderThreadsPerSession
              )
                continue;
              // A native subagent that Claude resumed for its own finished background task is in
              // no roster; closing now kills it mid-turn. The idle timer releases the process later.
              if (
                yield* sessionHasBackgroundWork(session, child.providerThreads, {
                  includeDetachedCommands: true,
                })
              )
                continue;
              // A follow-up needs this process for its fork or installed summary. Idle expiry still applies.
              if (
                yield* backgroundCompactions.forFollowUp(
                  session.id,
                  child.thread.activeProviderThreadId,
                )
              )
                continue;
              yield* dispatchWithReceiptEffect({
                type: "provider-session.detach",
                commandId: CommandId.make(
                  `command:system:delegated-task-release:${resultRunId}:${session.id}`,
                ),
                threadId: childThreadId,
                providerSessionId: session.id,
                reason: "Delegated task finished.",
              });
            }
          }),
        );
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to release a finished delegate's provider session", { cause }),
      ),
    );

    /**
     * Callers must hold the parent thread's dispatch lock: wake-policy updates the same
     * subagent row with full-row payloads, so unserialized writers clobber policy or terminal status.
     */
    const finalizeAppOwnedSubagentTask = Effect.fn("Orchestrator.finalizeAppOwnedSubagentTask")(
      function* (
        childControls: DelegatedChildControls,
        options: {
          readonly settledContinuationOf?: RunId;
          readonly syncRunId?: RunId;
          readonly task: OrchestrationV2Subagent;
          readonly resultRun?: OrchestrationV2Run;
        },
      ) {
        const childThreadId = childControls.thread.id;
        const forkedFrom = childControls.thread.forkedFrom;
        if (
          childControls.thread.lineage.relationshipToParent !== "subagent" ||
          childControls.thread.lineage.parentThreadId === null ||
          forkedFrom?.type !== "node"
        ) {
          return;
        }
        const taskRuns = delegatedTaskRuns(childControls, options.task.id);
        const childRun =
          taskRuns.length === 0
            ? options.task.id === forkedFrom.nodeId
              ? options.resultRun
              : undefined
            : delegatedTaskResultRun(taskRuns, childControls.messages);
        if (childRun === undefined) return;
        let outcome = runOutcome(childRun);
        let terminalStatus = delegatedTaskTerminalStatus(outcome);
        if (terminalStatus === null) {
          if (childRun.delegatedTaskId === undefined || childRun.id !== options.syncRunId) return;
          const task = options.task;
          const status: OrchestrationV2Subagent["status"] =
            childRun.status === "queued"
              ? childRun.queueHeld === true
                ? "idle"
                : "pending"
              : childRun.status === "waiting"
                ? "waiting"
                : "running";
          if (task.result !== null || task.status === status) return;
          const parent = yield* projectionStore.getThreadRecords(
            childControls.thread.lineage.parentThreadId,
            ["nodes", "turnItems"],
            { nodeIds: [task.id], turnItemNodeIds: [task.id], turnItemTypes: ["subagent"] },
          );
          const now = yield* DateTime.now;
          const scope = {
            threadId: parent.thread.id,
            ...(task.runId === null ? {} : { runId: task.runId }),
            nodeId: task.id,
            providerInstanceId: task.providerInstanceId,
            occurredAt: now,
          };
          const node = parent.nodes.find((row) => row.id === task.id);
          const item = parent.turnItems.find(
            (row) => row.type === "subagent" && row.subagentId === task.id,
          );
          yield* writeSystemEvents([
            {
              ...scope,
              type: "subagent.updated",
              payload: { ...task, status, completedAt: null, updatedAt: now },
            },
            ...(node === undefined
              ? []
              : [
                  {
                    ...scope,
                    type: "node.updated" as const,
                    payload: { ...node, status, completedAt: null },
                  },
                ]),
            ...(item === undefined
              ? []
              : [
                  {
                    ...scope,
                    type: "turn-item.updated" as const,
                    payload: { ...item, status, completedAt: null, updatedAt: now },
                  },
                ]),
          ]);
          return;
        }
        // A follow-up ends with the work it awaits, as the original task does. A cancelled task
        // does not wait for the background work its cancel is stopping.
        if (
          delegatedTaskAwaitsWork(
            taskRuns,
            options.task.cancelledRunId === undefined
              ? childControls
              : { subagents: childControls.subagents, providerThreads: [] },
          )
        )
          return;
        if (
          yield* childAwaitsFollowUp(
            childControls,
            taskRuns.length === 0 ? childControls.runs : taskRuns,
            childRun,
            options?.settledContinuationOf,
          )
        ) {
          return;
        }

        const childProjection = yield* readDelegatedResult(childControls, {
          ...childRun,
          status: outcome,
        });
        const parentThreadId = childControls.thread.lineage.parentThreadId;
        const parentTask = yield* projectionStore.getThreadRecords(
          parentThreadId,
          ["subagents", "nodes", "turnItems"],
          delegatedTaskFilter(options.task.id),
        );
        const task = parentTask.subagents.find(
          (candidate) =>
            candidate.id === options.task.id &&
            candidate.origin === "app_owned" &&
            candidate.childThreadId === childThreadId,
        );
        if (task === undefined) {
          return;
        }
        // A cancelled task's completed run ends it interrupted, as does one whose provider turn its
        // parent's Stop interrupted to kill background work. Stop's marker on an idle run names no
        // provider turn and interrupted nothing.
        const cancelled = cancelCoversRun(childControls, task.cancelledRunId, childRun);
        const stopped =
          task.completionDelivery?.state === "disposed" &&
          childProjection.turnItems.some(
            (item) =>
              item.runId === childRun.id &&
              item.type === "run_interrupt_request" &&
              item.providerTurnId !== null,
          );
        if ((cancelled || stopped) && terminalStatus === "completed")
          outcome = terminalStatus = "interrupted";
        // Every result the child sent is among its own transfers, far fewer than the parent's.
        const childTransfers = yield* projectionStore.getThreadRecords(childThreadId, [
          "contextTransfers",
        ]);
        const existingResultTransfer = childTransfers.contextTransfers.find(
          (transfer) =>
            transfer.type === "subagent_result" &&
            transfer.sourceThreadId === childThreadId &&
            transfer.targetThreadId === parentThreadId &&
            (transfer.sourcePoint.runId === childRun.id ||
              (options.task.id === forkedFrom.nodeId && transfer.sourcePoint.runId === undefined)),
        );
        // Overlapping follow-ups can settle from one merged wake run, so another task's result from
        // that run does not settle an open follow-up.
        if (
          existingResultTransfer !== undefined &&
          (task.id === forkedFrom.nodeId || task.completedAt !== null)
        ) {
          return;
        }

        const now = yield* DateTime.now;
        const result = subagentResultForRun(childProjection, { ...childRun, status: outcome });
        const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
          parentThreadId,
          task,
        );
        const updatedTask: OrchestrationV2Subagent = {
          ...task,
          providerThreadId: childRun.providerThreadId,
          status: terminalStatus,
          result: result.text,
          completedAt: now,
          updatedAt: now,
          // The cancelling parent gets no wake, and the task records the run it settled from.
          ...(cancelled
            ? {
                cancelledRunId: childRun.id,
                completionDelivery: { state: "disposed" as const, observedByRunId: null },
              }
            : {}),
        };
        const completionPlan = yield* planDelegatedCompletionDelivery({
          parentProjection,
          parentRun,
          task: updatedTask,
          now,
        });
        const resultTransferId = yield* idAllocator.allocate.contextTransfer({
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          type: "subagent_result",
        });
        const resultTransfer: OrchestrationV2ContextTransfer = {
          id: resultTransferId,
          type: "subagent_result",
          sourceThreadId: childThreadId,
          targetThreadId: parentThreadId,
          sourcePoint: {
            ...contextSourcePointForRun(childProjection, childRun),
            ...(result.turnItemId === null ? {} : { turnItemId: result.turnItemId }),
          },
          basePoint: null,
          sourceProviderInstanceId: childRun.providerInstanceId,
          targetProviderInstanceId:
            parentRun?.providerInstanceId ?? parentProjection.thread.providerInstanceId,
          targetRunId: parentRun?.id ?? null,
          status: "consumed",
          resolution: null,
          createdBy: "system",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: now,
        };

        const completionEvents: ReadonlyArray<UnallocatedDomainEvent> = [
          ...delegatedTaskEvents(parentTask, completionPlan),
          {
            type: "context-transfer.created",
            threadId: parentThreadId,
            ...(parentRun === undefined ? {} : { runId: parentRun.id }),
            providerInstanceId: childRun.providerInstanceId,
            occurredAt: now,
            payload: resultTransfer,
          },
        ];
        yield* writeSystemEvents(completionEvents, [], { updateDelegatedCompletionOnly: true });
        yield* releaseFinishedDelegateSessions(childThreadId, childRun.id, task.id);

        if (completionPlan.offer && completionPlan.parentRun !== undefined) {
          yield* offerDelegatedCompletionDelivery(parentThreadId, completionPlan.parentRun.id);
        }
      },
    );

    // A waiting run has ended its turn, so its task waits only on the work it left.
    const progressAfterTurn = (child: Parameters<typeof delegatedTaskProgress>[0]) =>
      delegatedTaskProgress({
        ...child,
        runs: child.runs.map((run) =>
          run.status === "waiting" ? { ...run, status: "completed" as const } : run,
        ),
      });

    const finalizeAppOwnedSubagent = Effect.fn("Orchestrator.finalizeAppOwnedSubagent")(function* (
      childThreadId: ThreadId,
      options?: { readonly settledContinuationOf?: RunId; readonly syncRunId?: RunId },
    ) {
      const child = yield* projectionStore.getThreadRecords(childThreadId, ["contextTransfers"]);
      const parentThreadId = child.thread.lineage.parentThreadId;
      const forkedFrom = child.thread.forkedFrom;
      if (
        child.thread.lineage.relationshipToParent !== "subagent" ||
        parentThreadId === null ||
        forkedFrom?.type !== "node"
      )
        return;
      // Each task of this child names it, so the parent's other tasks stay unread.
      const parent = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const resultSent = child.contextTransfers.some(
        (transfer) =>
          transfer.type === "subagent_result" &&
          transfer.sourceThreadId === childThreadId &&
          transfer.targetThreadId === parentThreadId,
      );
      const openTasks = parent.subagents.filter(
        (task) =>
          task.origin === "app_owned" &&
          task.childThreadId === childThreadId &&
          !(task.result !== null && resultSent),
      );
      const { controls: childControls, progress } = yield* readDelegatedChildControls(
        childThreadId,
        openTasks.map((task) => task.id),
        {
          unsettled: openTasks.some(
            (task) => task.id === forkedFrom.nodeId && task.cancelledRunId === undefined,
          ),
        },
      );
      const cancelAwaitsWork = progress.state === "working" && !progress.onlyAwaitsUserRun;
      for (const task of openTasks) {
        // A cancelled task does not wait for the work its cancel is stopping.
        const cancelled = task.cancelledRunId !== undefined;
        if (
          task.id === forkedFrom.nodeId &&
          (cancelled ? cancelAwaitsWork : progress.state !== "result_available")
        )
          continue;
        yield* finalizeAppOwnedSubagentTask(childControls, {
          ...options,
          task,
          ...(progress.resultRun === undefined ? {} : { resultRun: progress.resultRun }),
        });
      }

      // Only the run a cancelled task settled from ends with it. The row read above has no
      // such run yet when this call settled the task, from the same result run.
      const { resultRun } = progress;
      const resultTaskId = resultRun?.delegatedTaskId ?? forkedFrom.nodeId;
      const resultTask = parent.subagents.find((task) => task.id === resultTaskId);
      const taskCancelled =
        resultRun !== undefined &&
        cancelCoversRun(childControls, resultTask?.cancelledRunId, resultRun);
      if (
        resultRun === undefined ||
        (taskCancelled ? cancelAwaitsWork : progress.state !== "result_available")
      )
        return;
      const status = delegatedTaskTerminalStatus(runOutcome(resultRun));
      if (status !== "interrupted" && status !== "cancelled" && !taskCancelled) return;
      if (
        yield* childAwaitsFollowUp(
          childControls,
          childControls.runs,
          resultRun,
          options?.settledContinuationOf,
        )
      )
        return;
      // Callers hold the parent lock; dismiss takes the child lock, as follow-up intake does.
      const { runtimeRequests } = yield* projectionStore.getThreadRecords(
        childThreadId,
        ["runtimeRequests"],
        { runtimeRequestStatuses: ["pending"] },
      );
      const pendingQuestions = runtimeRequests.filter(
        (request) => request.kind === "user_input" && request.responseCapability.type === "message",
      );
      if (pendingQuestions.length === 0) return;
      const { nodes } = yield* projectionStore.getThreadRecords(childThreadId, ["nodes"], {
        nodeIds: pendingQuestions.map((request) => request.nodeId),
      });
      const resultRunIds = new Set<RunId>();
      let run: OrchestrationV2Run | undefined = resultRun;
      while (run !== undefined && !resultRunIds.has(run.id)) {
        resultRunIds.add(run.id);
        const previousRunId: RunId | undefined = run.restartContinuationOfRunId;
        run =
          previousRunId === undefined
            ? undefined
            : (childControls.runs.find((candidate) => candidate.id === previousRunId) ??
              (yield* projectionStore.getRun(childThreadId, previousRunId)));
      }
      for (const request of pendingQuestions) {
        if (
          nodes.some(
            (node) =>
              node.id === request.nodeId && node.runId !== null && resultRunIds.has(node.runId),
          )
        ) {
          yield* dispatchWithReceipt({
            type: "thread.user-input.dismiss",
            commandId: CommandId.make(`command:system:delegated-task-question:${request.id}`),
            threadId: childThreadId,
            requestId: request.id,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to dismiss task question", {
                requestId: request.id,
                cause,
              }),
            ),
          );
        }
      }
    });

    const parentTaskSyncRetries = yield* FiberSet.make();
    const syncDelegatedParentTask = Effect.fn("Orchestrator.syncDelegatedParentTask")(function* (
      childThreadId: ThreadId,
      options: { readonly syncRunId: RunId | undefined; readonly retry: boolean },
    ) {
      const parentThreadId = yield* appOwnedSubagentParentThreadId(childThreadId);
      if (parentThreadId === undefined) return;
      const finalize = finalizeAppOwnedSubagent(
        childThreadId,
        options.syncRunId === undefined ? undefined : { syncRunId: options.syncRunId },
      );
      yield* threadDispatch.withLock(
        parentThreadId,
        // A failed attempt may have committed the result before offering its wake.
        options.retry
          ? offerChildTaskDeliveries(parentThreadId, childThreadId).pipe(Effect.andThen(finalize))
          : finalize,
      );
    });
    // The thread that sent a steer was told "steered" and moved on, so it hears when the run ended
    // without confirming it read the steer. Ids derive from the message, so a repeated reaction
    // sends one notice.
    const notifyDroppedSteerSenders = Effect.fn("Orchestrator.notifyDroppedSteerSenders")(
      function* (threadId: ThreadId, runId: RunId) {
        const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
          turnItemStatuses: ["cancelled"],
          turnItemRunIds: [runId],
        });
        const dropped = turnItems.flatMap((item) =>
          item.type === "user_message" &&
          (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")
            ? [item.messageId]
            : [],
        );
        if (dropped.length === 0) return;
        const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
          messageIds: dropped,
        });
        for (const message of messages) {
          const senderThreadId = message.senderThreadId;
          if (senderThreadId === undefined || senderThreadId === threadId) continue;
          const sender = yield* projectionStore.getThreadShell(senderThreadId);
          if (sender === null || sender.archivedAt !== null) continue;
          const key = `${threadId}:${message.id}`;
          yield* dispatchWithReceipt({
            type: "message.dispatch",
            commandId: CommandId.make(`server:dropped-steer:${key}`),
            threadId: senderThreadId,
            messageId: MessageId.make(`message:dropped-steer:${key}`),
            text: `Your steer to thread ${threadId} may not have been delivered: Stop ended its turn before the agent confirmed reading it, though the agent may already have acted on it. Read that thread with liverary_thread_read before you send it again with liverary_thread_send: "${message.text}"`,
            notification: {
              source: { kind: "system" },
              outcome: "unknown",
              summary: "Steer delivery not confirmed",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
        }
      },
    );
    // Only these reactions tell a parent about its child before a restart; a dropped one leaves its task running.
    const updateDelegatedParentTask = Effect.fn("Orchestrator.updateDelegatedParentTask")(
      function* (childThreadId: ThreadId, syncRunId?: RunId) {
        const context = {
          threadId: childThreadId,
          ...(syncRunId === undefined ? {} : { runId: syncRunId }),
        };
        yield* syncDelegatedParentTask(childThreadId, { syncRunId, retry: false }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Retrying a delegated task update for its parent", {
              ...context,
              cause,
            }).pipe(
              Effect.andThen(
                syncDelegatedParentTask(childThreadId, { syncRunId, retry: true }).pipe(
                  Effect.retry({ schedule: parentTaskSyncRetry }),
                  Effect.delay("1 second"),
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to update a delegated task for its parent", {
                      ...context,
                      cause,
                    }),
                  ),
                  FiberSet.run(parentTaskSyncRetries),
                ),
              ),
            ),
          ),
        );
      },
    );

    const cancelDelegatedTask: OrchestratorV2Shape["cancelDelegatedTask"] = Effect.fn(
      "Orchestrator.cancelDelegatedTask",
    )(function* (input) {
      const { command } = input;
      return yield* threadDispatch.withLock(
        input.parentThreadId,
        Effect.gen(function* () {
          const { subagents } = yield* projectionStore
            .getThreadRecords(input.parentThreadId, ["subagents"], { subagentIds: [input.taskId] })
            .pipe(mapDispatchError(command));
          const task = subagents.find(
            (candidate) =>
              candidate.id === input.taskId &&
              candidate.origin === "app_owned" &&
              candidate.childThreadId === command.threadId &&
              isOrchestrationV2WorkActive(candidate.status),
          );
          const child = yield* projectionStore
            .getThreadRecords(
              command.threadId,
              ["runs", "messages", "subagents", "providerThreads"],
              { messageRoles: ["user"] },
            )
            .pipe(mapDispatchError(command));
          const followUpRun = child.runs
            .filter((run) => run.delegatedTaskId === input.taskId)
            .toSorted((a, b) => b.ordinal - a.ordinal)[0];
          const unsettled =
            followUpRun === undefined
              ? child.thread.forkedFrom?.type === "node" &&
                child.thread.forkedFrom.nodeId === input.taskId &&
                progressAfterTurn(child).state !== "result_available"
              : delegatedTaskTerminalStatus(runOutcome(followUpRun)) === null ||
                delegatedTaskAwaitsWork(delegatedTaskRuns(child, input.taskId), child);
          yield* threadDispatch.withLock(
            command.threadId,
            Effect.gen(function* () {
              // Hold intake closed until descendants stop and this thread's Stop commits.
              yield* input.stopDescendants((command) =>
                commandThreadId(command) === input.command.threadId
                  ? dispatchWithReceiptEffect(command)
                  : dispatchWithReceipt(command),
              );
              const child = yield* projectionStore
                .getThreadRecords(
                  command.threadId,
                  ["runs", "messages", "subagents", "providerThreads"],
                  { messageRoles: ["user"] },
                )
                .pipe(mapDispatchError(command));
              const followUpRun = child.runs
                .filter((run) => run.delegatedTaskId === input.taskId)
                .toSorted((a, b) => b.ordinal - a.ordinal)[0];
              const activeRun = child.runs
                .filter(isLiveRun)
                .toSorted((a, b) => b.ordinal - a.ordinal)[0];
              const cancelledRun = followUpRun ?? activeRun ?? progressAfterTurn(child).resultRun;
              const now = yield* DateTime.now;
              const cancelledTask =
                task !== undefined && unsettled && cancelledRun !== undefined
                  ? { ...task, cancelledRunId: cancelledRun.id, updatedAt: now }
                  : undefined;
              // The marker, Stop receipt and interrupt outbox commit together under both locks.
              yield* dispatchWithReceiptEffect(command, [], cancelledTask);
            }),
          );
          yield* finalizeAppOwnedSubagent(command.threadId).pipe(mapDispatchError(command));
        }),
      );
    });

    return {
      notifyDroppedSteerSenders,
      updateDelegatedParentTask,
      finalizeAppOwnedSubagent,
      cancelDelegatedTask,
    };
  },
);

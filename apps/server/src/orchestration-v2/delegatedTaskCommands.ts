import { remoteQuestionMessagePrefix } from "../peer/remoteQuestion.ts";
import {
  isOrchestrationV2RunLive as isLiveRun,
  type NodeId,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DelegatedCompletionCohort,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RemoteTaskChild,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  RunId,
} from "@liverary/contracts";
import { type makeMessageDelivery } from "./messageDelivery.ts";
import { providerTurnForRun } from "./messageDispatchRecords.ts";
import {
  completionParentEvent,
  completionTaskEvent,
  delegatedCompletionPlanEvents,
  delegatedTaskEvents,
  disposeDelegatedDelivery,
  isTerminalDelegatedTaskStatus,
  type makeDelegatedCompletionPlanner,
  updateDeliveryMessage,
} from "./delegatedCompletion.ts";
import { delegatedTaskFilter, type makeDelegatedTaskReader } from "./delegatedTaskRecords.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { followUpOwnerRun, isActiveRun } from "./CommandPolicy.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { applyToProjection, emptyProjection, ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import { subagentThreadTitle } from "@liverary/provider-core/server/subagentProjection";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./OrchestratorErrors.ts";

export const isUnobservedAcknowledgement = (
  command: OrchestrationV2ServerCommand,
): command is Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "delegated_task.completion-delivery.acknowledge" }
> & { readonly observedByRunId: null } =>
  command.type === "delegated_task.completion-delivery.acknowledge" &&
  command.observedByRunId === null;

export const makeDelegatedTaskCommands = Effect.fn("Orchestrator.makeDelegatedTaskCommands")(
  function* (
    {
      emit,
      emitQueuedRunCancellation,
      loadProjectionForCommand,
      nextTurnItemOrdinal,
      subagentCount,
    }: Pick<
      Effect.Success<typeof makeCommandRecords>,
      | "emit"
      | "emitQueuedRunCancellation"
      | "loadProjectionForCommand"
      | "nextTurnItemOrdinal"
      | "subagentCount"
    >,
    {
      stopReachedRun,
      readDelegatedCompletionPlanRecords,
      planDelegatedCompletionDelivery,
    }: {
      readonly stopReachedRun: Effect.Success<
        ReturnType<typeof makeMessageDelivery>
      >["stopReachedRun"];
      readonly readDelegatedCompletionPlanRecords: ReturnType<
        typeof makeDelegatedTaskReader
      >["readDelegatedCompletionPlanRecords"];
      readonly planDelegatedCompletionDelivery: ReturnType<
        typeof makeDelegatedCompletionPlanner<OrchestratorDispatchError>
      >["planDelegatedCompletionDelivery"];
    },
  ) {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectionStore = yield* ProjectionStoreV2;

    /**
     * Records a task that runs in a linked environment on its parent: the
     * task, its node and its turn item, as a local delegation does, but no child
     * thread here. The parent's own checks are the local request's.
     */
    const dispatchRemoteDelegatedTaskRequest = Effect.fn(
      "orchestrationV2.dispatch.remoteDelegatedTaskRequest",
    )(function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.remote.request" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* projectionStore
        .getThreadRecords(command.parentThreadId, ["runs", "subagents"], {
          runStatuses: ["preparing", "starting", "running", "waiting"],
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      // A follow-up to a finished task there binds as one to a child here does.
      const followsUp = parentProjection.subagents.some(
        (task) =>
          task.result !== null &&
          task.remoteChild?.environmentId === command.remoteChild.environmentId &&
          task.remoteChild.threadId === command.remoteChild.threadId,
      );
      // Finding the last run scans the parent's history, so only an idle parent's follow-up does it.
      const parentRuns =
        followsUp && parentProjection.runs.length === 0
          ? (yield* projectionStore
              .getThreadRecords(command.parentThreadId, ["runs"], {
                runStatuses: [],
                includeLatestExecutedRun: true,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
                ),
              )).runs
          : parentProjection.runs;
      const parentRun = parentRuns.find((candidate) => candidate.id === command.parentRunId);
      if (
        parentRun === undefined ||
        (followsUp ? parentRun.id !== followUpOwnerRun(parentRuns)?.id : !isActiveRun(parentRun)) ||
        parentRun.rootNodeId === null
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is not active.`,
        });
      }
      if (yield* stopReachedRun(command, command.parentThreadId, parentRun.id)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Parent run ${command.parentRunId} is stopping.`,
        });
      }
      const parentRunRecords = yield* projectionStore
        .getRunProviderRecords(command.parentThreadId, parentRun.id, parentRun.rootNodeId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const now = yield* DateTime.now;
      const taskNodeId = idAllocator.derive.delegatedTaskNode({ commandId: command.commandId });
      const taskTurnItemId = idAllocator.derive.delegatedTaskTurnItem({
        commandId: command.commandId,
      });
      const taskTitle = subagentThreadTitle({
        parentTitle: parentProjection.thread.title,
        prompt: command.task,
        ...(command.title === undefined ? {} : { title: command.title }),
        ordinal: (yield* subagentCount(command.parentThreadId)) + 1,
      });
      const common = {
        threadId: command.parentThreadId,
        runId: parentRun.id,
        nodeId: taskNodeId,
        driver: command.driver,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
      };
      const status = command.queued === true ? "pending" : "running";
      const emitEvent = emit(events, command);
      yield* emitEvent({
        ...common,
        type: "node.updated",
        payload: {
          id: taskNodeId,
          threadId: command.parentThreadId,
          runId: parentRun.id,
          parentNodeId: command.parentNodeId,
          rootNodeId: parentRun.rootNodeId,
          kind: "subagent",
          status,
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      yield* emitEvent({
        ...common,
        type: "subagent.updated",
        payload: {
          id: taskNodeId,
          threadId: command.parentThreadId,
          runId: parentRun.id,
          parentNodeId: command.parentNodeId,
          origin: "app_owned",
          createdBy: "agent",
          driver: command.driver,
          providerInstanceId: command.modelSelection.instanceId,
          providerThreadId: null,
          childThreadId: null,
          remoteChild: command.remoteChild,
          nativeTaskRef: null,
          prompt: command.task,
          title: command.title ?? null,
          model: command.modelSelection.model,
          modelSelection: command.modelSelection,
          ...(command.completionWake === undefined
            ? {}
            : { completionWake: command.completionWake }),
          status,
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });
      yield* emitEvent({
        ...common,
        type: "turn-item.updated",
        payload: {
          id: taskTurnItemId,
          threadId: command.parentThreadId,
          runId: parentRun.id,
          nodeId: taskNodeId,
          providerThreadId: parentRun.providerThreadId,
          providerTurnId: providerTurnForRun(parentRunRecords, parentRun)?.id ?? null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* nextTurnItemOrdinal(parentProjection),
          status,
          title: command.title ?? taskTitle,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "subagent",
          subagentId: taskNodeId,
          origin: "app_owned",
          driver: command.driver,
          providerInstanceId: command.modelSelection.instanceId,
          childThreadId: null,
          remoteChild: command.remoteChild,
          prompt: command.task,
          result: null,
        },
      });
    });

    /**
     * Completes a task that ran in a linked environment: the parent half of
     * `finalizeAppOwnedSubagent`, with the result its thread there ended with.
     * It runs under the parent's lock, so it never interleaves with a wake
     * policy change or a delivery on the same task.
     */
    const dispatchRemoteDelegatedTaskComplete = Effect.fn(
      "orchestrationV2.dispatch.remoteDelegatedTaskComplete",
    )(function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.remote.complete" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentTask = yield* loadProjectionForCommand(
        command,
        ["subagents", "nodes", "turnItems"],
        delegatedTaskFilter(command.taskId),
      );
      const task = parentTask.subagents.find(
        (candidate) =>
          candidate.id === command.taskId &&
          candidate.origin === "app_owned" &&
          candidate.remoteChild !== undefined,
      );
      if (task?.remoteChild === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} is not a remote task of thread ${command.parentThreadId}.`,
        });
      }
      if (
        command.stoppedThere === "stopped" &&
        (command.stopCount ?? 0) !== (task.remoteChild.stopCount ?? 0)
      )
        return;
      const remoteChild =
        command.stoppedThere === undefined
          ? task.remoteChild
          : { ...task.remoteChild, stoppedThere: true };
      // The first result stands; a repeated follower report records nothing, which
      // the dispatcher refuses. A stop there after the result is still recorded, but
      // a run that ended by itself does not settle a stop the task here still owes.
      if (task.result !== null) {
        // A Stop or cancel here that lost the race to the result still owes its stop.
        if (command.stoppedThere === undefined) {
          return yield* emitRemoteStopOwed(events, command, task, task.remoteChild!);
        }
        const owesStop =
          task.status === "cancelled" ||
          task.status === "interrupted" ||
          task.remoteChild?.stoppedThere === false;
        if (
          task.remoteChild?.stoppedThere === true ||
          (owesStop && command.stoppedThere !== "stopped")
        )
          return;
        const now = yield* DateTime.now;
        yield* emit(
          events,
          command,
        )({
          type: "subagent.updated",
          threadId: command.parentThreadId,
          ...(task.runId === null ? {} : { runId: task.runId }),
          nodeId: task.id,
          driver: task.driver,
          occurredAt: now,
          payload: { ...task, remoteChild, updatedAt: now },
        });
        return;
      }
      // Cancelling a wake can move delivery to a sibling between the follower's lookup
      // and this commit. Check who owns the answer now, under the parent lock.
      const owner =
        command.remoteResultRunId === undefined
          ? undefined
          : (yield* loadProjectionForCommand(command, ["subagents"], {
              subagentRemoteResult: {
                environmentId: remoteChild.environmentId,
                threadId: remoteChild.threadId,
                runId: command.remoteResultRunId,
              },
            })).subagents[0];
      const now = yield* DateTime.now;
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        remoteChild,
        status: command.status,
        result: command.result,
        ...(command.remoteResultRunId === undefined
          ? {}
          : { remoteResultRunId: command.remoteResultRunId }),
        ...(owner !== undefined && task.completionDelivery === undefined
          ? {
              completionDelivery: {
                state: "disposed",
                observedByRunId: null,
                sharedRemoteResult: true,
              },
            }
          : {}),
        ...(command.executedModel === undefined ? {} : { executedModel: command.executedModel }),
        completedAt: now,
        updatedAt: now,
      };
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
        command.parentThreadId,
        task,
      );
      const plan = yield* planDelegatedCompletionDelivery({
        parentProjection,
        parentRun,
        task: updatedTask,
        now,
      }).pipe(mapDispatchError(command));
      const emitEvent = emit(events, command);
      for (const event of delegatedTaskEvents(parentTask, plan)) yield* emitEvent(event);
      const questionPrefix = remoteQuestionMessagePrefix(task.id);
      const queuedQuestionRuns = parentProjection.runs.filter(
        (run) => run.status === "queued" && run.userMessageId?.startsWith(questionPrefix) === true,
      );
      if (queuedQuestionRuns.length > 0) {
        const questionRecords = yield* projectionStore
          .getThreadRecords(command.parentThreadId, ["nodes", "attempts"], {
            nodeIds: queuedQuestionRuns.flatMap((run) =>
              run.rootNodeId === null ? [] : [run.rootNodeId],
            ),
            attemptIds: queuedQuestionRuns.flatMap((run) =>
              run.activeAttemptId === null ? [] : [run.activeAttemptId],
            ),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
            ),
          );
        for (const run of queuedQuestionRuns) {
          yield* emitQueuedRunCancellation({
            command,
            events,
            projection: questionRecords,
            run,
            now,
          });
        }
      }
    });

    /** Runs a pending remote task: the queued run there that carries it started. */
    const dispatchRemoteDelegatedTaskStart = Effect.fn(
      "orchestrationV2.dispatch.remoteDelegatedTaskStart",
    )(function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.remote.start" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const parentProjection = yield* loadProjectionForCommand(
        command,
        ["subagents", "nodes", "turnItems"],
        delegatedTaskFilter(command.taskId),
      );
      const task = parentProjection.subagents.find(
        (candidate) =>
          candidate.id === command.taskId &&
          candidate.origin === "app_owned" &&
          candidate.remoteChild !== undefined &&
          candidate.status === "pending" &&
          candidate.result === null,
      );
      if (task === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} is not a pending remote task of thread ${command.parentThreadId}.`,
        });
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      const updates = delegatedTaskEvents(parentProjection, {
        task: { ...task, status: "running", updatedAt: now },
      });
      for (const event of updates) yield* emitEvent(event);
    });

    /**
     * Owes a stop to the thread there of a remote task that already has its
     * result. Only `remoteChild.stoppedThere` changes, so the result and its
     * delivery stand; the follower sends the stop and clears it.
     */
    const dispatchRemoteDelegatedTaskStop = Effect.fn(
      "orchestrationV2.dispatch.remoteDelegatedTaskStop",
    )(function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.remote.stop" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { subagents } = yield* projectionStore
        .getThreadRecords(command.parentThreadId, ["subagents"], { subagentIds: [command.taskId] })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.parentThreadId, cause }),
          ),
        );
      const task = subagents.find(
        (candidate) =>
          candidate.id === command.taskId &&
          candidate.origin === "app_owned" &&
          candidate.remoteChild !== undefined &&
          candidate.result !== null,
      );
      if (task?.remoteChild === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} is not a finished remote task of thread ${command.parentThreadId}.`,
        });
      }
      yield* emitRemoteStopOwed(events, command, task, task.remoteChild);
    });

    const emitRemoteStopOwed = Effect.fn("orchestrationV2.dispatch.remoteStopOwed")(function* (
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "delegated_task.remote.complete" | "delegated_task.remote.stop" }
      >,
      task: OrchestrationV2Subagent,
      remoteChild: OrchestrationV2RemoteTaskChild,
    ) {
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "subagent.updated",
        threadId: command.parentThreadId,
        ...(task.runId === null ? {} : { runId: task.runId }),
        nodeId: task.id,
        driver: task.driver,
        occurredAt: now,
        payload: {
          ...task,
          remoteChild: {
            ...remoteChild,
            stoppedThere: false,
            stopCount: (remoteChild.stopCount ?? 0) + 1,
          },
          updatedAt: now,
        },
      });
    });

    // After blocking waits time out, enable later completions to wake the parent.
    // Hold the parent dispatch lock shared with finalization to serialize full-row writes.
    const dispatchDelegatedTaskWakePolicy = Effect.fn(
      "orchestrationV2.dispatch.delegatedTaskWakePolicy",
    )(function* (
      command: Extract<OrchestrationV2Command, { readonly type: "delegated_task.wake-policy" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { subagents } = yield* loadProjectionForCommand(command, ["subagents"], {
        subagentIds: [command.taskId],
      });
      const task = subagents.find(
        (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
      );
      if (task === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
        });
      }
      if (task.completionWake === command.completionWake) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} already wakes the parent with completionWake ${command.completionWake}.`,
        });
      }
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        completionWake: command.completionWake,
        updatedAt: now,
      };
      // Finalization already offered for ended parent runs; another offer would duplicate the wake.
      const { parentRun, ...parentProjection } = yield* readDelegatedCompletionPlanRecords(
        command.parentThreadId,
        task,
      );
      const completionPlan =
        command.completionWake === "always" &&
        isTerminalDelegatedTaskStatus(task.status) &&
        parentRun !== undefined &&
        isLiveRun(parentRun)
          ? yield* planDelegatedCompletionDelivery({
              parentProjection,
              parentRun,
              task: updatedTask,
              now,
            })
          : undefined;
      yield* emitEvent(completionTaskEvent(completionPlan?.task ?? updatedTask, now));
      if (!completionPlan) return;
      for (const event of delegatedCompletionPlanEvents(completionPlan, now))
        yield* emitEvent(event);
      return completionPlan.parentRun?.id;
    });

    const dispatchDelegatedTaskCompletionDeliveryResolution = Effect.fn(
      "Orchestrator.dispatchDelegatedTaskCompletionDeliveryResolution",
    )(function* (
      command: Extract<
        OrchestrationV2Command,
        {
          readonly type:
            | "delegated_task.completion-delivery.acknowledge"
            | "delegated_task.completion-delivery.dispose";
        }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const projection = yield* loadProjectionForCommand(command, ["subagents"], {
        subagentIds: [command.taskId],
      });
      const task = projection.subagents.find(
        (candidate) => candidate.id === command.taskId && candidate.origin === "app_owned",
      );
      if (task === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Delegated task ${command.taskId} is not an app-owned task of thread ${command.parentThreadId}.`,
        });
      }
      const state =
        command.type === "delegated_task.completion-delivery.acknowledge"
          ? "acknowledged"
          : "disposed";
      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      // A late wait can arrive after finalization held the result for its still-live spawning run.
      if (isUnobservedAcknowledgement(command)) {
        if (
          !isTerminalDelegatedTaskStatus(task.status) ||
          task.completionDelivery?.state !== "pending"
        )
          return;
        const { parentRun, ...records } = yield* readDelegatedCompletionPlanRecords(
          command.parentThreadId,
          task,
        );
        if (parentRun !== undefined && isLiveRun(parentRun)) return;
        const plan = yield* planDelegatedCompletionDelivery({
          parentProjection: records,
          parentRun,
          task,
          now,
        }).pipe(mapDispatchError(command));
        if (plan.task.completionDelivery?.state === "pending") return;
        yield* emitEvent(completionTaskEvent(plan.task, now));
        for (const event of delegatedCompletionPlanEvents(plan, now)) yield* emitEvent(event);
        return plan.parentRun?.id;
      }
      // task_status and liverary_thread_read use distinct command IDs, so two
      // valid observations can race after their read preflight. Re-emit the
      // existing task row so the second dispatch is a successful idempotent
      // no-op rather than "already acknowledged/disposed" or empty-events.
      if (
        task.completionDelivery?.state === state ||
        (command.type === "delegated_task.completion-delivery.acknowledge" &&
          task.completionDelivery?.state === "disposed")
      ) {
        yield* emitEvent(completionTaskEvent(task, now));
        return;
      }
      const {
        runs: [parentRun],
      } = yield* loadProjectionForCommand(command, ["runs"], {
        runIds: task.runId === null ? [] : [task.runId],
      });
      const updatedTask: OrchestrationV2Subagent = {
        ...task,
        completionDelivery: {
          state,
          observedByRunId:
            command.type === "delegated_task.completion-delivery.acknowledge"
              ? command.observedByRunId
              : null,
        },
        updatedAt: now,
      };
      yield* emitEvent(completionTaskEvent(updatedTask, now));
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort === undefined ||
        delivery === null ||
        delivery === undefined
      ) {
        return;
      }
      if (!delivery.taskIds.includes(task.id)) {
        return;
      }

      const { messages } = yield* loadProjectionForCommand(command, ["messages"], {
        messageRoles: ["user"],
        messageIds: [delivery.messageId],
      });
      const message = messages.find((row) => row.id === delivery.messageId);
      const deliveryRunId = message?.runId ?? null;
      const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
        runIds: deliveryRunId === null ? [] : [deliveryRunId],
      });
      const remainingTaskIds = delivery.taskIds.filter((taskId) => taskId !== task.id);
      const deliveryRun = runs.find((row) => row.id === deliveryRunId);
      const clearDelivery =
        remainingTaskIds.length === 0 &&
        (deliveryRun === undefined || deliveryRun.status === "queued");
      const updatedCohort: OrchestrationV2DelegatedCompletionCohort = {
        ...cohort,
        delivery: clearDelivery
          ? null
          : {
              ...delivery,
              taskIds: remainingTaskIds,
            },
      };
      yield* emitEvent(
        completionParentEvent({ ...parentRun, delegatedCompletion: updatedCohort }, now),
      );

      if (deliveryRun?.status === "queued") {
        if (remainingTaskIds.length === 0) {
          const rootNodeFilter = {
            nodeIds: deliveryRun.rootNodeId === null ? [] : [deliveryRun.rootNodeId],
          };
          yield* emitQueuedRunCancellation({
            command,
            events,
            // Attempts have no id filter; a wake that never started has no attempt to cancel.
            projection:
              deliveryRun.activeAttemptId === null
                ? {
                    attempts: [],
                    ...(yield* loadProjectionForCommand(command, ["nodes"], rootNodeFilter)),
                  }
                : yield* loadProjectionForCommand(command, ["nodes", "attempts"], rootNodeFilter),
            run: deliveryRun,
            now,
          });
          return parentRun.id;
        }
        if (message !== undefined) {
          const { subagents: remainingTasks } = yield* loadProjectionForCommand(
            command,
            ["subagents"],
            { subagentIds: remainingTaskIds },
          );
          yield* emitEvent({
            type: "message.updated",
            threadId: command.parentThreadId,
            runId: deliveryRun.id,
            ...(deliveryRun.rootNodeId === null ? {} : { nodeId: deliveryRun.rootNodeId }),
            providerInstanceId: deliveryRun.providerInstanceId,
            occurredAt: now,
            payload: updateDeliveryMessage(
              message,
              parentRun.id,
              { ...delivery, taskIds: remainingTaskIds },
              remainingTasks,
              now,
            ),
          });
        }
      }
      return parentRun.id;
    });

    type CompletionRecords = Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">;
    type CompletionDisposal =
      | { readonly cancelQueuedDelivery: false; readonly projection: CompletionRecords }
      | {
          readonly cancelQueuedDelivery?: true;
          readonly projection: CompletionRecords &
            Pick<OrchestrationV2ThreadProjection, "messages" | "nodes" | "attempts">;
        };

    const emitRemoteTaskCompletion = Effect.fn("Orchestrator.emitRemoteTaskCompletion")(function* (
      command: OrchestrationV2ServerCommand,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      task: OrchestrationV2Subagent,
      now: DateTime.Utc,
      interruptedParentRunId?: RunId,
    ) {
      const emitEvent = emit(events, command);
      let completed = task;
      let deliveryEvents: ReturnType<typeof delegatedCompletionPlanEvents> = [];
      // The interrupted wake's terminal event reserves pending results in its own run.
      // A sibling from another run needs its own delivery in this same transaction.
      if (task.completionDelivery?.state !== "disposed" && task.runId !== interruptedParentRunId) {
        const { parentRun, ...records } = yield* readDelegatedCompletionPlanRecords(
          task.threadId,
          task,
        ).pipe(mapDispatchError(command));
        // Several cancelled answers can move to the same run. Extend its latest plan.
        const pending = yield* Ref.get(events);
        const projection =
          pending.length === 0
            ? undefined
            : pending.reduce<OrchestrationV2ThreadProjection>(applyToProjection, {
                ...emptyProjection({ payload: records.thread, occurredAt: now }),
                ...records,
                runs: parentRun === undefined ? records.runs : [parentRun, ...records.runs],
              });
        const plan = yield* planDelegatedCompletionDelivery({
          parentProjection: projection ?? records,
          parentRun: projection?.runs.find((run) => run.id === task.runId) ?? parentRun,
          task,

          now,
        }).pipe(mapDispatchError(command));
        completed = plan.task;
        deliveryEvents = delegatedCompletionPlanEvents(plan, now);
      }
      yield* emitEvent(completionTaskEvent(completed, now));
      for (const event of deliveryEvents) yield* emitEvent(event);
      return completed.completionDelivery?.state !== "disposed";
    });

    const disposeDelegatedCompletionCohort = Effect.fn(
      "Orchestrator.disposeDelegatedCompletionCohort",
    )(function* (
      input: CompletionDisposal & {
        readonly command: OrchestrationV2ServerCommand;
        readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
        readonly parentRunId: RunId;
        readonly disposition: "stopped" | "disposed";
        readonly now: DateTime.Utc;
        readonly interruptedWakeTaskIds?: ReadonlyArray<NodeId>;
      },
    ) {
      const cohort = input.projection.runs.find(
        (run) => run.id === input.parentRunId,
      )?.delegatedCompletion;
      const tasks = input.projection.subagents.filter(
        (task) => task.origin === "app_owned" && task.runId === input.parentRunId,
      );
      const wakeTaskIds = input.interruptedWakeTaskIds;
      // A turn interrupt leaves other runs waiting for their answers. Stop ends every wait.
      const interruptedRunId =
        input.command.type === "run.interrupt" && !input.command.holdQueue
          ? input.command.runId
          : undefined;
      let keepTransferredReply = false;
      if (
        cohort?.disposition === "open" &&
        (wakeTaskIds !== undefined || interruptedRunId === input.parentRunId)
      ) {
        const interrupted = wakeTaskIds && new Set(wakeTaskIds);
        for (const task of tasks) {
          const state = task.completionDelivery?.state;
          if (interrupted && !interrupted.has(task.id)) continue;
          if (
            state !== "claimed" ||
            task.remoteChild === undefined ||
            task.remoteResultRunId === undefined
          )
            continue;
          const { subagents } = yield* loadProjectionForCommand(input.command, ["subagents"], {
            subagentRemoteResult: {
              environmentId: task.remoteChild.environmentId,
              threadId: task.remoteChild.threadId,
              runId: task.remoteResultRunId,
              shared: true,
            },
          });
          for (const sibling of subagents) {
            if (interrupted?.has(sibling.id) || sibling.runId === interruptedRunId) continue;
            const transferred = yield* emitRemoteTaskCompletion(
              input.command,
              input.events,
              {
                ...sibling,
                completionDelivery: { state: "pending", observedByRunId: null },
                updatedAt: input.now,
              },
              input.now,
              input.parentRunId,
            );
            if (!transferred) continue;
            if (sibling.runId === input.parentRunId) keepTransferredReply = true;
            break;
          }
        }
      }

      const plan = disposeDelegatedDelivery({
        ...input,
        keepTransferredReply,
        projection:
          input.cancelQueuedDelivery === false
            ? { ...input.projection, messages: [] }
            : input.projection,
      });
      if (!plan) return;
      const emitEvent = emit(input.events, input.command);
      for (const event of plan.events) yield* emitEvent(event);
      if (input.cancelQueuedDelivery !== false && plan.queuedRun) {
        yield* emitQueuedRunCancellation({
          command: input.command,
          events: input.events,
          projection: input.projection,
          run: plan.queuedRun,
          now: input.now,
        });
      }
    });

    return {
      dispatchRemoteDelegatedTaskRequest,
      dispatchRemoteDelegatedTaskComplete,
      dispatchRemoteDelegatedTaskStart,
      dispatchRemoteDelegatedTaskStop,
      dispatchDelegatedTaskWakePolicy,
      dispatchDelegatedTaskCompletionDeliveryResolution,
      disposeDelegatedCompletionCohort,
    };
  },
);

import { guestShareAfterCancelledSend } from "./guestMessages.ts";
import type { ProjectId, ServerSettings as ServerSettingsValue } from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  type NodeId,
  type ModelSelection,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { ensureWithinTurnInputLimit, type makeMessageDelivery } from "./messageDelivery.ts";
import { type MessageCommand } from "./messageDispatchRecords.ts";
import { refuseMovedThread } from "./threadMutationGuards.ts";
import { unfinishedThreadWork } from "./threadMutationGuards.ts";
import { outputRequestProblem } from "./runOutput.ts";
import * as PreparedRun from "./preparedRun.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { worktreeSetupPending } from "./runReactions.ts";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import { type makeDelegatedTaskCommands } from "./delegatedTaskCommands.ts";
import {
  usageLimitHoldsQueue,
  findQueuedRun,
  selectedMessagePositions,
  queuedRunsInDeliveryOrder,
  reorderQueuedRuns,
  queuePositionEvents,
  queuedRunModelSelection,
} from "./QueuedRunOrder.ts";
import { queuedRunEditEvents } from "./queuedRunEvents.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./OrchestratorErrors.ts";

export function instanceDisabledForProject(
  settings: Pick<ServerSettingsValue, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId,
  providerInstanceId: ProviderInstanceId,
): boolean {
  const projectOverride =
    settings.projectSettingsOverrides[projectId]?.providerInstances?.[providerInstanceId]?.enabled;
  if (projectOverride !== undefined) return !projectOverride;
  const machineInstance = Object.hasOwn(settings.providerInstances, providerInstanceId)
    ? settings.providerInstances[providerInstanceId]
    : undefined;
  return machineInstance !== undefined && !resolveProviderInstanceEnabled(machineInstance);
}

export const makeQueuedRunCommands = Effect.fn("Orchestrator.makeQueuedRunCommands")(function* (
  {
    loadProjectionForCommand,
    nextTurnItemOrdinal,
    emit,
    emitQueuedRunCancellation,
  }: Pick<
    Effect.Success<typeof makeCommandRecords>,
    "loadProjectionForCommand" | "nextTurnItemOrdinal" | "emit" | "emitQueuedRunCancellation"
  >,
  {
    ensureGoalCommandSupported,
    limitForbidsParkedSteer,
    stopReachedRun,
  }: Pick<
    Effect.Success<ReturnType<typeof makeMessageDelivery>>,
    "ensureGoalCommandSupported" | "limitForbidsParkedSteer" | "stopReachedRun"
  >,
  disposeDelegatedCompletionCohort: Effect.Success<
    ReturnType<typeof makeDelegatedTaskCommands>
  >["disposeDelegatedCompletionCohort"],
) {
  const checkpointService = yield* CheckpointServiceV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimePolicy = yield* RuntimePolicyV2;

  const prepareMessageCheckpoint = Effect.fn("Orchestrator.prepareMessageCheckpoint")(function* (
    command: MessageCommand | PreparedRun.Command,
    thread: OrchestrationV2AppThread,
    modelSelection: ModelSelection,
    input: {
      readonly runId: RunId;
      readonly rootNodeId: NodeId;
      readonly providerThreadId: ProviderThreadId;
      readonly now: DateTime.Utc;
      readonly sessionCwd?: string | null | undefined;
    },
  ) {
    const policy = yield* runtimePolicy
      .resolve({ thread, modelSelection })
      .pipe(mapDispatchError(command));
    return yield* checkpointService
      .prepareRootRunScope({
        threadId: command.threadId,
        runId: input.runId,
        rootNodeId: input.rootNodeId,
        providerThreadId: input.providerThreadId,
        cwd: policy.cwd ?? input.sessionCwd ?? thread.worktreePath ?? process.cwd(),
        createdAt: input.now,
      })
      .pipe(mapDispatchError(command));
  });

  const enqueueTurnStart = (
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    { commandId, threadId }: Pick<MessageCommand, "commandId" | "threadId">,
    runId: RunId,
  ) =>
    Ref.update(effects, (existing) => [
      ...existing,
      {
        id: `effect:${commandId}:provider-turn.start:${runId}`,
        commandId,
        threadId,
        request: { type: "provider-turn.start", runId },
      } satisfies PendingOrchestrationEffectV2,
    ]);

  const dispatchQueuedRunReorder = Effect.fn("Orchestrator.dispatchQueuedRunReorder")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.reorder" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runStatuses: ["queued"],
    });
    const messages = yield* readQueuedMessages(command.threadId, runs);
    const reordered = reorderQueuedRuns({ runs, messages }, command);
    if (typeof reordered === "string") {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: reordered,
      });
    }
    const emitEvent = emit(events, command);
    for (const event of queuePositionEvents(reordered, 1, yield* DateTime.now)) {
      yield* emitEvent(event);
    }
  });

  const dispatchQueuedRunCancel = Effect.fn("Orchestrator.dispatchQueuedRunCancel")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.cancel" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    // Settling disposes a cancelled wake's whole cohort, so a sibling's late result cannot unsettle it.
    disposes: "wake" | "cohort" = "wake",
  ) {
    const target = yield* loadProjectionForCommand(command, ["runs", "messages"], {
      runIds: [command.runId],
      messageRoles: ["user"],
      messageRunIds: [command.runId],
    });
    const selected = findQueuedRun(target, command.runId);
    if (selected === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const { queuedRun, queuedMessage } = selected;
    const completion = queuedMessage?.delegatedCompletion;
    const parentIds = completion === undefined ? [] : [completion.parentRunId];
    const projection = yield* loadProjectionForCommand(
      command,
      ["nodes", "attempts", "runs", "subagents"],
      {
        nodeIds: queuedRun.rootNodeId === null ? [] : [queuedRun.rootNodeId],
        attemptIds: queuedRun.activeAttemptId === null ? [] : [queuedRun.activeAttemptId],
        runIds: parentIds,
        subagentRunIds: parentIds,
      },
    );
    const now = yield* DateTime.now;
    if (completion !== undefined) {
      yield* disposeDelegatedCompletionCohort({
        command,
        events,
        projection: { ...projection, messages: target.messages },
        parentRunId: completion.parentRunId,
        disposition: "disposed",
        now,
        cancelQueuedDelivery: false,
        ...(disposes === "wake" ? { interruptedWakeTaskIds: completion.taskIds } : {}),
      });
    }
    yield* emitQueuedRunCancellation({ command, events, projection, run: queuedRun, now });
    const guest = queuedMessage?.context?.guest;
    if (guest !== undefined) {
      const thread = guestShareAfterCancelledSend(projection.thread, guest, now);
      if (thread !== projection.thread) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.guest-share-updated",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: thread,
        });
      }
    }
  });

  const dispatchRunOutputSubmit = Effect.fn("Orchestrator.dispatchRunOutputSubmit")(function* (
    command: Extract<OrchestrationV2InternalCommand, { readonly type: "run.output.submit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* projectionStore
      .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
      .pipe(mapDispatchError(command));
    if (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause:
          projection.thread.deletedAt !== null
            ? `Thread ${command.threadId} is deleted.`
            : `Thread ${command.threadId} is archived.`,
      });
    }
    const run = projection.runs.find((candidate) => candidate.id === command.runId);
    if (run?.outputSchema === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was not asked for a result.`,
      });
    }
    // The service picks the active run, but the run can end before this command is its turn. A
    // turn that completed without its result still owes it, and a later turn may give it.
    const owes = run.status === "completed" && run.output === undefined;
    if (!isActiveRun(run) && !owes) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is ${run.status} and takes no result.`,
      });
    }
    // A stopped run stays active until its provider settles; what it submits then is not kept.
    if (yield* stopReachedRun(command, command.threadId, run.id)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} was stopped and takes no result.`,
      });
    }
    const now = yield* DateTime.now;
    yield* emit(
      events,
      command,
    )({
      type: "run.output-submitted",
      threadId: command.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        runId: run.id,
        output: { value: command.value, submittedAt: DateTime.formatIso(now) },
      },
    });
  });

  const dispatchQueueResume = Effect.fn("Orchestrator.dispatchQueueResume")(function* (
    command: Extract<OrchestrationV2Command, { type: "queued-run.start" | "queue.resume" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    const { thread, runs } = yield* loadProjectionForCommand(command, ["runs"], {
      runStatuses: unfinishedThreadWork.runStatuses,
      includeLatestExecutedRun: true,
    });
    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      return yield* reject(`Thread ${command.threadId} is not active.`);
    }
    const queued = runs.filter((run) => run.status === "queued");
    const messages = yield* readQueuedMessages(command.threadId, queued);
    const projection = { thread, runs, messages };
    const selectedRunId = command.type === "queued-run.start" ? command.runId : undefined;
    const selectedRun =
      selectedRunId === undefined ? undefined : queued.find((run) => run.id === selectedRunId);
    if (selectedRunId !== undefined) {
      const selectedMessage = messages.find((message) => message.id === selectedRun?.userMessageId);
      if (
        selectedRun === undefined ||
        selectedMessage === undefined ||
        selectedMessage.delegatedCompletion !== undefined ||
        selectedMessage.notification !== undefined ||
        runs.some(isActiveRun)
      ) {
        return yield* reject(
          "A queued user message can only be sent now while the thread is stopped.",
        );
      }
    }
    const nextRun = selectedRun ?? queuedRunsInDeliveryOrder(projection)[0];
    const nextInstanceId =
      nextRun === undefined
        ? thread.providerInstanceId
        : queuedRunModelSelection(projection, nextRun).instanceId;
    // A manual start only honors a usage limit on the latest executed run.
    const latest = latestExecutedRun(runs);
    if (latest?.status === "failed" && latest.providerInstanceId === nextInstanceId) {
      const failure = yield* loadProjectionForCommand(command, ["turnItems", "providerSessions"], {
        turnItemTypes: ["error"],
        turnItemStatuses: ["failed"],
        turnItemRunId: latest.id,
      });
      if (usageLimitHoldsQueue({ ...failure, runs }, nextInstanceId)) {
        return yield* reject("Continue the limited thread before resuming its queue.");
      }
    }
    if (
      selectedRun !== undefined &&
      instanceDisabledForProject(
        yield* serverSettings.getSettings.pipe(Effect.orDie),
        thread.projectId,
        nextInstanceId,
      )
    ) {
      return yield* reject(
        `Provider instance ${nextInstanceId} is disabled for this project. Choose another provider or enable it before sending this message.`,
      );
    }
    // A later run can finish while an older worktree setup still blocks the queue.
    if (
      thread.worktreePath === null &&
      worktreeSetupPending(
        yield* loadProjectionForCommand(command, ["runs"], {
          runStatuses: ["failed", "interrupted"],
        }),
      )
    ) {
      return yield* reject("Retry worktree setup or choose a workspace before resuming the queue.");
    }
    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    const positions =
      selectedRun === undefined ? undefined : selectedMessagePositions(projection, selectedRun);
    for (const run of queued) {
      const queuePosition = positions?.get(run.id);
      yield* emitEvent({
        type: "run.updated",
        threadId: command.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          ...run,
          queueHeld: false,
          ...(queuePosition === undefined ? {} : { queuePosition }),
        },
      });
    }
    if (queued.length === 0) {
      yield* emitEvent({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: thread,
      });
    }
  });

  const dispatchQueuedRunEdit = Effect.fn("Orchestrator.dispatchQueuedRunEdit")(function* (
    command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    if (command.text.trim().length === 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${command.runId} cannot be edited to an empty message.`,
      });
    }
    const projection = yield* loadProjectionForCommand(command, ["runs", "messages", "turnItems"], {
      runIds: [command.runId],
      messageRunIds: [command.runId],
      turnItemRunId: command.runId,
      turnItemTypes: ["user_message"],
      messageRoles: ["user"],
    });
    const selected = findQueuedRun(projection, command.runId);
    if (selected === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Run ${command.runId} is not queued.`,
      });
    }
    const { queuedRun, queuedMessage } = selected;
    if (queuedMessage === undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Queued run ${queuedRun.id} has no user message.`,
      });
    }
    if (
      queuedMessage.delegatedCompletion !== undefined ||
      queuedMessage.notification !== undefined
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Automatic completion deliveries cannot be edited.",
      });
    }
    // The agent text and the shown text of a guest message must stay the guest's words.
    if (queuedMessage.context?.guest !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "A guest's message cannot be edited. Cancel it instead.",
      });
    }
    yield* ensureWithinTurnInputLimit(command, command.text);
    const modelSelection = command.modelSelection ?? queuedRunModelSelection(projection, queuedRun);
    const edited = {
      text: command.text,
      attachments: command.attachments ?? queuedMessage.attachments,
    };
    yield* ensureGoalCommandSupported(command, edited, modelSelection.instanceId);
    const editProblem =
      queuedRun.outputSchema === undefined
        ? null
        : outputRequestProblem(queuedRun.outputSchema, edited);
    if (editProblem !== null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: editProblem,
      });
    }
    const plan = queuedRunEditEvents({
      command,
      run: queuedRun,
      message: queuedMessage,
      turnItems: projection.turnItems,
      clearParkedSteer:
        queuedRun.steerWhenReadyRunId !== undefined &&
        (isSlashCommand(edited) || (yield* limitForbidsParkedSteer)),
      now: yield* DateTime.now,
    });
    const emitEvent = emit(events, command);
    for (const event of plan.events) yield* emitEvent(event);
    const { droppedAttachmentIds } = plan;
    if (droppedAttachmentIds.length > 0) {
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:attachment.cleanup`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "attachment.cleanup",
            attachmentIds: droppedAttachmentIds,
            skipReferenced: true,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    }
  });

  const readQueuedMessages = Effect.fn("Orchestrator.readQueuedMessages")(function* (
    threadId: ThreadId,
    queuedRuns: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const messages = yield* projectionStore
      .getMessagesById(
        threadId,
        queuedRuns.map((run) => run.userMessageId),
      )
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    return Array.from(messages.values()).filter((message) => message.role === "user");
  });

  function* applyPreparedRun(
    command: PreparedRun.Command,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  ) {
    const reject = (cause: string) =>
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause,
      });
    const retry = command.type === "prepared-run.retry";
    if (retry) {
      const retryStopped = yield* WorktreeSetupTracker.WorkspaceRetryStopped;
      if (yield* retryStopped) return yield* reject("Workspace preparation retry was stopped.");
    }
    const projection = yield* loadProjectionForCommand(
      command,
      ["runs", "attempts", "nodes", "providerThreads", "turnItems"],
      {
        turnItemTypes: retry
          ? ["command_execution", "error", "run_interrupt_request", "run_interrupt_result"]
          : ["command_execution"],
        turnItemRunId: command.runId,
      },
    );
    if (retry) yield* refuseMovedThread(command, projection.thread.handoff);
    const state = PreparedRun.resolve(command, projection);
    if (typeof state === "string") return yield* reject(state);

    const now = yield* DateTime.now;
    const emitEvent = emit(events, command);
    switch (command.type) {
      case "prepared-run.progress":
        yield* emitEvent(PreparedRun.progressEvent(state, command, now));
        break;
      case "prepared-run.release": {
        const checkpointScope = yield* prepareMessageCheckpoint(
          command,
          projection.thread,
          state.run.modelSelection,
          {
            runId: state.run.id,
            rootNodeId: state.rootNode.id,
            providerThreadId: state.providerThread.id,
            now,
          },
        );
        for (const event of PreparedRun.releaseEvents(state, checkpointScope, now)) {
          yield* emitEvent(event);
        }
        yield* enqueueTurnStart(effects, command, state.run.id);
        break;
      }
      case "prepared-run.fail": {
        const errorId = idAllocator.derive.turnItemFromProviderItem({
          driver: state.providerThread.driver,
          nativeItemId: `workspace-preparation-failure:${state.run.id}`,
        });
        const ordinal = yield* nextTurnItemOrdinal(projection);
        for (const event of PreparedRun.failureEvents(state, command, now, errorId, ordinal)) {
          yield* emitEvent(event);
        }
        break;
      }
      case "prepared-run.retry":
        for (const event of PreparedRun.retryEvents(state, projection, now)) {
          yield* emitEvent(event);
        }
        break;
    }
  }

  const dispatchPreparedRun = {
    "prepared-run.progress": Effect.fn("Orchestrator.dispatchPreparedRunProgress")(
      applyPreparedRun,
    ),
    "prepared-run.release": Effect.fn("Orchestrator.dispatchPreparedRunRelease")(applyPreparedRun),
    "prepared-run.fail": Effect.fn("Orchestrator.dispatchPreparedRunFail")(applyPreparedRun),
    "prepared-run.retry": Effect.fn("Orchestrator.dispatchPreparedRunRetry")(applyPreparedRun),
  };

  return {
    dispatchQueuedRunCancel,
    dispatchQueuedRunReorder,
    readQueuedMessages,
    dispatchRunOutputSubmit,
    dispatchQueueResume,
    dispatchQueuedRunEdit,
    dispatchPreparedRun,
    prepareMessageCheckpoint,
    enqueueTurnStart,
  };
});

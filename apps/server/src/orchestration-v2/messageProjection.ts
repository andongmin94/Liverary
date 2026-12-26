import { WORKSPACE_MISSING_ERROR_CODE } from "@liverary/contracts/orchestrationV2";
import { conversationProviderThread } from "./messageContext.ts";
import { isLaunchCompletion } from "./NotificationMailbox.ts";
import { idleCompactionWindow } from "./IdleCompaction.ts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitBlockedRun,
  usageLimitRecoveryResetAt,
} from "@liverary/shared/orchestrationV2ThreadError";
import {
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  ThreadId,
} from "@liverary/contracts";
import { type makeMessageDelivery } from "./messageDelivery.ts";
import { type MessageCommand } from "./messageDispatchRecords.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { isActiveRun } from "./CommandPolicy.ts";
import { restartContinuationSource } from "./restartContinuationPolicy.ts";
import {
  applyToProjection,
  emptyProjection,
  threadShellFromProjection,
  ProjectionStoreV2,
  type ProjectionRecordFilter,
} from "./ProjectionStore.ts";
import { type makeCommandRecords } from "./commandRecords.ts";
import { OrchestratorDispatchError, OrchestratorProjectionError } from "./OrchestratorErrors.ts";
import type { makeRunCapture } from "./runReactions.ts";

export const makeMessageProjection = Effect.fn("Orchestrator.makeMessageProjection")(function* (
  { emit }: Pick<Effect.Success<typeof makeCommandRecords>, "emit">,
  {
    stopReachedRun,
    lostWorkOwner,
  }: Pick<
    Effect.Success<ReturnType<typeof makeMessageDelivery>>,
    "stopReachedRun" | "lostWorkOwner"
  >,
  { holdRunAwaitingCapture }: Pick<Effect.Success<typeof makeRunCapture>, "holdRunAwaitingCapture">,
) {
  const projectionStore = yield* ProjectionStoreV2;

  // Runs in every command transaction; avoid reading thousands of finished leaf nodes.
  const readCommandProjection = (
    threadId: ThreadId,
    recent?: ProjectionRecordFilter["recentCommandRuns"],
  ): Effect.Effect<OrchestrationV2ThreadProjection, OrchestratorProjectionError> =>
    projectionStore
      .getThreadRecords(
        threadId,
        [
          "runs",
          "attempts",
          "nodes",
          "subagents",
          "providerSessions",
          "providerThreads",
          "providerTurns",
          "runtimeRequests",
          "messages",
          "turnItems",
          "checkpointScopes",
          "contextTransfers",
        ],
        {
          runtimeRequestStatuses: ["pending"],
          turnItemTypes: ["user_message", "error"],
          messageRoles: ["user"],
          omitSettledLeafNodes: true,
          // Commands here read only undelivered or active tasks; a dispatcher thread keeps
          // thousands of delivered ones, each carrying its full prompt.
          omitSettledSubagents: true,
          // No command reads a settled task's node or its child's provider thread.
          omitSettledSubagentRecords: true,
          // Commands act on pending forks and merge-backs only; consumed ones stay unread.
          contextTransferStatuses: ["pending"],
          ...(recent === undefined ? {} : { recentCommandRuns: recent }),
        },
      )
      .pipe(
        Effect.flatMap((records) =>
          Effect.map(
            holdRunAwaitingCapture(records.runs),
            (runs): OrchestrationV2ThreadProjection => ({
              ...records,
              runs,
              checkpoints: [],
              plans: [],
              contextHandoffs: [],
              visibleTurnItems: [],
              updatedAt: records.thread.updatedAt,
            }),
          ),
        ),
        Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
      );
  // Command reads omit settled tasks, but a completion notice counts its whole cohort.
  const notificationTasks = (
    threadId: ThreadId,
    message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion">,
    loaded: ReadonlyArray<OrchestrationV2Subagent>,
  ) =>
    message.delegatedCompletion === undefined
      ? Effect.succeed(loaded)
      : projectionStore
          .getThreadRecords(threadId, ["subagents"], {
            subagentRunIds: [message.delegatedCompletion.parentRunId],
          })
          .pipe(
            Effect.map((records) => records.subagents),
            Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
          );

  const getProjectionWithPendingEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      threadId: ThreadId,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      recent?: ProjectionRecordFilter["recentCommandRuns"],
    ) {
      const pending = (yield* Ref.get(events)).filter((event) => event.threadId === threadId);
      const created = pending.find(
        (
          event,
        ): event is Extract<OrchestrationV2DomainEvent, { readonly type: "thread.created" }> =>
          event.type === "thread.created",
      );
      // A thread created here has no stored row: create and fork refuse used ids, delegation derives a fresh one.
      let projection: OrchestrationV2ThreadProjection;
      if (created === undefined) {
        projection = yield* readCommandProjection(threadId, recent);
      } else {
        projection = emptyProjection(created);
      }

      for (const event of pending) {
        if (event.type === "thread.created" && projection.thread.id === event.payload.id) {
          projection = { ...projection, thread: event.payload, updatedAt: event.occurredAt };
          continue;
        }
        projection = applyToProjection(projection, event);
      }
      return projection;
    });

  const isStaleQuestionWake = Effect.fn("Orchestrator.isStaleQuestionWake")(function* (
    projection: Pick<OrchestrationV2ThreadProjection, "thread" | "subagents">,
    messageId: MessageId,
    notification: OrchestrationV2ThreadProjection["messages"][number]["notification"],
  ) {
    if (notification?.source.kind !== "delegated_task" || notification.outcome !== "updated")
      return false;
    const source = notification.source;
    const threadId = projection.thread.id;
    const task =
      projection.subagents.find((candidate) => source.taskIds.includes(candidate.id)) ??
      // Command projections omit settled tasks whose result was already handed over.
      (yield* projectionStore
        .getThreadRecords(threadId, ["subagents"], { subagentIds: source.taskIds })
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))))
        .subagents[0];
    // An unknown task gives no evidence the question is obsolete.
    if (task === undefined) return false;
    const childThreadId = task.childThreadId;
    if (["completed", "failed", "cancelled", "interrupted"].includes(task.status)) return true;
    // The linked task's follower withdraws its wake when the request closes there.
    if (childThreadId === null) return task.remoteChild === undefined;
    const child = yield* projectionStore
      .getThreadRecords(childThreadId, ["runtimeRequests"], { runtimeRequestStatuses: ["pending"] })
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
        ),
      );
    return !child.runtimeRequests.some(
      (request) =>
        request.kind === "user_input" &&
        messageId === `message:delegated-task-question:${threadId}:${request.id}`,
    );
  });

  const readMessageProjection = Effect.fn("Orchestrator.readMessageProjection")(function* (
    command: MessageCommand,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const keepRunIds = [
      command.manualContinuationOfRunId,
      command.restartContinuationOfRunId,
      command.usageLimitContinuationOfRunId,
      command.steerFollowUpOfRunId,
      command.delegatedCompletion?.parentRunId,
      ...(command.dispatchMode.type === "steer_active" ||
      command.dispatchMode.type === "restart_active"
        ? [command.dispatchMode.targetRunId]
        : []),
    ].flatMap((runId) => (runId === undefined ? [] : [runId]));
    // Idle compaction's busy check looks for a delegated result's message under any old run.
    let projection = yield* getProjectionWithPendingEvents(
      command.threadId,
      events,
      command.idleCompaction === undefined
        ? {
            keepRunIds,
            keepMessageId: command.messageId,
            omitOlderCompletedRuns: "dispatch",
          }
        : undefined,
    );
    // Accept stale automatic deliveries without changing the current thread or retrying.
    const acknowledgeStaleDelivery = () =>
      DateTime.now.pipe(
        Effect.flatMap((occurredAt) =>
          emit(
            events,
            command,
          )({
            type: "thread.metadata-updated",
            threadId: command.threadId,
            occurredAt,
            payload: projection.thread,
          }),
        ),
        Effect.as(undefined),
      );
    if (command.steerFollowUpOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.steerFollowUpOfRunId);
      if (
        source === undefined ||
        command.dispatchMode.type !== "queue_after_active" ||
        !projection.messages.some(
          (message) => message.id === command.messageId && message.runId === source.id,
        ) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        (!isLaunchCompletion(command) &&
          (yield* stopReachedRun(command, command.threadId, source.id)))
      ) {
        return yield* acknowledgeStaleDelivery();
      }
    }
    if (yield* isStaleQuestionWake(projection, command.messageId, command.notification)) {
      return yield* acknowledgeStaleDelivery();
    }
    const activeProviderInstanceId = projection.providerThreads.find(
      (candidate) => candidate.id === projection.thread.activeProviderThreadId,
    )?.providerInstanceId;
    // Another provider is handed what ran since it last saw the thread, which can be older than
    // the recent runs, so a provider switch reads the whole history.
    if (
      activeProviderInstanceId !== undefined &&
      activeProviderInstanceId !==
        (command.modelSelection ?? projection.thread.modelSelection).instanceId
    ) {
      projection = yield* getProjectionWithPendingEvents(command.threadId, events);
    }
    if (command.manualContinuationOfRunId !== undefined) {
      const source = projection.runs.find((run) => run.id === command.manualContinuationOfRunId);
      const failure = latestRootProviderFailure(source ?? null, projection.turnItems);
      if (
        command.dispatchMode.type !== "start_immediately" ||
        source === undefined ||
        (source.status !== "interrupted" &&
          failure?.class !== "usage_limit" &&
          failure?.code !== WORKSPACE_MISSING_ERROR_CODE) ||
        latestExecutedRun(projection.runs)?.id !== source.id ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.runtimeRequests.some((request) => request.status === "pending")
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "This thread can no longer be resumed from that run.",
        });
      }
    }
    if (command.usageLimitContinuationOfRunId !== undefined) {
      const run = usageLimitBlockedRun(projection.runs, projection.turnItems, null);
      const recovery = projection.thread.limitRecovery;
      const now = yield* DateTime.now;
      if (
        run?.id !== command.usageLimitContinuationOfRunId ||
        threadShellFromProjection(projection).lastErrorClass !== "usage_limit" ||
        !recovery?.autoResume ||
        recovery.requestId !== command.usageLimitRecoveryRequestId ||
        recovery.runId !== run.id ||
        recovery.resetAt !==
          usageLimitRecoveryResetAt(run, projection.runs, projection.turnItems) ||
        Date.parse(recovery.resetAt) > DateTime.toEpochMillis(now) ||
        projection.thread.archivedAt !== null ||
        projection.thread.deletedAt !== null ||
        projection.thread.settledOverride === "settled" ||
        projection.thread.providerInstanceId !== run.providerInstanceId ||
        projection.runtimeRequests.some((request) => request.status === "pending") ||
        (projection.thread.snoozedUntil != null &&
          DateTime.toEpochMillis(projection.thread.snoozedUntil) > DateTime.toEpochMillis(now))
      ) {
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: {
            ...projection.thread,
            ...(recovery?.autoResume &&
            recovery.requestId === command.usageLimitRecoveryRequestId &&
            recovery.runId === command.usageLimitContinuationOfRunId &&
            (projection.thread.providerInstanceId !== run?.providerInstanceId ||
              projection.runtimeRequests.some((request) => request.status === "pending") ||
              (projection.thread.snoozedUntil != null &&
                DateTime.toEpochMillis(projection.thread.snoozedUntil) >
                  DateTime.toEpochMillis(now)))
              ? { limitRecovery: { ...recovery, requestId: command.commandId } }
              : {}),
          },
        });
        return;
      }
    }

    if (command.restartContinuationOfRunId !== undefined) {
      const { turnItems } = yield* projectionStore
        .getThreadRecords(command.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemRunId: command.restartContinuationOfRunId,
        })
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const source = restartContinuationSource(
        { ...projection, turnItems },
        command.restartContinuationOfRunId,
        yield* DateTime.now,
      );
      if (!source || (yield* stopReachedRun(command, command.threadId, source.id))) {
        return yield* acknowledgeStaleDelivery();
      }
      const owner = yield* lostWorkOwner(source, projection.providerTurns).pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
      if (owner.id !== source.id && (yield* stopReachedRun(command, command.threadId, owner.id))) {
        return yield* acknowledgeStaleDelivery();
      }
    }

    // The service checked eligibility on an earlier snapshot. Recheck it here so a Snooze, Settle,
    // selection change or cache expiry that committed since drops the /compact instead of being
    // undone; a run or a delegated result that landed since makes the thread busy.
    if (
      command.idleCompaction === "beforeCacheExpires" &&
      (idleCompactionWindow(projection, DateTime.toEpochMillis(yield* DateTime.now)) === null ||
        conversationProviderThread(projection)?.id !== projection.thread.activeProviderThreadId ||
        projection.runs.some(
          (run) =>
            run.status === "queued" ||
            isActiveRun(run) ||
            (run.delegatedCompletion?.disposition === "open" &&
              run.delegatedCompletion.delivery !== null &&
              !projection.messages.some(
                (message) => message.id === run.delegatedCompletion?.delivery?.messageId,
              )),
        ))
    ) {
      return yield* acknowledgeStaleDelivery();
    }
    return projection;
  });

  return {
    readCommandProjection,
    notificationTasks,
    getProjectionWithPendingEvents,
    isStaleQuestionWake,
    readMessageProjection,
  };
});

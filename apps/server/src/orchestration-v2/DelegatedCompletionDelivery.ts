import { delegatedDeliveryStartRetry } from "./RestartBackgroundNote.ts";
import {
  CommandId,
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import {
  delegatedTaskTerminalStatus,
  makeDelegatedCompletionPlanner,
} from "./delegatedCompletion.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { isUndeliveredMailboxSteer } from "./NotificationMailbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as ProviderContinuationRequests from "@liverary/provider-core/server/ProviderContinuationRequests";
import type { makeCommandRecords } from "./commandRecords.ts";
import { OrchestratorDispatchError, OrchestratorProjectionError } from "./OrchestratorErrors.ts";

export const makeDelegatedCompletionDelivery = Effect.fn(
  "Orchestrator.makeDelegatedCompletionDelivery",
)(function* ({
  emit,
  writeSystemEvents,
}: Pick<Effect.Success<typeof makeCommandRecords>, "emit" | "writeSystemEvents">) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStoreV2;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const { planDelegatedCompletionDelivery, settleDelegatedDelivery, settleTasks } =
    makeDelegatedCompletionPlanner((threadId) =>
      projectionStore.getMessageCount(threadId).pipe(
        Effect.flatMap((count) => idAllocator.allocate.message({ threadId, ordinal: count + 1 })),
        Effect.mapError(
          (cause) =>
            new OrchestratorDispatchError({
              commandId: CommandId.make("command:system:delegated-completion-delivery"),
              commandType: "delegated_task.completion-delivery",
              cause,
            }),
        ),
      ),
    );

  const offerDelegatedCompletionDelivery =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId, parentRunId: RunId, delayMs?: number) {
      const controls = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [parentRunId],
      });
      const parentRun = controls.runs[0];
      const cohort = parentRun?.delegatedCompletion;
      const delivery = cohort?.delivery;
      if (
        parentRun === undefined ||
        cohort?.disposition !== "open" ||
        delivery == null ||
        delivery.taskIds.length === 0 ||
        controls.thread.archivedAt !== null ||
        controls.thread.deletedAt !== null
      )
        return;
      const messages = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [delivery.messageId],
      });
      const message = messages.messages[0];
      if (message !== undefined) {
        if (message.delegatedCompletion === undefined || message.runId === null) return;
        const runs = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
          runIds: [message.runId],
        });
        const run = runs.runs[0];
        const turns = yield* projectionStore.getThreadRecords(threadId, ["providerTurns"], {
          providerTurnAttemptIds: run?.activeAttemptId == null ? [] : [run.activeAttemptId],
        });
        if (!isUndeliveredMailboxSteer({ ...messages, ...runs, ...turns }, delivery.messageId))
          return;
      }
      const projection = yield* projectionStore.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: parentRun.providerThreadId === null ? [] : [parentRun.providerThreadId],
      });
      const providerThread =
        parentRun.providerThreadId === null
          ? undefined
          : projection.providerThreads.find(
              (candidate) => candidate.id === parentRun.providerThreadId,
            );
      if (providerThread === undefined) {
        return;
      }
      yield* continuationRequests.offer({
        threadId,
        providerThreadId: providerThread.id,
        driver: providerThread.driver,
        detail: null,
        delivery: "message_text",
        ...(delayMs === undefined ? {} : { delayMs }),
        delegatedCompletion: {
          parentRunId,
          generation: delivery.generation,
          messageId: delivery.messageId,
        },
      });
    });

  const offerDelegatedCompletionDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (threadId: ThreadId) {
      const runIds = yield* projectionStore.listDelegatedDeliveryRunIds(threadId);
      for (const runId of runIds) {
        yield* offerDelegatedCompletionDelivery(threadId, runId);
      }
    });

  const offerChildTaskDeliveries =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (parentThreadId: ThreadId, childThreadId: ThreadId) {
      // A task's wake lives on the run that requested it; the parent's other wakes are not this child's.
      const { subagents } = yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
        subagentChildThreadIds: [childThreadId],
      });
      const parentRunIds = new Set(
        subagents.flatMap((task) =>
          task.childThreadId === childThreadId && task.runId !== null ? [task.runId] : [],
        ),
      );
      for (const parentRunId of parentRunIds) {
        yield* offerDelegatedCompletionDelivery(parentThreadId, parentRunId);
      }
    });

  /** Marks a wake the provider received delivered and reserves the next one for pending siblings. */
  const acceptDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.acceptDelegatedCompletionDelivery",
  )(function* (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly projection: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "runs" | "messages" | "subagents"
    >;
    readonly messageId: OrchestrationV2ConversationMessage["id"];
    readonly now: DateTime.Utc;
  }) {
    const plan = yield* settleDelegatedDelivery(input.projection, {
      type: "accepted",
      messageId: input.messageId,
      now: input.now,
    });
    if (!plan) return;
    const emitEvent = emit(input.events, input.command);
    for (const event of plan.events) yield* emitEvent(event);
    return plan.parentRunId;
  });

  const finalizeDelegatedCompletionDelivery = Effect.fn(
    "Orchestrator.finalizeDelegatedCompletionDelivery",
  )(function* (threadId: ThreadId, runId: RunId) {
    // Ordinary turns do not own a delegated delivery. Read just their input
    // before loading the cohort state needed to settle an actual delivery.
    const message = yield* projectionStore.getRunMessage(threadId, runId);
    if (message?.delegatedCompletion === undefined) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "subagents"],
      {
        runIds: [runId, message.delegatedCompletion.parentRunId],
        messageIds: [message.id],
        subagentRunIds: [message.delegatedCompletion.parentRunId],
      },
    );
    const deliveryRun = projection.runs.find((candidate) => candidate.id === runId);
    if (!deliveryRun) return;
    const parentRun = projection.runs.find(
      (run) => run.id === message.delegatedCompletion?.parentRunId,
    );
    const cohort = parentRun?.delegatedCompletion;
    const delivery = cohort?.delivery;
    if (
      !cohort ||
      !parentRun ||
      !delivery ||
      delivery.messageId !== message.id ||
      delivery.generation !== message.delegatedCompletion.generation
    )
      return;
    const retryPlan =
      (deliveryRun.status === "failed" || deliveryRun.status === "interrupted") &&
      cohort.disposition === "open" &&
      projection.thread.archivedAt === null &&
      projection.thread.deletedAt === null &&
      !(yield* projectionStore.hasRunInterruptRequest(threadId, runId))
        ? delegatedDeliveryStartRetry(
            deliveryRun,
            parentRun.id,
            delivery.taskIds,
            yield* projectionStore.getThreadRecords(
              threadId,
              ["runs", "messages", "providerTurns", "turnItems"],
              {
                messageRoles: ["user"],
                turnItemTypes: ["error"],
                turnItemRunIds: [runId],
              },
            ),
          )
        : undefined;
    const plan = yield* settleDelegatedDelivery(projection, {
      type: "ended",
      run: deliveryRun,
      retryPlan,
    });
    if (!plan) return;
    yield* writeSystemEvents(plan.events, [], { updateDelegatedCompletionOnly: true });
    if (plan.offer)
      yield* offerDelegatedCompletionDelivery(threadId, plan.parentRunId, plan.retryDelayMs);
  });

  /**
   * A provider can queue a steered wake and drop it unread after its tasks were accepted
   * (Claude when its process exits). Those tasks go back to pending so another wake delivers them.
   * Stop drops queued wakes on purpose and starts nothing new, as for unread user steers.
   */
  const reopenUnreadDelegatedSteers = Effect.fn("Orchestrator.reopenUnreadDelegatedSteers")(
    function* (threadId: ThreadId, runId: RunId) {
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageRunIds: [runId],
      });
      const delegated = messages.filter(
        (message) => message.delegatedCompletion !== undefined && message.role === "user",
      );
      if (delegated.length === 0) return;
      const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["notification"],
        turnItemStatuses: ["pending", "cancelled"],
        turnItemRunIds: [runId],
      });
      const unread = delegated.flatMap((message) => {
        const itemId = idAllocator.derive.userTurnItem({ messageId: message.id });
        const item = turnItems.find((candidate) => candidate.id === itemId);
        const ownership = message.delegatedCompletion;
        return item === undefined || ownership === undefined ? [] : [{ message, item, ownership }];
      });
      if (unread.length === 0 || (yield* projectionStore.hasRunInterruptRequest(threadId, runId)))
        return;
      for (const parentRunId of new Set(unread.map(({ ownership }) => ownership.parentRunId))) {
        const projection = yield* projectionStore.getThreadRecords(
          threadId,
          ["runs", "subagents"],
          { runIds: [parentRunId], subagentRunIds: [parentRunId] },
        );
        const parentRun = projection.runs.find((run) => run.id === parentRunId);
        const cohort = parentRun?.delegatedCompletion;
        if (parentRun === undefined || cohort === undefined || cohort.disposition !== "open") {
          continue;
        }
        const ofParent = unread.filter(({ ownership }) => ownership.parentRunId === parentRunId);
        // An unaccepted wake is still the cohort's delivery and is offered again as it is.
        if (ofParent.some(({ message }) => cohort.delivery?.messageId === message.id)) {
          yield* offerDelegatedCompletionDelivery(threadId, parentRunId);
        }
        const accepted = ofParent.filter(
          ({ message }) => cohort.delivery?.messageId !== message.id,
        );
        if (accepted.length === 0) continue;
        const taskIds = new Set(accepted.flatMap(({ ownership }) => ownership.taskIds));
        const now = yield* DateTime.now;
        // Interrupted marks a dropped wake as handed to a new one, so it is reopened only once.
        // It commits with the tasks' reset, so neither can land without the other.
        const markers = accepted.map(({ item }) => ({
          type: "turn-item.updated" as const,
          threadId,
          runId,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: parentRun.providerInstanceId,
          occurredAt: now,
          payload: { ...item, status: "interrupted" as const, completedAt: now, updatedAt: now },
        }));
        const plan = yield* settleTasks(projection, parentRun, cohort, taskIds, "reopened", now);
        yield* writeSystemEvents([...markers, ...(plan?.events ?? [])], [], {
          updateDelegatedCompletionOnly: true,
        });
        if (plan?.offer) yield* offerDelegatedCompletionDelivery(threadId, parentRun.id);
      }
    },
  );

  // The acceptance touches one wake, its parent run and that run's unsettled tasks; the
  // bulk of a long dispatcher thread stays unread. The reads are separate statements, not
  // one transaction: writers to the parent's runs and subagents hold the thread dispatch
  // or subagent-parent lock this command already runs under.
  const readNotificationAcceptance = Effect.fn("Orchestrator.readNotificationAcceptance")(
    function* (threadId: ThreadId, messageId: OrchestrationV2ConversationMessage["id"]) {
      const thread = yield* projectionStore.getThread(threadId);
      const { messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
        messageRoles: ["user"],
      });
      const message = messages.find((row) => row.id === messageId);
      if (message?.delegatedCompletion === undefined) {
        return { thread, runs: [], messages: [], subagents: [] };
      }
      const ownership = message.delegatedCompletion;
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
        runIds: [ownership.parentRunId],
      });
      const parentRun = runs.find((run) => run.id === ownership.parentRunId);
      if (parentRun === undefined) {
        return { thread, runs: [], messages: [message], subagents: [] };
      }
      // No capture hold: a held run reads `waiting`, which is no more live than `completed`,
      // and the sink keeps only delegatedCompletion from the acceptance's run update.
      const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
        subagentRunIds: [parentRun.id],
        omitSettledSubagents: true,
      });
      return { thread, runs: [parentRun], messages: [message], subagents };
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  const dispatchNotificationAccepted = Effect.fn("orchestrationV2.notificationAccepted")(function* (
    command: Extract<OrchestrationV2Command, { type: "notification.delivery.accept" }>,
    events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  ) {
    const projection = yield* readNotificationAcceptance(command.threadId, command.messageId);
    const now = yield* DateTime.now;
    // A wake whose run ended before this acceptance landed, still unread, stays undelivered
    // so it is offered again; that run's end already passed the reopen of accepted wakes.
    const hostRunId = projection.messages[0]?.runId ?? null;
    const readHost = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
        ),
      );
    const hostEnded =
      hostRunId !== null &&
      (yield* readHost(
        projectionStore.getThreadRecords(command.threadId, ["runs"], { runIds: [hostRunId] }),
      )).runs.some(
        (run) => run.id === hostRunId && delegatedTaskTerminalStatus(run.status) !== null,
      );
    const unreadAfterEnd =
      hostEnded &&
      (yield* readHost(
        projectionStore.getThreadRecords(command.threadId, ["turnItems"], {
          turnItemRunIds: [hostRunId],
          turnItemTypes: ["notification"],
          turnItemStatuses: ["pending", "cancelled"],
        }),
      )).turnItems.some(
        (item) => item.id === idAllocator.derive.userTurnItem({ messageId: command.messageId }),
      );
    const parentRunId = unreadAfterEnd
      ? undefined
      : yield* acceptDelegatedCompletionDelivery({
          command,
          events,
          projection,
          messageId: command.messageId,
          now,
        });
    if (parentRunId === undefined) {
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        occurredAt: now,
        payload: projection.thread,
      });
    }
    return parentRunId;
  });

  return {
    planDelegatedCompletionDelivery,
    offerDelegatedCompletionDelivery,
    offerDelegatedCompletionDeliveries,
    offerChildTaskDeliveries,
    acceptDelegatedCompletionDelivery,
    finalizeDelegatedCompletionDelivery,
    reopenUnreadDelegatedSteers,
    dispatchNotificationAccepted,
  };
});

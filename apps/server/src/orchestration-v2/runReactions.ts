import { isUnreadSteer, isLaunchCompletion } from "./NotificationMailbox.ts";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@liverary/shared/composerContextReferences";
import { voiceMessageDuration } from "@liverary/shared/speech";
import { pendingThreadTitleGenerationEffect } from "./messageThreadUpdates.ts";
import type { makeRunStopCommands } from "./runStopCommands.ts";
import type { makeDelegatedTaskLifecycle } from "./delegatedTaskLifecycle.ts";
import type { OrchestrationV2ProviderTurn } from "@liverary/contracts";

import {
  CommandId,
  isOrchestrationV2RunActive as isActiveRun,
  isOrchestrationV2RunTerminal,
  isOrchestrationV2WorkActive,
  type MessageId,
  type OrchestrationV2Run,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
  type RunId,
  type ThreadId,
} from "@liverary/contracts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import * as KeyedLock from "@liverary/shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@liverary/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { withoutParentSpan } from "../serverActivation.ts";
import type { OrchestratorV2Error } from "./OrchestratorErrors.ts";
import { EffectOutboxV2, type PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import { EventSinkV2, type EventSinkV2Error, type UnallocatedDomainEvent } from "./EventSink.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import { ThreadCommandExecutor } from "./ThreadCommandExecutor.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";

/**
 * Failed worktree setup keeps the queue held so queued messages cannot start in the project checkout.
 * A run that started had its worktree, so ending it later is not a failed setup.
 */
export function worktreeSetupPending(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
): boolean {
  return (
    projection.thread.worktreePath === null &&
    projection.runs.some(
      (run) =>
        (run.status === "failed" || run.status === "interrupted") &&
        run.startedAt === null &&
        run.workspacePreparation?.type === "worktree",
    )
  );
}

function latestStartedRun(runs: ReadonlyArray<OrchestrationV2Run>): OrchestrationV2Run | undefined {
  let latest: OrchestrationV2Run | undefined;
  for (const run of runs) {
    if (run.status === "queued" || cancelledBeforeStart(run)) continue;
    if (latest === undefined || run.ordinal > latest.ordinal) latest = run;
  }
  return latest;
}

function shouldReactToRun(stored: OrchestrationV2StoredEvent) {
  if (stored.event.type !== "run.updated") return false;
  const run = stored.event.payload;
  const delegated = run.delegatedTaskId !== undefined;
  const held = run.status === "queued" && run.queueHeld === true;
  if (String(stored.commandId).startsWith("command:runtime-reconcile:")) return held;
  return (
    held ||
    isOrchestrationV2RunTerminal(run.status) ||
    (delegated &&
      (run.status === "queued" || run.status === "starting" || run.status === "waiting"))
  );
}

export const makeRunCapture = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutboxV2;

  // A run completes before its turn-end checkpoint capture. Steers and queued turns advance when
  // the capture commits and repeats the update, after the deliveries ahead of it on the lane.
  const awaitsCheckpointCapture = (run: OrchestrationV2Run) =>
    run.status !== "completed" || run.checkpointId !== null
      ? Effect.succeed(false)
      : effectOutbox.get(`effect:checkpoint.capture:${run.id}`).pipe(
          Effect.map(
            Option.exists((effect) => effect.status === "pending" || effect.status === "running"),
          ),
          Effect.orElseSucceed(() => false),
        );

  // Commands decide as if the latest run were still `waiting` until its turn-end capture commits:
  // the capture keeps the thread's effect lane, and steers and queued turns must line up behind it.
  const holdRunAwaitingCapture = Effect.fn("Orchestrator.holdRunAwaitingCapture")(function* (
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    const latest = latestStartedRun(runs);
    if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return runs;
    return runs.map((run) =>
      run.id === latest.id ? { ...run, status: "waiting" as const, completedAt: null } : run,
    );
  });

  const awaitLatestRunCapture = Effect.fn("Orchestrator.awaitLatestRunCapture")(
    function* (threadId: ThreadId) {
      const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
      const latest = latestStartedRun(runs);
      if (latest === undefined || !(yield* awaitsCheckpointCapture(latest))) return;
      yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${latest.id}`);
    },
    (effect) => Effect.ignore(effect),
  );
  return { awaitsCheckpointCapture, holdRunAwaitingCapture, awaitLatestRunCapture };
});

export const makeRunReactions = Effect.fn("Orchestrator.makeRunReactions")(function* <
  QueueError,
  DeliveryError,
>({
  checkedSteers,
  readContinuationStartRetry,
  notifyDroppedSteerSenders,
  awaitsCheckpointCapture,
  dispatchWithReceiptEffect,
  writeSystemEvents,
  startNextQueuedRun,
  finalizeDelegatedCompletionDelivery,
  updateDelegatedParentTask,
}: {
  readonly checkedSteers: Map<ThreadId, NonNullable<OrchestrationV2ProviderTurn["runAttemptId"]>>;
  readonly readContinuationStartRetry: Effect.Success<
    ReturnType<typeof makeRunStopCommands>
  >["readContinuationStartRetry"];
  readonly notifyDroppedSteerSenders: Effect.Success<
    ReturnType<typeof makeDelegatedTaskLifecycle>
  >["notifyDroppedSteerSenders"];
  readonly awaitsCheckpointCapture: Effect.Success<
    typeof makeRunCapture
  >["awaitsCheckpointCapture"];
  readonly dispatchWithReceiptEffect: (
    command: Extract<
      OrchestrationV2ServerCommand,
      {
        readonly type: "queued-message.promote-to-steer" | "message.dispatch";
      }
    >,
  ) => Effect.Effect<unknown, OrchestratorV2Error>;
  readonly writeSystemEvents: (
    events: ReadonlyArray<UnallocatedDomainEvent>,
    effects?: ReadonlyArray<PendingOrchestrationEffectV2>,
  ) => Effect.Effect<void, EventSinkV2Error | IdAllocator.IdAllocatorV2Error>;
  readonly startNextQueuedRun: (
    threadId: ThreadId,
    options: { readonly endedRunId: RunId; readonly failedRunId?: RunId },
  ) => Effect.Effect<unknown, QueueError>;
  readonly finalizeDelegatedCompletionDelivery: (
    threadId: ThreadId,
    runId: RunId,
  ) => Effect.Effect<void, DeliveryError>;
  readonly updateDelegatedParentTask: (
    childThreadId: ThreadId,
    runId?: RunId,
  ) => Effect.Effect<unknown>;
}) {
  const eventSink = yield* EventSinkV2;
  const projectionStore = yield* ProjectionStoreV2;
  const effectOutbox = yield* EffectOutboxV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const threadDispatch = yield* ThreadCommandExecutor;
  const providerSessions = yield* ProviderSessionManagerV2;

  // The committed child state is the recovery record (recoverDelegatedTasks).
  // Waiting on a busy parent must not block the child's next reaction or steer.
  const parentUpdates = yield* KeyedLock.makeRunner<ThreadId>();
  // The title model cannot hear a voice message, so a thread opened by one is named from metadata
  // alone. Once the first reply shows what was asked, title the thread again from the conversation.
  const retitleVoiceThread = Effect.fn("Orchestrator.retitleVoiceThread")(function* (
    threadId: ThreadId,
    run: OrchestrationV2Run,
  ) {
    if (run.status !== "completed" || run.ordinal !== 1) return;
    const commandId = CommandId.make(`command:voice-thread-title:${run.id}`);
    const effect = pendingThreadTitleGenerationEffect(commandId, threadId, { type: "regenerate" });
    if (Option.isSome(yield* effectOutbox.get(effect.id))) return;
    const { thread, messages } = yield* projectionStore.getThreadRecords(threadId, ["messages"], {
      messageIds: [run.userMessageId],
    });
    const message = messages[0];
    if (
      message === undefined ||
      message.attachments.length === 0 ||
      !message.attachments.every((attachment) => voiceMessageDuration(attachment) !== null)
    )
      return;
    // The composer puts an inline chip for each recording in the text; only those count as empty.
    const voiceIds = new Set(message.attachments.map((attachment) => attachment.id));
    const voiceChips = new Set(
      (message.context?.records ?? []).flatMap((record) =>
        record.kind === "file" && "attachmentId" in record && voiceIds.has(record.attachmentId)
          ? [record.contextId]
          : [],
      ),
    );
    const prose = replaceComposerContextReferences(message.text, (reference) =>
      reference.kind === "file" && voiceChips.has(reference.contextId) ? "" : reference.source,
    ).trim();
    if (
      (prose.length > 0 && !isAttachmentOnlyBootstrapPrompt(prose)) ||
      // false: title generation settled the seed; a pending request: one is on its way.
      // Anything else was chosen by the user or a launch and stays.
      !(thread.titleRenamed === false || thread.titleRegeneration != null)
    )
      return;
    const now = yield* DateTime.now;
    yield* writeSystemEvents(
      [
        {
          type: "thread.metadata-updated",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...thread,
            titleRegeneration: { requestId: commandId, startedAt: now },
            updatedAt: now,
          },
        },
      ],
      [effect],
    );
  });

  // Under load a resumed provider can time out before taking the prompt; the restart still owes the turn.
  const retryContinuationStart = Effect.fn("Orchestrator.retryContinuationStart")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    if (yield* projectionStore.hasRunInterruptRequest(threadId, runId)) return false;
    const retry = yield* readContinuationStartRetry(threadId, runId);
    if (retry === undefined) return false;
    const { run, delayMs } = retry;
    const commandId = CommandId.make(`command:restart-continuation-retry:${run.id}`);
    // A start retry is not a crash: carry the crash budget forward unchanged.
    const previous =
      run.restartContinuationOfRunId === undefined
        ? undefined
        : Option.getOrUndefined(
            yield* effectOutbox.get(
              `effect:restart-continuation:${run.restartContinuationOfRunId}`,
            ),
          )?.request;
    const processLossCount =
      previous?.type === "provider-runtime.continue" ? previous.processLossCount : undefined;
    yield* writeSystemEvents(
      [],
      [
        {
          id: `effect:restart-continuation:${run.id}`,
          commandId,
          threadId,
          request: {
            type: "provider-runtime.continue",
            sourceRunId: run.id,
            ...(processLossCount === undefined ? {} : { processLossCount }),
          },
          availableAt: DateTime.add(yield* DateTime.now, { milliseconds: delayMs }),
        },
      ],
    );
    return true;
  });
  /**
   * A restart continuation loads its provider thread before its turn starts, and the provider
   * can keep work running for that turn. This stops that work once a Stop or a failure ended the
   * run with no retry to come. A server shutdown leaves the run active, and the next start
   * continues it.
   */
  const endRestartLoad = Effect.fn("Orchestrator.endRestartLoad")(
    function* (threadId: ThreadId, runId: RunId) {
      const run = yield* projectionStore.getRun(threadId, runId);
      if (
        run?.restartContinuationOfRunId === undefined ||
        (run.status !== "interrupted" && run.status !== "failed")
      )
        return;
      const { providerThreads } = yield* projectionStore.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === run.providerThreadId,
      );
      if (providerThread?.providerSessionId == null) return;
      const session = yield* providerSessions.get(providerThread.providerSessionId);
      if (Option.isNone(session) || session.value.endRestartLoad === undefined) return;
      // A retry that ended before its start left the load with the run it retries.
      yield* (
        session.value.retryRestartLoad?.({
          providerThread,
          runId: run.restartContinuationOfRunId,
          retryRunId: runId,
        }) ?? Effect.void
      );
      yield* session.value.endRestartLoad({ providerThread, runId });
    },
    Effect.catchCause((cause) => Effect.logWarning("Failed to end a restart load", { cause })),
  );

  // A hold waits for a person to review what they queued. Nobody reviews messages from agents,
  // the server or scheduled tasks, so a later completed run releases those unless it was stopped.
  const releaseUnattendedHolds = Effect.fn("Orchestrator.releaseUnattendedHolds")(function* (
    threadId: ThreadId,
    completedRunId: RunId,
  ) {
    const held = yield* projectionStore.getHeldQueuedRuns(threadId);
    if (held.length === 0) return;
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        messageIds: held.map((run) => run.userMessageId),
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [completedRunId],
      },
    );
    // Only the newest run completing shows the thread moved past the hold; a late or
    // bookkeeping update to an older run, overtaken by a failure or Stop, does not.
    if (
      latestExecutedRun(projection.runs)?.id !== completedRunId ||
      projection.turnItems.length > 0 ||
      worktreeSetupPending(projection)
    )
      return;
    const { messages } = projection;
    const unattended = new Set(
      messages
        .filter((message) => message.createdBy !== "user" || message.scheduledTaskId !== undefined)
        .map((message) => message.id),
    );
    const now = yield* DateTime.now;
    const released = held.filter((run) => unattended.has(run.userMessageId));
    if (released.length === 0) return;
    yield* writeSystemEvents(
      released.map((run) => ({
        type: "run.updated" as const,
        threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      })),
    );
  });

  const awaitActiveSteerDelivery = Effect.fn("Orchestrator.awaitActiveSteerDelivery")(
    function* (
      threadId: ThreadId,
      delivery?: { readonly messageId: MessageId; readonly runId: RunId },
    ) {
      const effectIds = yield* effectOutbox.listUnsettledSteerEffectIds(
        threadId,
        delivery?.messageId,
      );
      yield* Effect.forEach(effectIds, effectOutbox.awaitSettled, { discard: true });
      // requeueUnreadSteers cannot move an unread prompt until its host checkpoint settles.
      if (delivery !== undefined) {
        yield* effectOutbox.awaitSettled(`effect:checkpoint.capture:${delivery.runId}`);
      }
    },
    (effect) => Effect.ignore(effect),
  );

  // A steer still pending after its run ended was never read: the provider marks one it read
  // completed, and one Stop dropped cancelled. It runs next, in its place among waiting messages.

  const requeueUnreadSteers = Effect.fn("Orchestrator.requeueUnreadSteers")(function* (
    threadId: ThreadId,
    runIds?: ReadonlyArray<RunId>,
  ) {
    const { turnItems } = yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["user_message", "notification"],
      turnItemStatuses: ["pending"],
      ...(runIds === undefined ? {} : { turnItemRunIds: runIds }),
    });
    const unread = turnItems.filter(isUnreadSteer);
    if (unread.length === 0) return;
    // Notification items keep the message's derived item id but omit the message id.
    const projection = yield* projectionStore.getThreadRecords(
      threadId,
      ["runs", "messages"],
      unread.some((item) => item.type === "notification")
        ? { messageRunIds: unread.flatMap((item) => item.runId ?? []), messageRoles: ["user"] }
        : {
            messageIds: unread.flatMap((item) =>
              item.type === "user_message" ? [item.messageId] : [],
            ),
          },
    );
    const byItem = new Map(
      projection.messages.map((message) => [
        idAllocator.derive.userTurnItem({ messageId: message.id }),
        message,
      ]),
    );
    const { runs } = projection;
    const messageIds = new Set(unread.flatMap((item) => byItem.get(item.id)?.id ?? []));
    const firstSteers = yield* effectOutbox.firstSteers(threadId, [...messageIds]);
    const ownerIds = new Set(unread.map((item) => item.runId));
    const owners = new Map<RunId, OrchestrationV2Run>();
    const firstOrdinal = new Map<MessageId, number>();
    let highestOrdinal = 0;
    for (const run of runs) {
      highestOrdinal = Math.max(highestOrdinal, run.ordinal);
      if (ownerIds.has(run.id)) owners.set(run.id, run);
      if (messageIds.has(run.userMessageId)) {
        firstOrdinal.set(
          run.userMessageId,
          Math.min(firstOrdinal.get(run.userMessageId) ?? run.ordinal, run.ordinal),
        );
      }
    }
    const placed = [];
    for (const item of unread) {
      if (item.runId === null) continue;
      const run = owners.get(item.runId);
      const message = byItem.get(item.id);
      if (
        run === undefined ||
        message === undefined ||
        message.runId !== item.runId ||
        isActiveRun(run) ||
        (yield* awaitsCheckpointCapture(run))
      ) {
        continue;
      }
      // Stop drops a steer it reached; say so, as the adapter does for steers it still held.
      if (
        item.type === "user_message" &&
        (yield* projectionStore.hasRunInterruptRequest(threadId, run.id))
      ) {
        const now = yield* DateTime.now;
        yield* writeSystemEvents([
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...item, status: "cancelled" as const, completedAt: now, updatedAt: now },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: idAllocator.derive.runSignalTurnItem({
                runId: run.id,
                signal: `unread-steer:${message.id}`,
              }),
              threadId,
              runId: run.id,
              nodeId: item.nodeId,
              providerThreadId: item.providerThreadId ?? null,
              providerTurnId: item.providerTurnId ?? null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: item.ordinal,
              type: "system_notice" as const,
              status: "completed" as const,
              title: "Steer delivery not confirmed",
              message: `The agent did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${message.text}"`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ]);
        continue;
      }
      // The message's first steer effect recorded which runs were queued before it was sent; a
      // queued message that was promoted also stays behind only the runs queued before its own.
      const firstSteer = firstSteers.get(message.id)?.request;
      const steer = firstSteer?.type === "provider-turn.steer" ? firstSteer : undefined;
      const afterRunOrdinal = Math.max(
        0,
        Math.min(
          steer?.steerFollowUpAfterRunOrdinal ?? highestOrdinal,
          (firstOrdinal.get(message.id) ?? Infinity) - 1,
        ),
      );
      placed.push({ item, run, message, steer, afterRunOrdinal });
    }
    // Each requeue starts the queue once it commits, so earlier places go first.
    placed.sort(
      (left, right) =>
        left.afterRunOrdinal - right.afterRunOrdinal || left.item.ordinal - right.item.ordinal,
    );
    for (const { run, message, steer, afterRunOrdinal } of placed) {
      const followUp = {
        type: "message.dispatch",
        commandId: CommandId.make(`command:unread-steer:${run.id}:${message.id}`),
        threadId,
        messageId: message.id,
        steerFollowUpOfRunId: run.id,
        steerFollowUpAfterRunOrdinal: afterRunOrdinal,
        ...(message.followsThreadSelection === true || isLaunchCompletion(message)
          ? {}
          : { modelSelection: steer?.modelSelection ?? run.modelSelection }),
        text: message.text,
        ...(message.context ? { context: message.context } : {}),
        attachments: message.attachments,
        ...(message.delegatedCompletion === undefined
          ? {}
          : { delegatedCompletion: message.delegatedCompletion }),
        ...(message.notification === undefined ? {} : { notification: message.notification }),
        dispatchMode: { type: "queue_after_active" },
        createdBy: message.createdBy,
        creationSource: message.creationSource,
        ...(message.scheduledTaskId === undefined
          ? {}
          : { scheduledTaskId: message.scheduledTaskId }),
        ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
        ...(message.linkedSender === undefined ? {} : { linkedSender: message.linkedSender }),
      } as const;
      yield* dispatchWithReceiptEffect(followUp).pipe(
        // Older servers recorded planning failures permanently. Only a confirmed
        // rejection may switch IDs, and recovery must reuse the same retry ID.
        Effect.catchTags({
          OrchestratorCommandPreviouslyRejectedError: () =>
            dispatchWithReceiptEffect({
              ...followUp,
              commandId: CommandId.make(`command:unread-steer-retry:${run.id}:${message.id}`),
            }),
        }),
        Effect.retry({ times: 1, while: (cause) => cause._tag === "OrchestratorProjectionError" }),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to requeue an unread steer", {
            threadId,
            messageId: message.id,
            cause,
          }),
        ),
      );
    }
  });

  const handleRunUpdate = Effect.fn("Orchestrator.handleRunUpdate")(
    function* (stored: OrchestrationV2StoredEvent, afterCaptureFailure = false) {
      if (stored.event.type !== "run.updated") return;
      const threadId = stored.event.threadId;
      const run = stored.event.payload;
      // Take parent and child locks sequentially, never nested: delegation holds the parent
      // while writing child events, so nesting parent inside child would invert the order.
      // The keyed semaphores are neither reentrant nor deadlock-aware.
      const terminal = isOrchestrationV2RunTerminal(run.status);
      if (terminal) checkedSteers.delete(threadId);
      const awaitingCapture = terminal && (yield* awaitsCheckpointCapture(run));
      if (awaitingCapture) yield* reactAfterFailedCapture(stored);
      if (terminal && !awaitingCapture) {
        if (run.restartContinuationOfRunId !== undefined) {
          // Before the parent hears of the failure: a pending continuation keeps the task open.
          const retries =
            run.status === "failed" &&
            (yield* threadDispatch
              .withLock(threadId, retryContinuationStart(threadId, run.id))
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to schedule a restart continuation retry", {
                    threadId,
                    runId: run.id,
                    cause,
                  }).pipe(Effect.as(false)),
                ),
              ));
          // The retry takes over what the run's load kept running.
          if (!retries) yield* endRestartLoad(threadId, run.id);
        }
        yield* threadDispatch
          .withLock(threadId, finalizeDelegatedCompletionDelivery(threadId, run.id))
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to settle a delegated completion delivery", {
                threadId,
                runId: run.id,
                cause,
              }),
            ),
          );
        yield* threadDispatch.withLock(threadId, retitleVoiceThread(threadId, run)).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to retitle a voice thread", {
              threadId,
              runId: run.id,
              cause,
            }),
          ),
        );
        yield* threadDispatch
          .withLock(
            threadId,
            (run.status === "completed"
              ? releaseUnattendedHolds(threadId, run.id)
              : Effect.void
            ).pipe(
              Effect.andThen(
                requeueUnreadSteers(threadId, [run.id]).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to read unread steers", { threadId, cause }),
                  ),
                ),
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  // A newer run that ended since has its own reaction decide on the queue.
                  if (afterCaptureFailure) {
                    const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                    if (latestStartedRun(runs)?.id !== run.id) return;
                  }
                  yield* startNextQueuedRun(threadId, {
                    endedRunId: run.id,
                    ...(run.status === "failed" ? { failedRunId: run.id } : {}),
                  });
                }),
              ),
            ),
          )
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to start the next queued V2 run", { threadId, cause }),
            ),
          );
        // Outside this thread's lock: the notice takes the sender's.
        yield* notifyDroppedSteerSenders(threadId, run.id).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Failed to tell a sender its steer was dropped", { threadId, cause }),
          ),
        );
      }
      yield* parentUpdates.run(threadId, updateDelegatedParentTask(threadId, run.id));
    },
    (effect, stored, _afterCaptureFailure?: boolean) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to react to V2 run update", {
            threadId: stored.event.threadId,
            sequence: stored.sequence,
            cause,
          }),
        ),
      ),
  );

  // One thread's reactions run in event order; a reaction waiting on one thread's lock must
  // not hold up another thread's.
  const threadReactions = yield* KeyedLock.makeRunner<ThreadId>();

  // A failed capture writes no run update, so react again once it gives up; a successful one
  // repeats the update itself.
  const failedCaptureWaits = yield* FiberMap.make<RunId>();
  const reactAfterFailedCapture = (stored: OrchestrationV2StoredEvent): Effect.Effect<void> => {
    if (stored.event.type !== "run.updated") return Effect.void;
    const { threadId, payload: run } = stored.event;
    const captureId = `effect:checkpoint.capture:${run.id}`;
    return effectOutbox.awaitSettled(captureId).pipe(
      Effect.andThen(effectOutbox.get(captureId)),
      Effect.flatMap((capture) =>
        Option.exists(capture, (effect) => effect.status === "failed")
          ? threadReactions.run(threadId, handleRunUpdate(stored, true))
          : Effect.void,
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to react to a failed checkpoint capture", {
          threadId,
          runId: run.id,
          cause,
        }),
      ),
      FiberMap.run(failedCaptureWaits, run.id, { onlyIfMissing: true }),
      Effect.asVoid,
    );
  };

  const listen = Effect.gen(function* () {
    // Projections already contain historical terminals; replaying them delays startup queue promotion with database size.
    const terminalEventsAfterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    // Filter run updates before buffering so blocked queue promotion does not retain unrelated tool bodies.
    yield* eventSink
      .stream({ afterSequence: terminalEventsAfterSequence, eventType: "run.updated" })
      .pipe(
        Stream.filter(shouldReactToRun),
        Stream.runForEach((stored) =>
          threadReactions.run(stored.event.threadId, handleRunUpdate(stored)),
        ),
        withoutParentSpan,
        Effect.forkScoped,
      );

    yield* eventSink
      .stream({ afterSequence: terminalEventsAfterSequence, eventType: "provider-turn.updated" })
      .pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "provider-turn.updated" &&
            stored.event.payload.status === "running" &&
            checkedSteers.get(stored.event.threadId) !== stored.event.payload.runAttemptId,
        ),
        Stream.runForEach(
          Effect.fn("Orchestrator.deliverDeferredSteers")(
            function* (stored) {
              if (stored.event.type !== "provider-turn.updated") return;
              const threadId = stored.event.threadId;
              const turn = stored.event.payload;
              // An earlier check may have finished while this update waited for the lock.
              if (checkedSteers.get(threadId) === turn.runAttemptId) return;
              // A thread with no projection, like a nested subagent's, has no queued messages.
              const projection = yield* projectionStore
                .getThreadRecords(threadId, ["runs"], { runStatuses: ["queued", "running"] })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [] }),
                  }),
                );
              const run = projection.runs.find(
                (candidate) =>
                  candidate.activeAttemptId === turn.runAttemptId && candidate.status === "running",
              );
              if (run === undefined) return;
              const pending = projection.runs
                .filter(
                  (queued) => queued.status === "queued" && queued.steerWhenReadyRunId === run.id,
                )
                .toSorted(
                  (left, right) =>
                    (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal),
                );
              if (pending.length === 0 && turn.runAttemptId !== null)
                checkedSteers.set(threadId, turn.runAttemptId);
              for (const queued of pending) {
                yield* dispatchWithReceiptEffect({
                  type: "queued-message.promote-to-steer",
                  commandId: CommandId.make(
                    `command:deferred-steer:${queued.id}:${run.id}:${turn.runAttemptId}`,
                  ),
                  threadId,
                  queuedRunId: queued.id,
                  targetRunId: run.id,
                }).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to deliver a deferred steer", {
                      threadId,
                      runId: queued.id,
                      cause,
                    }),
                  ),
                );
              }
            },
            (effect, stored) => threadDispatch.withLock(stored.event.threadId, effect),
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to deliver deferred steering", { cause }),
            ),
            (effect, stored) => threadReactions.run(stored.event.threadId, effect),
          ),
        ),
        withoutParentSpan,
        Effect.forkScoped,
      );

    // A child whose run ends while its background tasks or its own subagents still run has no
    // result yet. When that work settles there is no run update to finalize it, so these events
    // do it. A roster counts when a task seen holding leaves it, since that may be one follow-up's.
    const holdingTaskIdsByProviderThread = new Map<string, ReadonlySet<string>>();
    const settlesChildWork = (stored: OrchestrationV2StoredEvent) => {
      const { event } = stored;
      if (event.type === "subagent.updated")
        return !isOrchestrationV2WorkActive(event.payload.status);
      if (event.type !== "provider-thread.updated") return false;
      const holding = new Set(
        (event.payload.pendingBackgroundTasks ?? [])
          .filter((task) => backgroundWorkHoldsCompletion([task]))
          .map((task) => task.taskId),
      );
      const previous = holdingTaskIdsByProviderThread.get(event.payload.id);
      if (holding.size > 0) holdingTaskIdsByProviderThread.set(event.payload.id, holding);
      else holdingTaskIdsByProviderThread.delete(event.payload.id);
      return previous !== undefined && [...previous].some((taskId) => !holding.has(taskId));
    };
    yield* Stream.merge(
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "provider-thread.updated",
      }),
      eventSink.stream({
        afterSequence: terminalEventsAfterSequence,
        eventType: "subagent.updated",
      }),
    ).pipe(
      Stream.filter(settlesChildWork),
      Stream.runForEach((stored) =>
        threadReactions.run(
          stored.event.threadId,
          updateDelegatedParentTask(stored.event.threadId),
        ),
      ),
      withoutParentSpan,
      Effect.forkScoped,
    );
  });

  return {
    listen,
    awaitActiveSteerDelivery,
    endRestartLoad,
    requeueUnreadSteers,
  };
});

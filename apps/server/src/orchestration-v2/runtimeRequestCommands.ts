import { type ModelSelection } from "@liverary/contracts";
import {
  MessageId,
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  resolveProjectProviderInstanceEnabled,
  ThreadId,
  TurnItemId,
} from "@liverary/contracts";
import { type DispatchMessage } from "./messageDispatchRecords.ts";
import { refuseMovedThread } from "./threadMutationGuards.ts";
import { cancelPendingLinks } from "./requestCards.ts";
import {
  loadResponseContext,
  prepareRuntimeResponse,
  normalizeRuntimeAnswers,
  questionReplyText,
  runtimeResponseEvents,
} from "./runtimeRequestResponses.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import { ProjectionStoreV2, type ProjectionRuntimeResponseContext } from "./ProjectionStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import type { makeDispatchModeGuards } from "./dispatchModeGuards.ts";
import { type makeSubagentFollowupRecorder } from "./subagentFollowup.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./OrchestratorErrors.ts";

const RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE =
  "Liverary could not confirm that your answer reached the agent. If the run stays stuck, stop it and try again.";

// A turn keeps the modes it started with, so a thread lowered since can hold a broader one.
// A turn that recorded none is taken as unrestricted.
export const turnStartedModes = (
  attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
  run: OrchestrationV2Run | undefined,
) =>
  attempts.find((attempt) => attempt.id === run?.activeAttemptId)?.startedModes ?? {
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
  };

export const makeRequestCleanup = Effect.fn("Orchestrator.makeRequestCleanup")(function* ({
  emit,
}: Pick<Effect.Success<typeof makeCommandRecords>, "emit">) {
  const projectionStore = yield* ProjectionStoreV2;
  const dismissPendingSecretRequests = Effect.fn("Orchestrator.dismissPendingSecretRequests")(
    function* (input: {
      readonly command: Extract<
        OrchestrationV2Command,
        {
          readonly type: "message.dispatch" | "queued-message.promote-to-steer" | "run.interrupt";
        }
      >;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const pending = yield* projectionStore
        .getThreadRecords(input.command.threadId, ["turnItems"], {
          turnItemTypes: ["secret_request"],
          turnItemRunId: input.run.id,
          turnItemStatuses: ["waiting"],
        })
        .pipe(mapDispatchError(input.command));
      const emitEvent = emit(input.events, input.command);
      for (const item of pending.turnItems) {
        if (item.type !== "secret_request" || item.secretStatus !== "pending") continue;
        yield* emitEvent({
          type: "turn-item.updated",
          threadId: input.command.threadId,
          runId: input.run.id,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.now,
          payload: {
            ...item,
            status: "cancelled",
            secretStatus: "cancelled",
            completedAt: input.now,
            updatedAt: input.now,
          },
        });
      }
    },
  );

  const closePendingLinkRequests = (input: {
    readonly command: OrchestrationV2ServerCommand;
    readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
    readonly threadId: ThreadId;
    readonly now: DateTime.Utc;
  }) =>
    cancelPendingLinks(projectionStore, input.command, input.threadId, input.now).pipe(
      Effect.flatMap((changes) =>
        Effect.forEach(changes, emit(input.events, input.command), { discard: true }),
      ),
    );
  return { closePendingLinkRequests, dismissPendingSecretRequests };
});

export const makeRuntimeRequestCommands = Effect.fn("Orchestrator.makeRuntimeRequestCommands")(
  function* (
    {
      emit,
      nextTurnItemOrdinal,
    }: Pick<Effect.Success<typeof makeCommandRecords>, "emit" | "nextTurnItemOrdinal">,
    {
      refuseAboveDispatchModeLimit,
      recordSubagentFollowup,
      dispatchMessage,
    }: {
      readonly refuseAboveDispatchModeLimit: ReturnType<
        typeof makeDispatchModeGuards
      >["refuseAboveDispatchModeLimit"];
      readonly recordSubagentFollowup: Effect.Success<
        ReturnType<typeof makeSubagentFollowupRecorder>
      >;
      readonly dispatchMessage: DispatchMessage;
    },
  ) {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projectionStore = yield* ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManagerV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    const dispatchRuntimeRequestRespond = Effect.fn("Orchestrator.dispatchRuntimeRequestRespond")(
      function* (
        command: Extract<OrchestrationV2Command, { readonly type: "runtime-request.respond" }>,
        events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
        effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
        loadedContext?: ProjectionRuntimeResponseContext,
      ) {
        const context = loadedContext ?? (yield* loadResponseContext(projectionStore, command));
        const { runtimeRequest, providerSessionId } = yield* prepareRuntimeResponse(
          command,
          context,
        );
        if (providerSessionId !== null && (yield* DispatchModeLimit) !== undefined) {
          // The answer uses the modes of the turn that asked, even if the thread changed since.
          const runId = context.node?.runId;
          const onReadError = (cause: unknown) =>
            new OrchestratorProjectionError({ threadId: command.threadId, cause });
          const run =
            runId == null
              ? undefined
              : yield* projectionStore
                  .getRun(command.threadId, runId)
                  .pipe(Effect.mapError(onReadError));
          const attempts =
            run?.activeAttemptId == null
              ? []
              : (yield* projectionStore
                  .getThreadRecords(command.threadId, ["attempts"], {
                    attemptIds: [run.activeAttemptId],
                  })
                  .pipe(Effect.mapError(onReadError))).attempts;
          yield* refuseAboveDispatchModeLimit(
            command,
            command.threadId,
            turnStartedModes(attempts, run),
          );
        }
        const providerSession = context.session;
        if (providerSessionId !== null && providerSession === undefined) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Provider session ${providerSessionId} was not found.`,
          });
        }
        const { answers, resolvedNodeStatus, messageCard } = yield* normalizeRuntimeAnswers(
          command,
          runtimeRequest,
          context.item,
        );
        let answerModel: ModelSelection | undefined;
        let replyText: string | undefined;
        if (messageCard !== null) {
          const { thread, runs } = yield* projectionStore
            .getThreadRecords(command.threadId, ["runs"], {
              runStatuses: command.modelSelection
                ? ["preparing", "starting", "running", "waiting", "queued"]
                : [],
            })
            .pipe(mapDispatchError(command));
          yield* refuseMovedThread(command, thread.handoff);
          if (runs.length === 0) answerModel = command.modelSelection;
          const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
          if (
            !resolveProjectProviderInstanceEnabled(
              settings,
              thread.projectId,
              answerModel?.instanceId ?? thread.providerInstanceId,
            )
          ) {
            return yield* new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "The provider for this project is disabled.",
            });
          }
          replyText = yield* questionReplyText(command, messageCard, answers);
        }

        const now = yield* DateTime.now;
        const updates = yield* runtimeResponseEvents(projectionStore, idAllocator, {
          command,
          context,
          runtimeRequest,
          answers,
          resolvedNodeStatus,
          now,
        });
        const emitEvent = emit(events, command);
        for (const update of updates) yield* emitEvent(update);
        if (replyText !== undefined) {
          let dispatchMode: Extract<
            OrchestrationV2Command,
            { type: "message.dispatch" }
          >["dispatchMode"] = {
            type: "queue_after_active",
          };
          const {
            run: activeRun,
            providerThread: activeProviderThread,
            providerTurn: activeProviderTurn,
          } = yield* projectionStore
            .getRunningTurnContext(command.threadId)
            .pipe(mapDispatchError(command));
          if (activeRun && activeProviderTurn && activeProviderThread?.providerSessionId) {
            const activeSession = yield* providerSessions
              .get(activeProviderThread.providerSessionId)
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new OrchestratorDispatchError({
                      commandId: command.commandId,
                      commandType: command.type,
                      cause,
                    }),
                ),
              );
            if (
              Option.isSome(activeSession) &&
              activeSession.value.providerSession.capabilities.turns.supportsActiveSteering
            ) {
              dispatchMode = { type: "steer_active", targetRunId: activeRun.id };
            }
          }
          const answer = {
            type: "message.dispatch" as const,
            commandId: command.commandId,
            threadId: command.threadId,
            messageId: MessageId.make(`async-answer:${command.requestId}`),
            text: replyText,
            attachments: Object.values(command.attachmentsByQuestionId ?? {}).flat(),
            createdBy: "user" as const,
            creationSource:
              command.createdBy === "user" ? (command.creationSource ?? "server") : "server",
            ...(answerModel === undefined ? {} : { modelSelection: answerModel }),
            dispatchMode,
          };
          yield* dispatchMessage(answer, events, effects, {
            preserveQueueHold: true,
            askingProviderThreadId: context.item?.providerThreadId ?? undefined,
          });
          return yield* recordSubagentFollowup(
            answer,
            events,
            context.node?.runId ?? undefined,
          ).pipe(mapDispatchError(answer));
        }
        if (providerSessionId === null) return;
        if (runtimeRequest.kind === "user_input" && resolvedNodeStatus === "completed") {
          const thread = yield* projectionStore
            .getThread(command.threadId)
            .pipe(mapDispatchError(command));
          if (thread.snoozedUntil != null) {
            yield* emitEvent({
              type: "thread.unsnoozed",
              threadId: command.threadId,
              providerInstanceId: thread.providerInstanceId,
              occurredAt: now,
              payload: { ...thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
            });
          }
        }
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:runtime-request.respond:${command.requestId}`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "runtime-request.respond",
              providerSessionId,
              requestId: command.requestId,
              ...(command.decision === undefined ? {} : { decision: command.decision }),
              ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
              ...(answers === undefined ? {} : { answers }),
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      },
    );

    /**
     * Respond resolves the request before delivery, and a failed delivery cannot
     * tell whether the provider is still waiting, so the answer stays recorded and
     * the timeline shows the failure instead of a run spinning with no question.
     */
    const dispatchRuntimeRequestDeliveryFail = Effect.fn(
      "Orchestrator.dispatchRuntimeRequestDeliveryFail",
    )(function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "runtime-request.delivery.fail" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return;
      const node = (yield* projectionStore
        .getRuntimeResponseContext(command.threadId, command.requestId)
        .pipe(mapDispatchError(command))).node;
      if (node === undefined) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "turn-item.updated",
        threadId: command.threadId,
        ...(node.runId === null ? {} : { runId: node.runId }),
        nodeId: node.id,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`turn-item:runtime-request-delivery-failure:${command.requestId}`),
          threadId: command.threadId,
          runId: node.runId,
          nodeId: node.id,
          providerThreadId: node.providerThreadId,
          providerTurnId: node.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: yield* nextTurnItemOrdinal({ thread }),
          status: "failed",
          title: "Answer delivery not confirmed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure: {
            class: "transport_error",
            message: RUNTIME_REQUEST_DELIVERY_FAILED_MESSAGE,
            code: null,
            retryable: null,
          },
        },
      });
    });

    const dispatchThreadUserInputDismiss = Effect.fn("Orchestrator.dispatchThreadUserInputDismiss")(
      function* (
        command: Extract<OrchestrationV2Command, { readonly type: "thread.user-input.dismiss" }>,
        events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
        effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      ) {
        const context = yield* loadResponseContext(projectionStore, command);
        const request = context.request;
        if (request === undefined || request.status !== "pending") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "This question has already been answered.",
          });
        }
        if (request.kind !== "user_input" || request.responseCapability.type !== "message") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "This question needs an answer. Answer it or stop the turn.",
          });
        }
        yield* dispatchRuntimeRequestRespond(
          {
            type: "runtime-request.respond",
            commandId: command.commandId,
            threadId: command.threadId,
            requestId: command.requestId,
            decision: "cancel",
          },
          events,
          effects,
          context,
        );
      },
    );

    return {
      dispatchRuntimeRequestRespond,
      dispatchRuntimeRequestDeliveryFail,
      dispatchThreadUserInputDismiss,
    };
  },
);

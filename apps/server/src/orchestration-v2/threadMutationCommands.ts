import * as DateTime from "effect/DateTime";
import { BackgroundCompactions } from "./BackgroundCompactionService.ts";
import { isDelegatedAppThread, isProviderNativeSubagentThread } from "@liverary/contracts";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2AppThread,
} from "@liverary/contracts";
import { type DispatchMessage } from "./messageDispatchRecords.ts";
import { pendingThreadTitleGenerationEffect } from "./messageThreadUpdates.ts";
import { planPullRequestWatchSync } from "./pullRequestWatchDelivery.ts";
import { type makeThreadMutationPlanner } from "./threadMutationPlan.ts";
import type { ThreadMutationCommand } from "./threadMutation.ts";
import { planSessionDetach } from "./providerSessionDetach.ts";
import * as PreparedRun from "./preparedRun.ts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { pendingGuestAttachmentIds } from "./guestMessages.ts";
import { type makeCommandRecords } from "./commandRecords.ts";
import { type makeQueuedRunCommands } from "./queuedRunCommands.ts";
import {
  type makeRuntimeRequestCommands,
  type makeRequestCleanup,
} from "./runtimeRequestCommands.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { planThreadWorkCancellation } from "./threadWorkCancellation.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./OrchestratorErrors.ts";

export const makeThreadMutationCommands = Effect.fn("Orchestrator.makeThreadMutationCommands")(
  function* (
    { emit }: Pick<Effect.Success<typeof makeCommandRecords>, "emit">,
    {
      prepareThreadMutation,
      dispatchMessage,
      dispatchRuntimeRequestRespond,
      dispatchQueuedRunCancel,
      closePendingLinkRequests,
    }: {
      readonly prepareThreadMutation: Effect.Success<
        ReturnType<typeof makeThreadMutationPlanner>
      >["prepareThreadMutation"];
      readonly dispatchMessage: DispatchMessage;
      readonly dispatchRuntimeRequestRespond: Effect.Success<
        ReturnType<typeof makeRuntimeRequestCommands>
      >["dispatchRuntimeRequestRespond"];
      readonly dispatchQueuedRunCancel: Effect.Success<
        ReturnType<typeof makeQueuedRunCommands>
      >["dispatchQueuedRunCancel"];
      readonly closePendingLinkRequests: Effect.Success<
        ReturnType<typeof makeRequestCleanup>
      >["closePendingLinkRequests"];
    },
  ) {
    const projectionStore = yield* ProjectionStoreV2;
    const providerSessions = yield* ProviderSessionManagerV2;
    const backgroundCompactions = yield* BackgroundCompactions;
    // A delegate can deliver its result while a silent command still runs in the provider.
    // Allow one idle interval after the provider drops the wait. A command blocked on
    // stdin may never exit, so settlement sweeps must not renew the deadline.
    const delegateCommandHoldsSettlement = Effect.fnUntraced(function* (
      thread: OrchestrationV2AppThread,
      projection: Pick<OrchestrationV2ThreadProjection, "providerThreads" | "turnItems">,
    ) {
      if (!isDelegatedAppThread(thread) || isProviderNativeSubagentThread(thread)) return false;
      const owner = projection.providerThreads.find((t) => t.id === thread.activeProviderThreadId);
      if (owner?.providerSessionId == null) return false;
      const running = projection.turnItems.some(
        (item) =>
          item.type === "command_execution" &&
          item.status === "running" &&
          item.providerThreadId === owner.id,
      );
      if (!running) return false;
      const runtime = Option.getOrUndefined(
        yield* providerSessions.get(owner.providerSessionId, { touchActivity: false }),
      );
      if (
        runtime?.backgroundTasksEndWithProcess !== true ||
        runtime.providerSession.capabilities.sessions.supportsMultipleProviderThreadsPerSession ||
        runtime.idleTimeoutMs === undefined ||
        runtime.hasRunningDetachedCommand === undefined
      )
        return false;
      const deadline = DateTime.toEpochMillis(owner.updatedAt) + runtime.idleTimeoutMs;
      if (DateTime.toEpochMillis(yield* DateTime.now) >= deadline) return false;
      return yield* runtime.hasRunningDetachedCommand.pipe(
        Effect.catchCause(() => Effect.succeed(true)),
      );
    });

    // Recheck under the lock after reading the host. Record the watch first so wake events carry it.
    const dispatchPullRequestWatchSync = Effect.fn("orchestrationV2.dispatch.pullRequestWatchSync")(
      function* (
        command: Extract<
          OrchestrationV2ServerCommand,
          { readonly type: "thread.pull-request-watch.sync" }
        >,
        events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
        effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      ) {
        const thread = yield* projectionStore
          .getThread(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        const plan = planPullRequestWatchSync(thread, command);
        if (!plan) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The pull request watch ended, its thread settled or a push replaced its head while it was read.",
          });
        }
        for (const mutation of plan.mutations) {
          yield* dispatchThreadMutation(mutation, events, effects);
        }
        if (plan.message) yield* dispatchMessage(plan.message, events, effects);
      },
    );

    const dispatchThreadMutation = Effect.fn("orchestrationV2.dispatch.threadMutation")(function* (
      command: ThreadMutationCommand,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
      origin: "direct" | "side-chat" | "auto-settle" = "direct",
    ) {
      const prepared = yield* prepareThreadMutation(command, origin);
      if (!prepared) return;
      const { thread, archiveRecords, mutation, sessionPlan, settlement, now } = prepared;
      if (
        origin === "auto-settle" &&
        isDelegatedAppThread(thread) &&
        !isProviderNativeSubagentThread(thread)
      ) {
        const projection = yield* projectionStore
          .getThreadRecords(thread.id, ["providerThreads", "turnItems"], {
            turnItemTypes: ["command_execution"],
            turnItemStatuses: ["running"],
          })
          .pipe(mapDispatchError(command));
        if (
          yield* delegateCommandHoldsSettlement(thread, projection).pipe(mapDispatchError(command))
        )
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The delegate still has a running background command.",
          });
      }
      if (settlement !== null) {
        const { pendingRequests, automaticQueuedRuns } = settlement;

        for (const request of pendingRequests) {
          yield* dispatchRuntimeRequestRespond(
            {
              type: "runtime-request.respond",
              commandId: command.commandId,
              threadId: command.threadId,
              requestId: request.id,
              decision: "cancel",
            },
            events,
            effects,
          );
        }
        for (const run of automaticQueuedRuns) {
          yield* dispatchQueuedRunCancel(
            {
              type: "queued-run.cancel",
              commandId: command.commandId,
              threadId: command.threadId,
              runId: run.id,
            },
            events,
            "cohort",
          );
        }
      }

      if (mutation === null) return;
      yield* emit(events, command)(mutation);
      if (
        mutation.type === "thread.pull-request-link-updated" ||
        command.type === "thread.pull-request-watch.checks-reopen"
      )
        return;
      const updatedThread = mutation.payload;

      if (command.type === "thread.archive" || command.type === "thread.unarchive") {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:native-session.lifecycle`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: {
              type: "native-session.lifecycle",
              state: command.type === "thread.archive" ? "archived" : "active",
            },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }

      if (command.type === "thread.model-selection.set" && sessionPlan?.applyModelSelection) {
        const { providerThread, providerTurn } = yield* projectionStore
          .getRunningTurnContext(command.threadId)
          .pipe(mapDispatchError(command));
        const providerSessionId = providerThread?.providerSessionId;
        if (providerThread !== undefined && providerTurn !== undefined && providerSessionId) {
          const session = yield* providerSessions
            .get(providerSessionId)
            .pipe(mapDispatchError(command));
          if (Option.isSome(session) && session.value.applyModelSelection !== undefined) {
            yield* Ref.update(effects, (existing) => [
              ...existing,
              {
                id: `effect:${command.commandId}:provider-session.apply-model-selection`,
                commandId: command.commandId,
                threadId: command.threadId,
                request: {
                  type: "provider-session.apply-model-selection",
                  providerSessionId,
                  providerThreadId: providerThread.id,
                  modelSelection: command.modelSelection,
                },
              } satisfies PendingOrchestrationEffectV2,
            ]);
          }
        }
      }

      // Queued even while no session is live: it runs after any in-flight turn start publishes one.
      if (
        (command.type === "thread.metadata.update" ||
          command.type === "thread.title.regeneration.complete") &&
        updatedThread.title !== thread.title
      ) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:provider-session.apply-thread-title`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "provider-session.apply-thread-title", title: updatedThread.title },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }

      if (command.type === "thread.metadata.update" && command.regenerateTitle === true) {
        yield* Ref.update(effects, (existing) => [
          ...existing,
          pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
            type: "regenerate",
          }),
        ]);
      }

      if (archiveRecords) {
        const emitEvent = emit(events, command);
        const cancellation = planThreadWorkCancellation(
          archiveRecords,
          "archive",
          now,
          archiveRecords.turnItems,
        );
        const preparingRuns = archiveRecords.runs.filter((run) => run.status === "preparing");
        const preparationItems = archiveRecords.turnItems;
        for (const event of cancellation.runEvents) yield* emitEvent(event);
        for (const run of preparingRuns) {
          const preparationItem = PreparedRun.findPreparationItem(
            preparationItems,
            run.id,
            "running",
          );
          if (preparationItem === undefined) continue;
          yield* emitEvent({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            nodeId: preparationItem.nodeId ?? undefined,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...preparationItem,
              status: "cancelled",
              title: "Workspace preparation cancelled",
              completedAt: now,
              updatedAt: now,
            },
          });
        }
        for (const event of cancellation.workEvents) yield* emitEvent(event);
        for (const event of cancellation.deliveryEvents) yield* emitEvent(event);
      }
      if (command.type === "thread.archive" || command.type === "thread.settle") {
        yield* closePendingLinkRequests({ command, events, threadId: command.threadId, now });
      }

      if (sessionPlan !== null) {
        for (const session of sessionPlan.liveSessions) {
          if (
            origin === "auto-settle" &&
            isDelegatedAppThread(thread) &&
            !isProviderNativeSubagentThread(thread) &&
            (yield* backgroundCompactions.forFollowUp(session.id, thread.activeProviderThreadId))
          )
            continue;
          const { event, effect } = planSessionDetach({
            command,
            session,
            now,
            reason: sessionPlan.reason,
            disposition: command.type === "thread.archive" ? "revoke-credential" : undefined,
          });
          yield* emit(events, command)(event);
          yield* Ref.update(effects, (existing) => [...existing, effect]);
        }
      }

      if (command.type === "thread.archive") {
        const attachmentIds = pendingGuestAttachmentIds(thread.guestShare);
        if (attachmentIds.length > 0) {
          yield* Ref.update(effects, (existing) => [
            ...existing,
            {
              id: `effect:${command.commandId}:guest-attachment.cleanup`,
              commandId: command.commandId,
              threadId: command.threadId,
              request: { type: "attachment.cleanup", attachmentIds },
            } satisfies PendingOrchestrationEffectV2,
          ]);
        }
        yield* Ref.update(effects, (existing) => [
          ...existing,
          {
            id: `effect:${command.commandId}:terminal.cleanup`,
            commandId: command.commandId,
            threadId: command.threadId,
            request: { type: "terminal.cleanup" },
          } satisfies PendingOrchestrationEffectV2,
        ]);
      }
    });

    return { dispatchPullRequestWatchSync, dispatchThreadMutation };
  },
);

import type {
  CommandId,
  MessageId,
  OrchestrationV2AppThread,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import type { MessageCommand } from "./messageDispatchRecords.ts";
import {
  mapDispatchError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "./OrchestratorErrors.ts";
import { isPlaceholderThreadTitle } from "./placeholderThreadTitle.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

export function pendingThreadTitleGenerationEffect(
  commandId: CommandId,
  threadId: ThreadId,
  kind:
    | { readonly type: "initial"; readonly messageId: MessageId }
    | { readonly type: "regenerate" },
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${commandId}:thread-title.generate`,
    commandId,
    threadId,
    request: { type: "thread-title.generate", kind },
  };
}

// Clients seed a new thread with its first message, and empty threads start as "New thread" or
// an agent's placeholder. Any other title on a thread without messages was chosen on purpose.
// A fork or side chat starts with a title its first message replaces, so only a rename keeps it.
function hasTitleSetBeforeFirstMessage(
  thread: OrchestrationV2AppThread,
  titleSeed: string | undefined,
): boolean {
  const title = thread.title.trim();
  return (
    thread.forkedFrom === null &&
    thread.lineage.sideChat !== true &&
    title.length > 0 &&
    title !== "New thread" &&
    !isPlaceholderThreadTitle(title) &&
    title !== titleSeed?.trim()
  );
}

const shouldGenerateTitle = Effect.fn("Orchestrator.shouldGenerateMessageTitle")(function* (
  store: ProjectionStoreV2Shape,
  command: MessageCommand,
  projection: OrchestrationV2ThreadProjection,
) {
  const { thread } = projection;
  if (isNativeMaintenanceCommand(command) || thread.titleRenamed === true) return false;
  const preset = hasTitleSetBeforeFirstMessage(thread, command.titleSeed);
  // A /compact or /logout can be the draft's automatic title. Keep any other chosen name.
  if (preset && !isNativeMaintenanceCommand({ text: thread.title, attachments: [] })) return false;
  if (
    !preset &&
    command.titleSeed !== undefined &&
    (yield* store.getMessageCount(command.threadId).pipe(mapDispatchError(command))) === 0
  ) {
    return true;
  }
  if (command.createdBy !== "user") return false;
  const users = projection.messages.filter((message) => message.role === "user");
  if (
    !users.every(isNativeMaintenanceCommand) ||
    projection.turnItems.some(
      (item) => item.type === "user_message" && !isNativeMaintenanceCommand(item),
    )
  ) {
    return false;
  }
  // The command projection can omit older user prompts.
  const { messages } = yield* store
    .getThreadRecords(command.threadId, ["messages"], { messageRoles: ["user"] })
    .pipe(
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () => Effect.succeed({ messages: [] }),
      }),
      mapDispatchError(command),
    );
  return (users.length > 0 || messages.length > 0) && messages.every(isNativeMaintenanceCommand);
});

export const messageThreadUpdates = Effect.fn("Orchestrator.messageThreadUpdates")(function* (
  store: ProjectionStoreV2Shape,
  command: MessageCommand,
  projection: OrchestrationV2ThreadProjection,
) {
  const generateTitle = yield* shouldGenerateTitle(store, command, projection);
  const events: UnallocatedDomainEvent[] = [];
  let thread = projection.thread;
  const now = yield* DateTime.now;
  function update(
    type: "thread.metadata-updated" | "thread.unsettled" | "thread.unsnoozed",
    patch: Partial<OrchestrationV2AppThread>,
  ) {
    thread = { ...thread, ...patch };
    events.push({
      type,
      threadId: thread.id,
      providerInstanceId: thread.providerInstanceId,
      occurredAt: now,
      payload: thread,
    });
  }
  if (thread.lastVisitedAt === null && !isNativeMaintenanceCommand(command)) {
    // Imported history stays read, but even a same-millisecond completion must be unread.
    update("thread.metadata-updated", {
      lastVisitedAt: DateTime.subtract(now, { milliseconds: 1 }),
    });
  }
  if (thread.settledOverride !== null && command.idleCompaction !== "beforeCacheExpires") {
    update("thread.unsettled", {
      settledOverride: null,
      settledAt: null,
      unsettledAt: thread.settledOverride === "active" ? (thread.unsettledAt ?? null) : now,
      updatedAt: now,
    });
  }
  // Automatic wakes continue the work the user snoozed.
  if (
    thread.snoozedUntil != null &&
    command.notification === undefined &&
    command.delegatedCompletion === undefined &&
    command.scheduledTaskId === undefined
  ) {
    update("thread.unsnoozed", { snoozedUntil: null, snoozedAt: null, updatedAt: now });
  }
  if (generateTitle) {
    update("thread.metadata-updated", {
      title: command.titleSeed ?? thread.title,
      titleRegeneration: { requestId: command.commandId, startedAt: now },
      updatedAt: now,
    });
  }
  return {
    events,
    titleEffect: generateTitle
      ? pendingThreadTitleGenerationEffect(command.commandId, command.threadId, {
          type: "initial",
          messageId: command.messageId,
        })
      : undefined,
  };
});

export const readMessageSourcePlan = Effect.fn("Orchestrator.readMessageSourcePlan")(function* (
  projectionStore: ProjectionStoreV2Shape,
  command: MessageCommand,
  thread: OrchestrationV2AppThread,
) {
  const ref = command.sourcePlanRef;
  if (!ref) return null;
  const source =
    ref.threadId === thread.id
      ? thread
      : yield* projectionStore
          .getThread(ref.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: ref.threadId, cause }),
            ),
          );
  const plan = yield* projectionStore
    .getPlan(ref.threadId, ref.planId)
    .pipe(mapDispatchError(command));
  const reject = (cause: string) =>
    new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause,
    });
  if (plan?.kind !== "proposed_plan") {
    return yield* reject(`Proposed plan ${ref.planId} does not exist on thread ${ref.threadId}.`);
  }
  if (source.projectId !== thread.projectId) {
    return yield* reject(`Proposed plan ${ref.planId} belongs to a different project.`);
  }
  if (plan.status !== "active") return yield* reject(`Proposed plan ${plan.id} is not active.`);
  return plan;
});

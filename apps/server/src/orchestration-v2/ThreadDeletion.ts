import {
  CommandId,
  isOrchestrationV2RunTerminal,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ThreadProjection,
  type ThreadId,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { planSessionDetach } from "./providerSessionDetach.ts";
import { planThreadWorkCancellation } from "./threadWorkCancellation.ts";
import * as Effect from "effect/Effect";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { mapDispatchError, OrchestratorProjectionError } from "./OrchestratorErrors.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

interface ThreadDeletionPlan {
  readonly events: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly effects: ReadonlyArray<PendingOrchestrationEffectV2>;
}

type DeletionCommand = Extract<OrchestrationV2Command, { readonly type: "thread.delete" }>;
type ObservedDeletionCommand = Extract<
  OrchestrationV2InternalCommand,
  { readonly type: "thread.native-session.deleted" }
>;

type DeletionInput = {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    | "thread"
    | "runs"
    | "attempts"
    | "nodes"
    | "providerTurns"
    | "runtimeRequests"
    | "subagents"
    | "providerSessions"
    | "providerThreads"
  >;
  readonly now: DateTime.Utc;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
};

export const planThreadDeletion = Effect.fn("ThreadDeletion.planThreadDeletion")(function* (
  input: DeletionInput &
    (
      | { readonly command: DeletionCommand }
      | {
          readonly command: ObservedDeletionCommand;
          readonly providerThreads: OrchestrationV2ThreadProjection["providerThreads"];
          readonly hasSideChats: boolean;
        }
    ),
): Effect.fn.Return<ThreadDeletionPlan, IdAllocator.IdAllocatorV2Error> {
  const { command, projection, now, idAllocator } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  const effects: Array<PendingOrchestrationEffectV2> = [];
  const emitEvent = Effect.fn("ThreadDeletion.emitEvent")(function* (
    event: UnallocatedDomainEvent,
  ) {
    const id = yield* idAllocator.allocate.event({
      threadId: event.threadId,
      commandId: command.commandId,
    });
    events.push({ ...event, id });
  });

  const detachSession = Effect.fn("ThreadDeletion.detachSession")(function* (
    session: OrchestrationV2ThreadProjection["providerSessions"][number],
    reason: string,
  ) {
    const { event, effect } = planSessionDetach({
      command,
      session,
      now,
      reason,
      disposition: "revoke-credential",
    });
    yield* emitEvent(event);
    effects.push(effect);
  });

  if ("providerThreads" in input) {
    const observed = input.command;
    const source = input.providerThreads.find((thread) => thread.id === observed.providerThreadId);
    if (
      source?.nativeThreadRef?.nativeId !== observed.nativeId ||
      projection.thread.deletedAt !== null ||
      projection.runs.some((run) => !isOrchestrationV2RunTerminal(run.status)) ||
      projection.runtimeRequests.some((request) => request.status === "pending")
    )
      return { events, effects };
    if (
      input.hasSideChats ||
      input.providerThreads.some((thread) => thread.ownerNodeId === null && thread.id !== source.id)
    ) {
      yield* emitEvent({
        type: "provider-thread.updated",
        threadId: command.threadId,
        driver: source.driver,
        providerInstanceId: source.providerInstanceId,
        occurredAt: now,
        payload: {
          ...source,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          providerSessionId: null,
          status: "closed",
          updatedAt: now,
        },
      });
      if (projection.thread.activeProviderThreadId !== source.id) {
        // Projecting a provider-thread update selects it; keep the user's other conversation active.
        yield* emitEvent({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          occurredAt: now,
          payload: { ...projection.thread, updatedAt: now },
        });
      }
      if (source.providerSessionId !== null) {
        const session = projection.providerSessions.find(
          (entry) => entry.id === source.providerSessionId,
        );
        if (session && session.status !== "stopped")
          yield* detachSession(session, "Native session deleted.");
      }
      return { events, effects };
    }
  }

  yield* emitEvent({
    type: "thread.deleted",
    threadId: command.threadId,
    providerInstanceId: projection.thread.providerInstanceId,
    occurredAt: now,
    payload: {
      ...projection.thread,
      deletedAt: projection.thread.deletedAt ?? now,
      titleRegeneration: null,
      updatedAt: now,
    },
  });

  const cancellation = planThreadWorkCancellation(
    projection,
    "delete",
    now,
    [],
    projection.providerTurns,
  );
  for (const event of cancellation.runEvents) yield* emitEvent(event);
  for (const event of cancellation.workEvents) yield* emitEvent(event);
  for (const event of cancellation.deliveryEvents) yield* emitEvent(event);

  for (const providerThread of projection.providerThreads) {
    // The records include delegated tasks' provider threads, which belong to their child threads.
    if (providerThread.appThreadId !== command.threadId || providerThread.status !== "active") {
      continue;
    }
    yield* emitEvent({
      type: "provider-thread.updated",
      threadId: command.threadId,
      driver: providerThread.driver,
      providerInstanceId: providerThread.providerInstanceId,
      occurredAt: now,
      payload: { ...providerThread, status: "idle", updatedAt: now },
    });
  }
  for (const session of projection.providerSessions) {
    // An errored session can still own a reusable live runtime.
    if (session.status !== "stopped") yield* detachSession(session, "Thread deleted.");
  }
  effects.push({
    id: `effect:${command.commandId}:scheduled-tasks.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "scheduled-tasks.cleanup" },
  });
  if (command.type === "thread.delete")
    effects.push({
      id: `effect:${command.commandId}:native-session.lifecycle`,
      commandId: command.commandId,
      threadId: command.threadId,
      request: { type: "native-session.lifecycle", state: "deleted" },
    });
  effects.push({
    id: `effect:${command.commandId}:terminal.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "terminal.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:preview.cleanup`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "preview.cleanup" },
  });
  effects.push({
    id: `effect:${command.commandId}:thread-content.purge`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: { type: "thread-content.purge" },
  });
  return { events, effects };
});

export function makeThreadDeletion(
  projectionStore: ProjectionStoreV2Shape,
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
) {
  /** Side chats live inside their parent, so deleting or archiving the parent takes them too. */
  const liveSideChatIds = Effect.fn("Orchestrator.liveSideChatIds")(
    function* (threadId: ThreadId) {
      const { contextTransfers } = yield* projectionStore
        .getThreadRecords(threadId, ["contextTransfers"])
        .pipe(
          Effect.catchTags({
            ProjectionStoreThreadNotFoundError: () => Effect.succeed({ contextTransfers: [] }),
          }),
        );
      const sideChatIds: Array<ThreadId> = [];
      for (const transfer of contextTransfers) {
        if (transfer.type !== "fork" || transfer.sourceThreadId !== threadId) continue;
        const child = yield* projectionStore.findThread(transfer.targetThreadId);
        if (child?.lineage.sideChat === true && child.deletedAt === null) {
          sideChatIds.push(child.id);
        }
      }
      return sideChatIds;
    },
    (effect, threadId) =>
      effect.pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
  );

  /**
   * Deleting a thread also takes its side chats and the subagents working for it, nested ones too.
   * Found by lineage, not the parent's subagent records, which a provider can report after the
   * child. Parents come before their children.
   */
  const liveDeletionCascadeIds = Effect.fn("Orchestrator.liveDeletionCascadeIds")(function* (
    threadId: ThreadId,
  ) {
    const sideChatIds = yield* liveSideChatIds(threadId);
    const nested = yield* projectionStore
      .listLiveNestedThreads(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    const childrenByParent = Map.groupBy(nested, (child) => child.parentThreadId);
    const visited = new Set([threadId, ...sideChatIds]);
    const queue = [...visited];
    for (const parentId of queue) {
      for (const child of childrenByParent.get(parentId) ?? []) {
        if (visited.has(child.threadId)) continue;
        visited.add(child.threadId);
        queue.push(child.threadId);
      }
    }
    return queue.slice(1);
  });

  const planDeletionCascade = Effect.fn("Orchestrator.planDeletionCascade")(function* (
    command: DeletionCommand | ObservedDeletionCommand,
    cascadeIds: ReadonlyArray<ThreadId>,
  ) {
    const now = yield* DateTime.now;
    const planDeletion = Effect.fn("Orchestrator.planDeletion")(function* (
      deletion: typeof command,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(
          deletion.threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "runtimeRequests",
            "subagents",
            "providerTurns",
            "providerSessions",
            "providerThreads",
          ],
          {
            forThreadClosure: true,
            runtimeRequestStatuses: ["pending"],
          },
        )
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: deletion.threadId, cause }),
          ),
        );
      return yield* mapDispatchError(command)(
        planThreadDeletion({
          ...(deletion.type === "thread.native-session.deleted"
            ? {
                command: deletion,
                providerThreads: projection.providerThreads,
                hasSideChats: (yield* liveSideChatIds(deletion.threadId)).length > 0,
              }
            : { command: deletion }),
          projection,
          now,
          idAllocator,
        }),
      );
    });
    // The thread lock protects this check against a concurrent send.
    if (command.type === "thread.delete" && command.onlyIfUnused === true) {
      const { threadId } = command;
      const readError = (cause: unknown) => new OrchestratorProjectionError({ threadId, cause });
      if (
        (yield* projectionStore.getRunCount(threadId).pipe(Effect.mapError(readError))) > 0 ||
        (yield* projectionStore.getMessageCount(threadId).pipe(Effect.mapError(readError))) > 0
      ) {
        return { events: [], effects: [] };
      }
    }
    // The dispatch wrapper holds each cascaded thread's lock, so none can commit after this plan.
    const parent = yield* planDeletion(command);
    if (
      command.type === "thread.native-session.deleted" &&
      !parent.events.some((event) => event.type === "thread.deleted")
    )
      return parent;
    // Cascaded threads have their own provider threads, so they take a plain delete.
    const plans = [
      parent,
      ...(yield* Effect.forEach(cascadeIds, (threadId) =>
        planDeletion({
          type: "thread.delete",
          commandId: CommandId.make(`${command.commandId}:cascade:${threadId}`),
          threadId,
        }),
      )),
    ];
    return {
      events: plans.flatMap((plan) => plan.events),
      effects: plans.flatMap((plan) => plan.effects),
      // A continuation would hold off the purge, and a late title would bring text back.
      // A start still opening its session would attach it after the detach above ran.
      cancelUnsettledEffects: {
        threadIds: [command.threadId, ...cascadeIds],
        effectTypes: [
          "provider-runtime.continue",
          "thread-title.generate",
          "provider-turn.start",
          "provider-turn.restart",
          "provider-thread.rollback",
        ] as const,
        reason: "Thread deleted.",
      },
    };
  });

  return { liveSideChatIds, liveDeletionCascadeIds, planDeletionCascade };
}

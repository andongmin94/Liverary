import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@liverary/contracts";
import { IdAllocatorV2 } from "@liverary/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import type * as DateTime from "effect/DateTime";
import * as Ref from "effect/Ref";

import { queuedRunCancellationEvents } from "./queuedRunEvents.ts";
import { commandThreadId } from "./dispatchReceipts.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import { EventSinkV2, type UnallocatedDomainEvent } from "./EventSink.ts";
import { OrchestratorProjectionError, mapDispatchError } from "./OrchestratorErrors.ts";
import {
  ProjectionStoreV2,
  type ProjectionRecordField,
  type ProjectionRecordFilter,
} from "./ProjectionStore.ts";

export const makeCommandRecords = Effect.gen(function* () {
  const projectionStore = yield* ProjectionStoreV2;
  /** Includes tombstones, which still reserve their id. */
  const findThread = (threadId: ThreadId) =>
    projectionStore
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const idAllocator = yield* IdAllocatorV2;
  const eventSink = yield* EventSinkV2;

  const loadProjectionForCommand = <K extends ProjectionRecordField>(
    command: OrchestrationV2ServerCommand,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) =>
    projectionStore
      .getThreadRecords(commandThreadId(command), fields, filter)
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: commandThreadId(command), cause }),
        ),
      );

  const nextTurnItemOrdinal = (
    projection: Pick<OrchestrationV2ThreadProjection, "thread"> &
      Partial<Pick<OrchestrationV2ThreadProjection, "turnItems">>,
  ) =>
    projectionStore.getNextTurnItemOrdinal(projection.thread.id).pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: projection.thread.id, cause }),
      ),
      Effect.map((next) =>
        (projection.turnItems ?? []).reduce(
          (ordinal, item) => Math.max(ordinal, item.ordinal + 1),
          next,
        ),
      ),
    );

  const emit =
    (events: Ref.Ref<Array<OrchestrationV2DomainEvent>>, command: OrchestrationV2ServerCommand) =>
    (event: UnallocatedDomainEvent) =>
      Effect.gen(function* () {
        const id = yield* idAllocator.allocate
          .event({
            threadId: event.threadId,
            commandId: command.commandId,
          })
          .pipe(mapDispatchError(command));
        const withId = { ...event, id } satisfies OrchestrationV2DomainEvent;
        yield* Ref.update(events, (existing) => [...existing, withId]);
        return withId;
      });

  const subagentCount = (threadId: ThreadId) =>
    projectionStore
      .getSubagentCount(threadId)
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));

  const emitQueuedRunCancellation = Effect.fn("Orchestrator.emitQueuedRunCancellation")(
    function* (input: {
      readonly command: OrchestrationV2ServerCommand;
      readonly events: Ref.Ref<Array<OrchestrationV2DomainEvent>>;
      readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">;
      readonly run: OrchestrationV2Run;
      readonly now: DateTime.Utc;
    }) {
      const emitEvent = emit(input.events, input.command);
      for (const event of queuedRunCancellationEvents(input.projection, input.run, input.now)) {
        yield* emitEvent(event);
      }
    },
  );

  const makeSystemEvent =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (event: UnallocatedDomainEvent) {
      const eventId = yield* idAllocator.allocate.event({
        threadId: event.threadId,
      });
      return {
        ...event,
        id: eventId,
      } satisfies OrchestrationV2DomainEvent;
    });

  const writeSystemEvents =
    /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
    Effect.fnUntraced(function* (
      events: ReadonlyArray<UnallocatedDomainEvent>,
      effects: ReadonlyArray<PendingOrchestrationEffectV2> = [],
      options: { readonly updateDelegatedCompletionOnly?: boolean } = {},
    ) {
      const withIds = yield* Effect.forEach(events, (event) => makeSystemEvent(event));
      yield* eventSink.writeWithEffects({ events: withIds, effects, ...options });
    });

  return {
    findThread,
    loadProjectionForCommand,
    nextTurnItemOrdinal,
    emit,
    emitQueuedRunCancellation,
    subagentCount,
    makeSystemEvent,
    writeSystemEvents,
  };
});

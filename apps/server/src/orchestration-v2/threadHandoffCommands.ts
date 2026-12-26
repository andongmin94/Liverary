import {
  type OrchestrationV2InternalCommand,
  type OrchestrationV2DomainEvent,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import { ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES } from "@liverary/contracts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import { OrchestratorDispatchError, OrchestratorProjectionError } from "./OrchestratorErrors.ts";

export const makeThreadHandoffCommands = Effect.fn("Orchestrator.makeThreadHandoffCommands")(
  function* ({ emit }: Pick<Effect.Success<typeof makeCommandRecords>, "emit">) {
    const projectionStore = yield* ProjectionStoreV2;

    /** Lifts the fence from a thread that was moved here; see the command. */
    const dispatchThreadLinkOriginAdopt = Effect.fn(
      "orchestrationV2.dispatch.threadLinkOriginAdopt",
    )(function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "thread.link-origin.adopt" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const { thread } = yield* projectionStore
        .getThreadRecords(command.threadId, [])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${thread.id} is deleted.`,
        });
      }
      if (thread.linkOrigin === undefined || thread.linkOrigin.adopted === true) return;
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, linkOrigin: { ...thread.linkOrigin, adopted: true }, updatedAt: now },
      });
    });

    /** Moves a thread through a handoff to a linked environment; see the command. */
    const dispatchThreadHandoffUpdate = Effect.fn("orchestrationV2.dispatch.threadHandoffUpdate")(
      function* (
        command: Extract<
          OrchestrationV2InternalCommand,
          { readonly type: "thread.handoff.update" }
        >,
        events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      ) {
        const projection = yield* projectionStore
          .getThreadRecords(command.threadId, ["runs"], {
            runStatuses: ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
          })
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        const thread = projection.thread;
        const reject = (cause: string) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          });
        if (thread.deletedAt !== null) return yield* reject(`Thread ${thread.id} is deleted.`);
        const current = thread.handoff?.state ?? null;
        if (current !== command.expected) {
          return yield* reject(
            current === null
              ? "This thread is not being moved."
              : `This thread's move is ${current}, not ${command.expected ?? "absent"}.`,
          );
        }
        const next = command.handoff?.state ?? null;
        if (next === "departing" && projection.runs.length > 0) {
          return yield* reject("A thread moves only while no turn runs or waits on it.");
        }
        const now = yield* DateTime.now;
        if (command.acceptRequestId !== undefined) {
          const handoff = command.handoff;
          if (handoff?.state !== "pending" && handoff?.state !== "departing") {
            return yield* reject("A move request can only be accepted when starting a move.");
          }
          const request = yield* projectionStore
            .getTurnItem({ threadId: command.threadId, itemId: command.acceptRequestId })
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          if (request?.type !== "handoff_request" || request.handoffStatus !== "pending") {
            return yield* reject("This request to move the thread was already answered.");
          }
          const run =
            request.runId === null
              ? undefined
              : yield* projectionStore
                  .getRun(command.threadId, request.runId)
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                    ),
                  );
          if (run === undefined) return yield* reject("The move request's run no longer exists.");
          yield* emit(
            events,
            command,
          )({
            type: "turn-item.updated",
            threadId: command.threadId,
            runId: run.id,
            ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...request,
              handoffStatus: "accepted",
              status: "completed",
              completedAt: now,
              updatedAt: now,
              acceptedEnvironmentId: handoff.environmentId,
              acceptedLabel: handoff.label,
              acceptedHandoffId: handoff.handoffId,
            },
          });
        }
        // The agent that asked reads its card, not the thread's move.
        const failed = command.handoff?.state === "failed" ? command.handoff : undefined;
        if (failed !== undefined) {
          const { turnItems } = yield* projectionStore
            .getThreadRecords(command.threadId, ["turnItems"], {
              turnItemTypes: ["handoff_request"],
              messageRoles: [],
            })
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          for (const request of turnItems) {
            if (
              request.type !== "handoff_request" ||
              request.handoffStatus !== "accepted" ||
              request.acceptedHandoffId !== failed.handoffId ||
              request.failure !== undefined
            ) {
              continue;
            }
            const run =
              request.runId === null
                ? undefined
                : yield* projectionStore
                    .getRun(command.threadId, request.runId)
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new OrchestratorProjectionError({ threadId: command.threadId, cause }),
                      ),
                    );
            if (run === undefined) continue;
            yield* emit(
              events,
              command,
            )({
              type: "turn-item.updated",
              threadId: command.threadId,
              runId: run.id,
              ...(request.nodeId === null ? {} : { nodeId: request.nodeId }),
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                ...request,
                failure: failed.lastError,
                updatedAt: now,
              },
            });
          }
        }
        const { handoff: _previous, ...rest } = thread;
        yield* emit(
          events,
          command,
        )({
          type: "thread.metadata-updated",
          threadId: command.threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...rest,
            ...(command.handoff === null ? {} : { handoff: command.handoff }),
            updatedAt: now,
          },
        });
      },
    );

    return { dispatchThreadLinkOriginAdopt, dispatchThreadHandoffUpdate };
  },
);

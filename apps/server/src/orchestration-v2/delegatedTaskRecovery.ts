import { type NodeId, RunId, ThreadId } from "@liverary/contracts";
import { delegatedTaskTerminalStatus } from "./delegatedCompletion.ts";
import { type makeDelegatedTaskReader } from "./delegatedTaskRecords.ts";
import { type makeRunReactions } from "./runReactions.ts";
import * as Effect from "effect/Effect";
import {
  delegatedTaskAwaitsWork,
  delegatedTaskResultRun,
  delegatedTaskRuns,
} from "./RestartBackgroundNote.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { type makeDelegatedCompletionDelivery } from "./DelegatedCompletionDelivery.ts";
import { type makeRunStopCommands } from "./runStopCommands.ts";
import { delegatedTaskProgress } from "@liverary/provider-core/server/subagentProjection";
import { OrchestratorProjectionError } from "./OrchestratorErrors.ts";
import type { makeDelegatedTaskLifecycle } from "./delegatedTaskLifecycle.ts";

export const makeDelegatedTaskRecovery = Effect.fn("Orchestrator.makeDelegatedTaskRecovery")(
  function* (
    {
      offerDelegatedCompletionDelivery,
      offerChildTaskDeliveries,
      finalizeDelegatedCompletionDelivery,
    }: Pick<
      Effect.Success<ReturnType<typeof makeDelegatedCompletionDelivery>>,
      | "offerDelegatedCompletionDelivery"
      | "offerChildTaskDeliveries"
      | "finalizeDelegatedCompletionDelivery"
    >,
    {
      childAwaitsFollowUp,
      appOwnedSubagentParentThreadId,
      finalizeAppOwnedSubagent,
      endRestartLoad,
      requeueUnreadSteers,
    }: {
      readonly childAwaitsFollowUp: Effect.Success<
        ReturnType<typeof makeRunStopCommands>
      >["childAwaitsFollowUp"];
      readonly appOwnedSubagentParentThreadId: ReturnType<
        typeof makeDelegatedTaskReader
      >["appOwnedSubagentParentThreadId"];
      readonly finalizeAppOwnedSubagent: Effect.Success<
        ReturnType<typeof makeDelegatedTaskLifecycle>
      >["finalizeAppOwnedSubagent"];
    } & Pick<
      Effect.Success<ReturnType<typeof makeRunReactions>>,
      "endRestartLoad" | "requeueUnreadSteers"
    >,
  ) {
    const projectionStore = yield* ProjectionStoreV2;
    const threadDispatch = yield* ThreadCommandExecutor.ThreadCommandExecutor;

    const recoverDelegatedTasks = Effect.gen(function* () {
      // Settle unread steers first. Stop can discard one without another run update to notify the parent.
      yield* projectionStore.getRecoveryThreadIds("unread-steers").pipe(
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              threadDispatch.withLock(threadId, requeueUnreadSteers(threadId)).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to requeue an unread steer during recovery", {
                    threadId,
                    cause,
                  }),
                ),
              ),
            { discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to inspect unread steers during recovery", { cause }),
        ),
      );
      yield* projectionStore.getRecoveryThreadIds("subagent-results").pipe(
        Effect.tap((threadIds) =>
          Effect.annotateCurrentSpan("recovery.subagentResultThreads", threadIds.length),
        ),
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              Effect.gen(function* () {
                const thread = yield* projectionStore.getThreadShell(threadId);
                const parentThreadId = thread?.lineage.parentThreadId;
                if (parentThreadId === undefined || parentThreadId === null) return;
                yield* threadDispatch.withLock(parentThreadId, finalizeAppOwnedSubagent(threadId));
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("Failed to recover terminal app-owned subagent", {
                    childThreadId: threadId,
                    cause,
                  }),
                ),
              ),
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to inspect app-owned subagents during recovery", {
            cause,
          }),
        ),
      );
      yield* projectionStore.getRecoveryThreadIds("delegated-completions").pipe(
        Effect.tap((threadIds) =>
          Effect.annotateCurrentSpan("recovery.delegatedCompletionThreads", threadIds.length),
        ),
        Effect.flatMap((threadIds) =>
          Effect.forEach(
            threadIds,
            (threadId) =>
              threadDispatch
                .withLock(
                  threadId,
                  Effect.gen(function* () {
                    const projection = yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                    // Only the current delivery's run can settle its cohort; revisiting historical delivery runs repeatedly reloads the thread.
                    const openDeliveryMessageIds = new Set(
                      projection.runs.flatMap((run) =>
                        run.delegatedCompletion?.delivery == null
                          ? []
                          : [run.delegatedCompletion.delivery.messageId],
                      ),
                    );
                    const terminalDeliveryRunIds = projection.runs
                      .filter(
                        (run) =>
                          delegatedTaskTerminalStatus(run.status) !== null &&
                          openDeliveryMessageIds.has(run.userMessageId),
                      )
                      .map((run) => run.id);
                    for (const runId of terminalDeliveryRunIds) {
                      yield* finalizeDelegatedCompletionDelivery(threadId, runId);
                    }
                    const refreshed =
                      terminalDeliveryRunIds.length === 0
                        ? projection
                        : yield* projectionStore.getThreadRecords(threadId, ["runs"]);
                    for (const run of refreshed.runs) {
                      if (
                        run.delegatedCompletion?.delivery !== null &&
                        run.delegatedCompletion !== undefined
                      ) {
                        yield* offerDelegatedCompletionDelivery(threadId, run.id);
                      }
                    }
                  }),
                )
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("Failed to recover delegated completion delivery", {
                      threadId,
                      cause,
                    }),
                  ),
                ),
            { concurrency: 8, discard: true },
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to inspect delegated completion delivery during recovery", {
            cause,
          }),
        ),
      );
    });

    const delegatedTaskResultPending = Effect.fn("Orchestrator.delegatedTaskResultPending")(
      function* (childThreadId: ThreadId, taskId?: NodeId) {
        const child = yield* projectionStore.getThreadRecords(
          childThreadId,
          ["runs", "messages", "subagents", "providerThreads", "turnItems"],
          {
            messageRoles: ["user"],
            turnItemTypes: ["user_message"],
            turnItemStatuses: ["pending"],
          },
        );
        if (taskId !== undefined) {
          const runs = delegatedTaskRuns(child, taskId);
          const run = delegatedTaskResultRun(runs, child.messages);
          if (
            run === undefined ||
            delegatedTaskTerminalStatus(run.status) === null ||
            delegatedTaskAwaitsWork(runs, child)
          )
            return true;
          return yield* childAwaitsFollowUp(child, runs, run);
        }
        const progress = delegatedTaskProgress(child);
        if (progress.state !== "result_available") return true;
        if (progress.resultRun === undefined) return false;
        return yield* childAwaitsFollowUp(child, child.runs, progress.resultRun);
      },
      (effect, childThreadId, _taskId?) =>
        effect.pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: childThreadId, cause }),
          ),
        ),
    );

    const recoverDelegatedTask = Effect.fn("Orchestrator.recoverDelegatedTask")(
      function* (
        threadId: ThreadId,
        options?: { readonly sourceRunId?: RunId; readonly completedRunId?: RunId },
      ) {
        const completedRunId = options?.completedRunId;
        if (completedRunId !== undefined) {
          yield* threadDispatch.withLock(
            threadId,
            Effect.gen(function* () {
              const message = yield* projectionStore.getRunMessage(threadId, completedRunId);
              if (message?.delegatedCompletion === undefined) return;
              // A prior attempt may have committed the next generation before offering its wake.
              yield* offerDelegatedCompletionDelivery(
                threadId,
                message.delegatedCompletion.parentRunId,
              );
              yield* finalizeDelegatedCompletionDelivery(threadId, completedRunId);
            }),
          );
        }
        const sourceRunId = options?.sourceRunId;
        if (sourceRunId !== undefined) {
          // A continuation that made no run leaves no retry to take over its source's restart load.
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runIds: [sourceRunId],
            includeRestartContinuations: true,
          });
          if (!runs.some((run) => run.restartContinuationOfRunId === sourceRunId)) {
            yield* endRestartLoad(threadId, sourceRunId);
          }
        }
        const parentThreadId = yield* appOwnedSubagentParentThreadId(threadId);
        if (parentThreadId === undefined) return;
        if (
          sourceRunId === undefined &&
          !(yield* projectionStore.hasPendingDelegatedCompletion(threadId))
        )
          return;
        yield* threadDispatch.withLock(
          parentThreadId,
          offerChildTaskDeliveries(parentThreadId, threadId).pipe(
            Effect.andThen(
              finalizeAppOwnedSubagent(
                threadId,
                sourceRunId === undefined ? undefined : { settledContinuationOf: sourceRunId },
              ),
            ),
          ),
        );
      },
      (effect, threadId, _options) =>
        effect.pipe(
          Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })),
        ),
    );

    return { recoverDelegatedTasks, delegatedTaskResultPending, recoverDelegatedTask };
  },
);

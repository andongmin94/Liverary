import {
  latestProviderTurnForAttempt,
  type OrchestrationV2AppThread,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ContextTransferResolution,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  type RunId,
} from "@liverary/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isActiveRun, type CommandPolicyV2Shape } from "./CommandPolicy.ts";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import {
  type ContextHandoffServiceV2Shape,
  readForkHistoryItems,
  visibleConversationItems,
  visibleDeltaRunOrdinals,
} from "./ContextHandoffService.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import type { MessageCommand } from "./messageDispatchRecords.ts";
import {
  mapDispatchError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "./OrchestratorErrors.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import { type makeProviderHandoff, providerThreadForRun } from "./providerHandoff.ts";

type Target = {
  readonly command: MessageCommand;
  readonly thread: OrchestrationV2AppThread;
  readonly runId: RunId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly now: DateTime.Utc;
};

function transferEvent(
  { thread, runId, providerThread, now }: Target,
  transfer: OrchestrationV2ContextTransfer,
  status: "pending" | "resolved_portable" | "consumed",
  resolution: OrchestrationV2ContextTransferResolution | null,
): UnallocatedDomainEvent {
  const providerInstanceId = providerThread.providerInstanceId;
  return {
    type: "context-transfer.updated",
    threadId: thread.id,
    runId,
    providerInstanceId,
    occurredAt: now,
    payload: {
      ...transfer,
      targetProviderInstanceId: providerInstanceId,
      targetRunId: runId,
      status,
      resolution,
      error: null,
      updatedAt: now,
      ...(status === "consumed" ? { consumedAt: now } : {}),
    },
  };
}

export function makeForkHandoff({
  projectionStore,
  commandPolicy,
  contextHandoffService,
  readHandoffItems,
  readInheritedItems,
}: Pick<ReturnType<typeof makeProviderHandoff>, "readHandoffItems" | "readInheritedItems"> & {
  projectionStore: ProjectionStoreV2Shape;
  commandPolicy: CommandPolicyV2Shape;
  contextHandoffService: ContextHandoffServiceV2Shape;
}) {
  const prepareFork = Effect.fn("Orchestrator.prepareForkHandoff")(function* (
    target: Target,
    transfer: OrchestrationV2ContextTransfer,
  ) {
    const { command, thread, runId, providerThread, capabilities, now } = target;
    const { providerInstanceId } = providerThread;
    const { sourceThreadId } = transfer;
    const dispatchError = mapDispatchError(command);
    const projectionError = (cause: unknown) =>
      new OrchestratorProjectionError({ threadId: sourceThreadId, cause });
    const source = yield* projectionStore
      .getThreadRecords(
        transfer.sourceThreadId,
        ["runs", "attempts", "providerThreads", "providerTurns", "providerSessions"],
        transfer.sourcePoint.runId === undefined
          ? { supersededAttemptsOnly: true, providerThreadIds: [], providerTurnIds: [] }
          : {
              forkSource: {
                point: { type: "run", runId: transfer.sourcePoint.runId },
                withLaterWork: true,
              },
            },
      )
      .pipe(Effect.mapError(projectionError));
    const sourceRun = source.runs.find((run) => run.id === transfer.sourcePoint.runId);
    const sourceProvider = sourceRun && providerThreadForRun(source, sourceRun);
    const sideChat = thread.lineage.sideChat === true;
    // During the parent's first turn the digest supplies the entire side chat context.
    const digestOnly = sideChat && transfer.sourcePoint.runId === undefined;
    if (!digestOnly && (!sourceRun || !sourceProvider)) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending fork transfer ${transfer.id} has no resolvable source provider thread.`,
      });
    }
    if (transfer.sourceProviderInstanceId === null) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending fork transfer ${transfer.id} has no source provider.`,
      });
    }

    const laterRuns = sourceRun
      ? source.runs.filter((run) => run.ordinal > sourceRun.ordinal)
      : source.runs;
    const attemptId = sourceRun?.activeAttemptId;
    const turnId =
      attemptId == null
        ? undefined
        : (latestProviderTurnForAttempt(source.providerTurns, attemptId)?.id ??
          source.attempts.find((attempt) => attempt.id === attemptId)?.providerTurnId ??
          undefined);
    const turn = source.providerTurns.find((item) => item.id === turnId);
    const rolledBack = new Set(
      laterRuns.filter((run) => run.status === "rolled_back").map((run) => run.id),
    );
    const rolledBackAttempts = new Set(
      source.attempts.filter((item) => rolledBack.has(item.runId)).map((item) => item.id),
    );
    // The latest visible provider turn can use a session-head fork.
    const fromSpecificTurn =
      turn === undefined
        ? laterRuns.length > 0
        : source.providerTurns.some(
            (item) =>
              item.providerThreadId === turn.providerThreadId &&
              item.ordinal > turn.ordinal &&
              (item.runAttemptId === null || !rolledBackAttempts.has(item.runAttemptId)),
          );
    // A live session can negotiate capabilities that the adapter does not advertise.
    const forkCapabilities =
      source.providerSessions.find(
        (session) =>
          session.id === sourceProvider?.providerSessionId &&
          session.providerInstanceId === providerInstanceId,
      )?.capabilities ?? capabilities;
    const policy = {
      commandId: command.commandId,
      threadId: thread.id,
      providerInstanceId,
      capabilities: forkCapabilities,
      fromSpecificTurn,
    };
    // Without truncation, rolling back a later run swaps in an empty native session.
    const lostHistory =
      !forkCapabilities.checkpointing.providerCanRollbackConversation && rolledBack.size > 0;
    const execution =
      sourceRun === undefined
        ? null
        : yield* commandPolicy
            .decideForkExecution({
              ...policy,
              sameProvider: transfer.sourceProviderInstanceId === providerInstanceId,
              hasStrongNativeSource:
                sourceProvider?.nativeThreadRef?.strength === "strong" && !lostHistory,
              hasNativeTurnBoundary: turn?.nativeTurnRef != null,
              sourceRunStatus: sourceRun.status,
              sourceBusy: laterRuns.some(isActiveRun),
            })
            .pipe(dispatchError);
    if (execution === "native_fork")
      yield* commandPolicy.ensureNativeFork(policy).pipe(dispatchError);
    const forkedFrom =
      execution === "native_fork" && sourceProvider !== undefined
        ? {
            providerThreadId: sourceProvider.id,
            ...(turnId === undefined ? {} : { providerTurnId: turnId }),
          }
        : null;
    const destination = {
      threadId: thread.id,
      targetRunId: runId,
      transferId: transfer.id,
      toProviderThreadId: providerThread.id,
      toProviderInstanceId: providerInstanceId,
      createdAt: now,
    };
    let portable = null;
    if (
      execution === "portable_context" &&
      sourceRun !== undefined &&
      sourceProvider !== undefined
    ) {
      const history = yield* readForkHistoryItems(projectionStore, sourceRun, thread).pipe(
        Effect.mapError(projectionError),
      );
      portable = yield* contextHandoffService
        .prepareProviderHandoff({
          ...destination,
          fromProviderThreadIds: [sourceProvider.id],
          fromProviderInstanceId: sourceRun.providerInstanceId,
          coveredRunOrdinals: visibleDeltaRunOrdinals(history, history.items),
          strategy: "full_thread_summary",
          items: history.items,
          runs: history.runs,
        })
        .pipe(dispatchError);
    }

    let digest = null;
    if (sideChat) {
      const parentRunIds = [
        ...laterRuns
          .filter((run) => run.status !== "queued" && run.status !== "rolled_back")
          .map((run) => run.id),
        ...(digestOnly && source.thread.historyOrigin === "v1_import" ? [null] : []),
      ];
      // Inherited rows precede the parent's own work so the digest cap truncates them first.
      const parentItems = [
        ...(digestOnly
          ? (yield* readInheritedItems(source.thread, true)).filter(
              (item): item is Exclude<typeof item, { unread: true }> => !("unread" in item),
            )
          : []),
        ...(parentRunIds.length === 0
          ? []
          : visibleConversationItems(
              source,
              yield* readHandoffItems(sourceThreadId, parentRunIds),
            )),
      ];
      digest = yield* contextHandoffService
        .prepareSideChatContext({
          ...destination,
          parentThreadId: sourceThreadId,
          fromProviderInstanceId: transfer.sourceProviderInstanceId,
          coveredRunOrdinals: visibleDeltaRunOrdinals(source, parentItems),
          parentItems,
        })
        .pipe(dispatchError);
    }

    const context = portable ?? (digestOnly ? digest : null);
    const portableResolution: OrchestrationV2ContextTransferResolution | null =
      context === null ? null : { strategy: "portable_context", contextHandoffId: context.id };
    const resolution: OrchestrationV2ContextTransferResolution | null =
      execution === "native_fork" && providerThread.nativeThreadRef !== null
        ? { strategy: "native_fork", providerThreadRef: providerThread.nativeThreadRef }
        : portableResolution;
    return {
      forkedFrom,
      portable,
      digest,
      // Side chats already mark the copied context and do not show the parent's model.
      visibleSource: sideChat ? undefined : sourceRun,
      started:
        execution === "native_fork"
          ? transferEvent(target, transfer, "pending", null)
          : portableResolution &&
            transferEvent(target, transfer, "resolved_portable", portableResolution),
      consumed: resolution && transferEvent(target, transfer, "consumed", resolution),
    };
  });

  const prepareMergeBack = Effect.fn("Orchestrator.prepareMergeBackHandoff")(function* (
    target: Target,
    transfer: OrchestrationV2ContextTransfer,
  ) {
    const { command, thread, runId, providerThread, capabilities, now } = target;
    const { sourceThreadId } = transfer;
    const source = yield* projectionStore
      .getThreadRecords(sourceThreadId, ["runs", "attempts", "providerThreads"])
      .pipe(
        Effect.mapError(
          (cause) => new OrchestratorProjectionError({ threadId: sourceThreadId, cause }),
        ),
      );
    const sourceRun = source.runs.find((run) => run.id === transfer.sourcePoint.runId);
    const sourceProvider = sourceRun && providerThreadForRun(source, sourceRun);
    if (!sourceRun || !sourceProvider) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Pending merge-back transfer ${transfer.id} has no resolvable source ${sourceRun ? "provider thread" : "run"}.`,
      });
    }
    yield* commandPolicy
      .ensureContextHandoff({
        commandId: command.commandId,
        threadId: thread.id,
        providerInstanceId: providerThread.providerInstanceId,
        capabilities,
        strategy: "fork_delta_context",
      })
      .pipe(mapDispatchError(command));
    const runs = source.runs.filter((run) => run.ordinal <= sourceRun.ordinal);
    const rawItems = yield* readHandoffItems(
      sourceThreadId,
      runs.map((run) => run.id),
    );
    const { turnItems } = turnItemsSinceContextBoundary({ runs, turnItems: rawItems });
    const deltaItems = visibleConversationItems(source, turnItems);
    const handoff = yield* contextHandoffService
      .prepareForkDelta({
        sourceThreadId,
        targetThreadId: thread.id,
        targetRunId: runId,
        transferId: transfer.id,
        fromProviderThreadIds: [sourceProvider.id],
        toProviderThreadId: providerThread.id,
        fromProviderInstanceId: sourceRun.providerInstanceId,
        toProviderInstanceId: providerThread.providerInstanceId,
        coveredRunOrdinals: visibleDeltaRunOrdinals(source, deltaItems),
        deltaItems,
        createdAt: now,
      })
      .pipe(mapDispatchError(command));
    return {
      sourceRun,
      handoff,
      consumed: transferEvent(target, transfer, "consumed", {
        strategy: "fork_delta_context",
        contextHandoffId: handoff.id,
      }),
    };
  });

  return { prepareFork, prepareMergeBack };
}

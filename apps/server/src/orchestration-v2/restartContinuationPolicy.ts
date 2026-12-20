import {
  latestProviderTurnForAttempt,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type RunId,
} from "@liverary/contracts";
import { runRanAfter } from "@liverary/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  isRestartContinuationSource,
  isRestartNoteSource,
} from "./RestartBackgroundNote.ts";

export function restartContinuationBlocked(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runtimeRequests" | "providerTurns" | "turnItems"
  >,
  source: OrchestrationV2Run,
  now: DateTime.Utc,
  settled: boolean,
): boolean {
  const { thread } = projection;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
  )
    return true;
  const turn = latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId);
  if (
    !settled &&
    turn !== undefined &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  )
    return true;
  const waitingRequest = projection.runtimeRequests.some(
    (request) =>
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.responseCapability.type !== "message" &&
      (request.status === "pending" ||
        ((request.status === "expired" || request.status === "cancelled") &&
          request.responseCapability.type === "not_resumable" &&
          turn !== undefined &&
          turn.id === request.providerTurnId)),
  );
  if (waitingRequest) return true;
  return projection.turnItems.some(
    (item) =>
      item.type === "secret_request" &&
      item.runId === source.id &&
      (item.secretStatus === "pending" ||
        (item.secretStatus === "cancelled" &&
          item.completedAt !== null &&
          source.completedAt !== null &&
          DateTime.Equivalence(item.completedAt, source.completedAt))),
  );
}

// The worker can queue a continuation before a user changes the thread. Both the worker
// and command admission must apply these checks to the projection they actually read.
export function restartContinuationSource(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "runtimeRequests" | "providerTurns" | "turnItems"
  >,
  sourceRunId: RunId,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const source = projection.runs.find((run) => run.id === sourceRunId);
  if (
    !source ||
    projection.thread.providerInstanceId !== source.providerInstanceId ||
    !(
      isRestartContinuationSource(source, projection.providerTurns) ||
      continuationFailedBeforePrompt(source, projection.providerTurns)
    ) ||
    restartContinuationBlocked(
      projection,
      source,
      now,
      isRestartNoteSource(source, projection.providerTurns),
    ) ||
    projection.runs.some(
      (run) =>
        run.id !== source.id &&
        run.status !== "queued" &&
        !cancelledBeforeStart(run) &&
        runRanAfter(run, source),
    )
  )
    return undefined;
  return source;
}

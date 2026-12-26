import {
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type RunId,
} from "@liverary/contracts";
import { runRanAfter } from "@liverary/shared/orchestrationV2ThreadError";
import type * as DateTime from "effect/DateTime";
import {
  cancelledBeforeStart,
  continuationFailedBeforePrompt,
  isRestartContinuationSource,
  isRestartNoteSource,
  restartContinuationBlockReason,
} from "./RestartBackgroundNote.ts";

export function restartContinuationBlocked(
  ...args: Parameters<typeof restartContinuationBlockReason>
) {
  return restartContinuationBlockReason(...args) !== undefined;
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

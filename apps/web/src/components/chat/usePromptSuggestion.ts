import type { EnvironmentId, RunId } from "@liverary/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@liverary/contracts/orchestrationV2";
import { useSyncExternalStore } from "react";
import type { Thread } from "../../types";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import type { ThreadId } from "@liverary/contracts";
import { announcedRun } from "@liverary/client-runtime/state/thread-activity-announcement";

// Dismissed suggestions, keyed by environment and run, shared by every mounted composer and kept
// across remounts. Run ids derive from thread ids, which can repeat across environments.
const dismissedKeys = new Set<string>();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

/**
 * The suggestion while the run that produced it is the thread's latest completed run. A message
 * promoted to Steer leaves its queued run cancelled before it started, still the latest run, so
 * the comparison skips to the last run that ran. Detail can lag the shell, so it skips only once
 * the runs include that cancelled run.
 */
export function promptSuggestionRunId(
  latestRun: Thread["latestRun"],
  runs: ReadonlyArray<OrchestrationV2Run>,
): RunId | null {
  const run = announcedRun(latestRun ?? null, runs);
  const skippedUnseenRun =
    latestRun != null &&
    run?.runId !== latestRun.runId &&
    !runs.some(
      (candidate) =>
        candidate.id === latestRun.runId &&
        candidate.status === "cancelled" &&
        candidate.startedAt === null,
    );
  return !skippedUnseenRun && run?.status === "completed" ? run.runId : null;
}

/**
 * The suggestion to insert when Tab or the hint accepts it. The hint unmounts a render after
 * typing starts, so a late accept must not prepend the suggestion to a draft that has text.
 */
export function promptSuggestionToAccept(suggestion: string | null, draft: string): string | null {
  return draft.length === 0 ? suggestion : null;
}

/**
 * The provider's predicted next prompt, while the run that produced it is the thread's latest
 * completed run and Escape has not dismissed it.
 */
export function usePromptSuggestion(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
  runId: RunId | null,
): { readonly suggestion: string | null; readonly dismiss: () => void } {
  const { data } = useEnvironmentQuery(
    // A local draft has no run, and so no suggestion, until its first send.
    threadId !== null && runId !== null
      ? orchestrationEnvironment.v2.promptSuggestion({
          environmentId,
          input: { threadId },
        })
      : null,
  );
  const key = runId !== null && data?.runId === runId ? dismissKey(environmentId, runId) : null;
  const dismissed = useSyncExternalStore(
    subscribeDismissed,
    () => key !== null && dismissedKeys.has(key),
  );
  return {
    suggestion: key !== null && !dismissed ? (data?.text ?? null) : null,
    dismiss: () => {
      if (key === null || dismissedKeys.has(key)) return;
      dismissedKeys.add(key);
      for (const listener of listeners) listener();
    },
  };
}

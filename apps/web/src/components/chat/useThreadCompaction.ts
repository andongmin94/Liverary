import type { ThreadOutline } from "@liverary/client-runtime/state/shell";
import type { EnvironmentId, ServerProvider, ServerSettings } from "@liverary/contracts";
import type { ThreadStructure } from "@liverary/client-runtime/state/shell";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  resolveResumeCompaction,
} from "@liverary/client-runtime/state/context-window";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cancelHeldComposerSend } from "./preparingComposerImages";

export function useThreadCompaction({
  environmentId,
  routeThreadKey,
  composerDraftTargetKey,
  projection,
  nodes,
  visibleTurnItems,
  provider,
  settings,
  allowResume,
  nowMinute,
}: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadKey: string;
  readonly composerDraftTargetKey: string;
  readonly projection: ThreadOutline | null;
  readonly nodes: ThreadStructure["nodes"];
  readonly visibleTurnItems: ThreadStructure["visibleTurnItems"];
  readonly provider: ServerProvider | null;
  readonly settings: ServerSettings;
  readonly allowResume: boolean;
  readonly nowMinute: string;
}) {
  const activeProviderThread = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const usage = latestProviderTurnTokenUsage(
    projection ? keptProviderTurns(projection) : [],
    projection,
    activeProviderThread,
  );
  const activeContextWindow = deriveLatestContextWindowSnapshot(
    visibleTurnItems,
    usage,
    activeProviderThread,
  );
  const [dismissed, setDismissed] = useLocalStorage(
    `liverary:resume-compaction-dismissed:${environmentId}:${provider?.instanceId ?? "claudeAgent"}`,
    false,
    Schema.Boolean,
  );
  const resume = resolveResumeCompaction({
    projection: projection ? { ...projection, nodes } : null,
    provider,
    contextWindow: activeContextWindow,
    promptCacheTtlMs: usage?.promptCacheTtlMs,
    settings,
    allowed: allowResume && !dismissed,
    now: `${nowMinute}:00.000Z`,
  });
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- persist the native Claude prompt's answer for this instance
  useEffect(() => {
    if (resume.dismissed && !dismissed) setDismissed(true);
  }, [resume.dismissed, dismissed, setDismissed]);

  const [fullHistoryThreadKeys, setFullHistoryThreadKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const keepFullHistory = fullHistoryThreadKeys.has(routeThreadKey);
  const setKeepFullHistory = (threadKey: string, keep: boolean) => {
    setFullHistoryThreadKeys((current) => {
      if (current.has(threadKey) === keep) return current;
      const next = new Set(current);
      if (keep) next.add(threadKey);
      else next.delete(threadKey);
      return next;
    });
  };
  const toggleKeepFullHistory = () => {
    cancelHeldComposerSend(composerDraftTargetKey);
    setKeepFullHistory(routeThreadKey, !keepFullHistory);
  };
  const toggleKeepFullHistoryStable = useStableCallback(toggleKeepFullHistory);
  return {
    activeContextWindow,
    resumeCompactionTokens: resume.tokens,
    keepFullHistory,
    setKeepFullHistory,
    toggleKeepFullHistoryStable,
  };
}

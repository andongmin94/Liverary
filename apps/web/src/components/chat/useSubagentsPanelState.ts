import type { ThreadId } from "@liverary/contracts";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
} from "@liverary/client-runtime/state/shell";
import {
  filterNonRolledBackSubagentShells,
  hasAnyThreadSubagents,
  partitionProjectionSubagents,
} from "@liverary/client-runtime/state/thread-subagents";
import {
  deriveProactiveSubagentsKey,
  hasActiveFamilySubagents,
} from "./threadSubagentsPanel.logic";
import { subagentRequest } from "@liverary/client-runtime/state/threads";
import { type ScopedThreadRef } from "@liverary/contracts";
import { useDescendantSubagentShells, useReopenedRemoteTasks } from "../../state/entities";

export function useSubagentsPanelState({
  activeThreadRef,
  activeThreadShell,
  serverProjection,
  embedded,
}: {
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly activeThreadShell: EnvironmentThreadShell | null;
  readonly serverProjection: EnvironmentThreadStructure["projection"] | null;
  readonly embedded: boolean;
}) {
  const isServerThread = activeThreadShell !== null;
  const activeThreadId = activeThreadRef?.threadId ?? null;
  const { eligible: projectedSubagents, rolledBackOnlyChildThreadIds } =
    partitionProjectionSubagents(serverProjection);
  const pendingSubagentTasks = (activeThreadShell?.pendingBackgroundTasks ?? []).flatMap((task) =>
    task.kind === "subagent" ? [task] : [],
  );
  const subagentsOwnerRef = isServerThread && !embedded ? activeThreadRef : null;
  const rawChildSubagentShells = useDescendantSubagentShells(subagentsOwnerRef);
  const childSubagentShells = filterNonRolledBackSubagentShells(
    rawChildSubagentShells,
    rolledBackOnlyChildThreadIds,
  );
  const reopenedRemoteTasks = useReopenedRemoteTasks(subagentsOwnerRef);
  const hasActiveSubagents = hasActiveFamilySubagents({
    projectedSubagents,
    pendingSubagentTasks,
    runningSubagentCount: activeThreadShell?.runningSubagentCount ?? 0,
    childSubagentShells,
    reopenedRemoteTaskIds: reopenedRemoteTasks,
  });
  const subagentsSurfaceAvailable =
    isServerThread &&
    activeThreadId !== null &&
    (pendingSubagentTasks.length > 0 ||
      (activeThreadShell?.runningSubagentCount ?? 0) > 0 ||
      hasAnyThreadSubagents({
        currentThreadId: activeThreadId,
        projection: serverProjection,
        shells: childSubagentShells,
      }));
  const requests = new Map<ThreadId, "approval" | "user_input">();
  for (const shell of childSubagentShells) {
    const request = subagentRequest(shell);
    if (request) requests.set(shell.id, request);
  }
  const subagentRequests = requests.size > 0 ? requests : undefined;
  const childSubagentPendingRequest = [...requests.values()].includes("approval")
    ? ("approval" as const)
    : subagentRequests
      ? ("user_input" as const)
      : null;
  const subagentsTabStatus =
    childSubagentPendingRequest ?? (hasActiveSubagents ? ("running" as const) : null);
  const proactiveSubagents =
    isServerThread && !embedded
      ? deriveProactiveSubagentsKey({
          subagents: projectedSubagents,
          childSubagentShells,
          reopenedRemoteTaskIds: reopenedRemoteTasks,
        })
      : { key: null, activeKey: null };
  return {
    subagentRequests,
    subagentsSurfaceAvailable,
    subagentsTabStatus,
    hasActiveSubagents,
    proactiveSubagents,
  };
}

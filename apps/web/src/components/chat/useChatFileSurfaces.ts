import type { ScopedThreadRef } from "@liverary/contracts/environment";
import { useEffect, useState } from "react";
import { useRightPanelStore } from "../../rightPanelStore";
import { useEnvironmentShellHasSnapshot } from "../../state/shell";
import { makeFilePendingChangeHandler } from "../ChatView.logic";

const EMPTY_PENDING_FILE_SURFACE_IDS: ReadonlySet<string> = new Set();

export function useChatFileSurfaces(
  activeThreadRef: ScopedThreadRef | null,
  activeProjectKey: string | null,
) {
  const activeEnvironmentBootstrapComplete = useEnvironmentShellHasSnapshot(
    activeThreadRef?.environmentId ?? null,
  );
  const [pendingFileSurfaceIdsByProject, setPendingFileSurfaceIdsByProject] = useState<
    ReadonlyMap<string, ReadonlySet<string>>
  >(() => new Map());
  const pendingFileSurfaceIds = activeProjectKey
    ? (pendingFileSurfaceIdsByProject.get(activeProjectKey) ?? EMPTY_PENDING_FILE_SURFACE_IDS)
    : EMPTY_PENDING_FILE_SURFACE_IDS;
  const handleFilePendingChange = makeFilePendingChangeHandler(
    activeProjectKey,
    setPendingFileSurfaceIdsByProject,
  );

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- drops file surfaces from the right panel store once bootstrap shows the thread has no workspace
  useEffect(() => {
    if (!activeThreadRef || !activeEnvironmentBootstrapComplete) return;
    useRightPanelStore.getState().reconcileFileSurfaces(activeThreadRef, activeProjectKey !== null);
  }, [activeEnvironmentBootstrapComplete, activeProjectKey, activeThreadRef]);
  return { pendingFileSurfaceIds, handleFilePendingChange };
}

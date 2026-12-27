import { type ThreadStructure } from "@liverary/client-runtime/state/shell";
import { presentThreadShellFromProjection } from "../ChatView.logic";
import { resolveThreadSyncPhase } from "@liverary/client-runtime/state/threads";
import type { ScopedThreadRef } from "@liverary/contracts/environment";
import {
  runStateSelector,
  selectPendingBackgroundTasks,
  selectPendingRequests,
  selectRowCounts,
} from "./threadSelections";
import { shellPendingBackgroundTasks } from "@liverary/client-runtime/state/thread-execution";
import { useAtomValue } from "@effect/atom-react";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import {
  resolveThreadDetailRef,
  useThreadOutline,
  useThreadStructureValue,
  useQuietThreadProjection,
  useThreadUpdatedAt,
  useThreadLastVisitedAt,
  useThreadError,
  useThreadStatus,
  useQuietThreadShell,
} from "../../state/entities";

const EMPTY_TURN_ITEMS: ThreadStructure["turnItems"] = [];

export function useChatThreadState(routeThreadRef: ScopedThreadRef, waitForShell: boolean) {
  const { environmentId, threadId } = routeThreadRef;
  const serverThreadShell = useQuietThreadShell(routeThreadRef);
  const routeThreadDetailRef = resolveThreadDetailRef(routeThreadRef, {
    shellExists: serverThreadShell !== null,
    waitForShell,
  });
  const serverProjection = useThreadOutline(routeThreadDetailRef)?.projection ?? null;
  // Only the shell-less fallback needs these; with a shell, the shell carries them.
  const fallbackDetailRef = serverThreadShell === null ? routeThreadDetailRef : null;
  const fallbackUpdatedAt = useThreadUpdatedAt(fallbackDetailRef);
  const fallbackLastVisitedAt = useThreadLastVisitedAt(fallbackDetailRef);
  const hasServerThread =
    serverThreadShell !== null || (serverProjection !== null && fallbackUpdatedAt !== null);
  const activityProviders = useAtomValue(providersIgnoringCheckedAtAtom(environmentId));
  const serverRunState = useThreadStructureValue(
    routeThreadDetailRef,
    runStateSelector(hasServerThread ? activityProviders : undefined),
  );
  const fallbackRowCounts = useThreadStructureValue(fallbackDetailRef, selectRowCounts);
  const serverThread =
    serverThreadShell !== null ||
    serverProjection === null ||
    fallbackUpdatedAt === null ||
    serverRunState === null ||
    fallbackRowCounts === null
      ? serverThreadShell
      : presentThreadShellFromProjection(environmentId, threadId, serverProjection, {
          updatedAt: fallbackUpdatedAt,
          lastVisitedAt: fallbackLastVisitedAt,
          latestRun: serverRunState.latestRun,
          runtime: serverRunState.runtime,
          ...fallbackRowCounts,
        });
  const serverPendingRequests = useThreadStructureValue(
    routeThreadDetailRef,
    selectPendingRequests,
  );

  const threadStatus = useThreadStatus(routeThreadDetailRef);
  const threadSyncError = useThreadError(routeThreadDetailRef);
  const threadSyncPhase = resolveThreadSyncPhase({
    detailExists: serverProjection !== null,
    shellExists: serverThread !== null,
    status: threadStatus,
    hasError: threadSyncError !== null,
  });

  const shellBackgroundTasks = shellPendingBackgroundTasks(serverThreadShell);
  const projectedBackgroundTasks = useThreadStructureValue(
    shellBackgroundTasks === null ? routeThreadDetailRef : null,
    selectPendingBackgroundTasks,
  );
  const pendingBackgroundTasks = shellBackgroundTasks ?? projectedBackgroundTasks;
  // The background work line shows each task's own item, so it follows the items while it shows.
  const backgroundWorkTurnItems =
    useQuietThreadProjection(pendingBackgroundTasks.length > 0 ? routeThreadDetailRef : null)
      ?.projection.turnItems ?? EMPTY_TURN_ITEMS;

  return {
    routeThreadDetailRef,
    serverThreadShell,
    serverProjection,
    serverRunState,
    serverThread,
    serverPendingRequests,
    threadStatus,
    threadSyncPhase,
    threadSyncError,
    pendingBackgroundTasks,
    backgroundWorkTurnItems,
  };
}

import { type EnvironmentId, type ScopedThreadRef, type ThreadId } from "@liverary/contracts";
import { scopedThreadKey, scopeThreadRef } from "@liverary/client-runtime/environment";
import { useState } from "react";
import type { DraftId } from "../../composerDraftStore";
import {
  getThreadErrorBannerKey,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";
import {
  type LocalThreadErrorEntry,
  makeThreadErrorSetter,
  resolveThreadErrorBanner,
} from "../ChatView.logic";

export function useChatThreadErrors({
  routeThreadRef,
  draftId,
  serverThread,
  serverRuntime,
}: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly draftId: DraftId | null;
  readonly serverThread: { readonly id: ThreadId; readonly environmentId: EnvironmentId } | null;
  readonly serverRuntime: {
    readonly lastError?: string | null;
    readonly lastErrorSource?: string | null;
  } | null;
}) {
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const isServerThread = serverThread !== null;
  const [localDraftErrorsByDraftId, setLocalDraftErrorsByDraftId] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const [localServerErrorsByThreadKey, setLocalServerErrorsByThreadKey] = useState<
    Record<string, LocalThreadErrorEntry>
  >({});
  const localDraftError = serverThread
    ? null
    : ((draftId ? localDraftErrorsByDraftId[draftId]?.message : null) ?? null);
  const localServerError = localServerErrorsByThreadKey[routeThreadKey]?.message ?? null;
  const promotedDraftError =
    serverThread && draftId ? localDraftErrorsByDraftId[draftId] : undefined;
  if (promotedDraftError !== undefined && draftId) {
    const remainingDraftErrors = { ...localDraftErrorsByDraftId };
    delete remainingDraftErrors[draftId];
    setLocalDraftErrorsByDraftId(remainingDraftErrors);
    const currentEntry = localServerErrorsByThreadKey[routeThreadKey];
    if (
      currentEntry === undefined ||
      (currentEntry.at <= promotedDraftError.at &&
        currentEntry.message !== promotedDraftError.message)
    ) {
      setLocalServerErrorsByThreadKey({
        ...localServerErrorsByThreadKey,
        [routeThreadKey]: promotedDraftError,
      });
    }
  }
  const { threadError, sessionDismissal: threadErrorSessionDismissal } = resolveThreadErrorBanner({
    isServerThread,
    localServerError,
    localDraftError,
    runtimeError: serverRuntime?.lastError ?? null,
    runtimeErrorSource: serverRuntime?.lastErrorSource ?? null,
  });
  const threadErrorBannerKey =
    threadErrorSessionDismissal === null
      ? null
      : getThreadErrorBannerKey(
          routeThreadKey,
          threadErrorSessionDismissal.error,
          threadErrorSessionDismissal.source,
        );
  const visibleThreadError = shouldShowThreadErrorBanner(
    routeThreadKey,
    threadError,
    isThreadErrorBannerDismissedForSession(threadErrorBannerKey),
  )
    ? threadError
    : null;
  const [, setThreadErrorBannerDismissTick] = useState(0);
  const threadErrorIsServerRuntimeError =
    localServerError === null && visibleThreadError === serverRuntime?.lastError;
  const setThreadError = makeThreadErrorSetter({
    routeThreadRef,
    routeThreadKey,
    draftId,
    serverThreadRef: serverThread
      ? scopeThreadRef(serverThread.environmentId, serverThread.id)
      : null,
    setLocalServerErrorsByThreadKey,
    setLocalDraftErrorsByDraftId,
  });
  return {
    threadError,
    threadErrorBannerKey,
    visibleThreadError,
    setThreadErrorBannerDismissTick,
    threadErrorIsServerRuntimeError,
    setThreadError,
  };
}

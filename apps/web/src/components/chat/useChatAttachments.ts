import { isSameFileDropTarget } from "../../sidebarPendingFileDropStore";
import { scopedThreadKey } from "@liverary/client-runtime/environment";
import { thrownErrorMessage } from "@liverary/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type ChatFileAttachment,
  type ScopedThreadRef,
} from "@liverary/contracts";
import { useGT, useMessages, msg } from "gt-react";
import { useEffect, useState, type RefObject } from "react";
import type { ComposerThreadTarget, DraftId } from "../../composerDraftStore";
import type { ChatComposerHandle, ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useRightPanelStore } from "../../rightPanelStore";
import { useSidebarPendingFileDropStore } from "../../sidebarPendingFileDropStore";
import { assetEnvironment } from "../../state/assets";
import { readEnvironmentScope, readPreparedConnection } from "../../state/session";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { resolveFileAttachmentUrl } from "../ChatView.logic";
import { toastManager } from "../ui/toast";
import { openExpandedImagePreview } from "./ExpandedImageDialog";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { invalidatePendingSubmit } from "./preparingComposerImages";
import { pendingDraftWork } from "./pendingDraftWork";
import { makeWorkspaceFileDropHandlers } from "./workspaceFileDrop";

interface ChatAttachmentInput {
  readonly routeThreadRef: ScopedThreadRef;
  readonly currentRouteThreadKeyRef: RefObject<string | null>;
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly composerRef: ComposerHandleRef;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly draftId: DraftId | null;
  readonly allowUploads: boolean;
}

function useWorkspaceFileDrops({
  routeThreadRef,
  activeThreadRef,
  composerRef,
  composerDraftTarget,
  draftId,
}: ChatAttachmentInput) {
  const view = useOwnerWindow();
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const [isWorkspaceFileDragActive, setIsWorkspaceFileDragActive] = useState(false);
  const workspaceFileDragRouteKey = `${routeThreadKey}:${draftId ?? ""}`;
  const [workspaceFileDragRoute, setWorkspaceFileDragRoute] = useState(workspaceFileDragRouteKey);
  if (workspaceFileDragRoute !== workspaceFileDragRouteKey) {
    setWorkspaceFileDragRoute(workspaceFileDragRouteKey);
    setIsWorkspaceFileDragActive(false);
  }

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- window dragend listener that clears the workspace file drag state
  useEffect(() => {
    if (!isWorkspaceFileDragActive) return;
    const clearWorkspaceFileDrag = () => setIsWorkspaceFileDragActive(false);
    view.addEventListener("dragend", clearWorkspaceFileDrag);
    return () => view.removeEventListener("dragend", clearWorkspaceFileDrag);
  }, [isWorkspaceFileDragActive, view]);

  const pendingSidebarFileDrops = useSidebarPendingFileDropStore((state) => state.pending);
  const consumePendingFileDrop = useSidebarPendingFileDropStore(
    (state) => state.consumePendingFileDrop,
  );
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- hands pending sidebar file drops to the composer's imperative API once it mounts
  useEffect(() => {
    if (pendingSidebarFileDrops.length === 0) return;
    if (
      !pendingSidebarFileDrops.some((drop) =>
        isSameFileDropTarget(composerDraftTarget, drop.target),
      )
    ) {
      return;
    }
    if (!activeThreadRef) return;
    const consume = () => {
      const composer = composerRef.current;
      if (!composer) return;
      const files = consumePendingFileDrop(composerDraftTarget);
      if (files !== null) composer.addDroppedFiles(files);
    };
    if (composerRef.current) {
      consume();
      return;
    }
    const frame = window.requestAnimationFrame(consume);
    return () => window.cancelAnimationFrame(frame);
  }, [
    activeThreadRef,
    composerDraftTarget,
    composerRef,
    consumePendingFileDrop,
    pendingSidebarFileDrops,
  ]);

  const addDroppedFilesToComposer = useStableCallback(
    (files: Parameters<ChatComposerHandle["addDroppedFiles"]>[0]) =>
      composerRef.current?.addDroppedFiles(files),
  );
  const addDroppedFoldersToComposer = useStableCallback(
    (folders: Parameters<ChatComposerHandle["addDroppedFolders"]>[0]) =>
      composerRef.current?.addDroppedFolders(folders),
  );
  const handleUnreadyDroppedImagesStable = useStableCallback(() => {
    toastManager.add({
      type: "error",
      title: m(msg("The pasted image has not finished copying. Paste again in a moment.")),
    });
  });
  const workspaceFileDropHandlers = makeWorkspaceFileDropHandlers({
    setDragActive: setIsWorkspaceFileDragActive,
    addFiles: addDroppedFilesToComposer,
    addFolders: addDroppedFoldersToComposer,
    onUnreadyImages: handleUnreadyDroppedImagesStable,
  });
  return { workspaceFileDropHandlers, isWorkspaceFileDragActive };
}

export function useChatAttachments(input: ChatAttachmentInput) {
  const { activeThreadRef, composerRef, currentRouteThreadKeyRef, routeThreadRef, allowUploads } =
    input;
  const { environmentId } = routeThreadRef;
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  const messages = useMessages();
  const gt = useGT();
  const { workspaceFileDropHandlers, isWorkspaceFileDragActive } = useWorkspaceFileDrops(input);
  const createAttachmentAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const downloadFileAttachment = async (attachment: ChatFileAttachment) => {
    const connection = readPreparedConnection(environmentId);
    if (!connection) {
      toastManager.add({ type: "error", title: gt`The environment is not connected.` });
      return;
    }

    try {
      const url = await resolveFileAttachmentUrl({
        attachment,
        environmentId,
        httpBaseUrl: connection.httpBaseUrl,
        createAssetUrl: createAttachmentAssetUrl,
      });
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = attachment.name;
      anchor.click();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt`Could not download ${{ name: attachment.name }}`,
        description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
      });
    }
  };
  const downloadFileAttachmentStable = useStableCallback(downloadFileAttachment);
  const openFileAttachmentStable = useStableCallback((attachment: ChatFileAttachment) => {
    if (activeThreadRef) useRightPanelStore.getState().openAttachment(activeThreadRef, attachment);
  });
  const onExpandTimelineImage = (preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview, true);
  };
  const onExpandTimelineImageStable = useStableCallback(onExpandTimelineImage);
  const onExpandDraftImage = useStableCallback((preview: ExpandedImagePreview) => {
    openExpandedImagePreview(routeThreadKey, preview);
  });
  const canAttachPreviewFile = allowUploads && activeThreadRef !== null;
  const onAttachPreviewFile = useStableCallback(async (readFile: () => Promise<File>) => {
    const composer = composerRef.current;
    if (!canAttachPreviewFile || !composer?.acceptsNewAttachments) return;
    const draftKey = composer.getAttachmentTargetKey();
    // Claims the clicked draft so it cannot be sent or stashed while the file is read.
    pendingDraftWork.begin(draftKey);
    let staged = false;
    const attach = async () => {
      const file = await readFile();
      if (
        currentRouteThreadKeyRef.current !== routeThreadKey ||
        composerRef.current?.getAttachmentTargetKey() !== draftKey ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      )
        return;
      const staging = composerRef.current?.attachFilesToThread(routeThreadRef, [file], {
        focus: false,
        reservedDraftKey: draftKey,
      });
      if (staging) {
        staged = await staging;
        return;
      }
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The chat isn't ready to accept input right now.`,
      });
    };
    // A .finally() call, since the React Compiler cannot compile try/finally.
    await attach()
      .catch((error: unknown) => {
        if (
          currentRouteThreadKeyRef.current !== routeThreadKey ||
          composerRef.current?.getAttachmentTargetKey() !== draftKey
        )
          return;
        toastManager.add({
          type: "error",
          title: gt`Unable to add to chat`,
          description: thrownErrorMessage(error, messages) ?? gt`The attachment is unavailable.`,
        });
      })
      .finally(() => {
        if (!staged) invalidatePendingSubmit(draftKey);
        pendingDraftWork.end(draftKey);
      });
  });
  return {
    downloadFileAttachmentStable,
    openFileAttachmentStable,
    onExpandTimelineImageStable,
    onExpandDraftImage,
    onAttachPreviewFile: canAttachPreviewFile ? onAttachPreviewFile : undefined,
    isWorkspaceFileDragActive,
    workspaceFileDropHandlers,
  };
}

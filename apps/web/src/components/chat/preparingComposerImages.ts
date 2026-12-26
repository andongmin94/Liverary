import {
  NO_PREPARING_IMAGES,
  type PreparingComposerImage,
  usePreparingComposerImageStore,
  movedImageThreads,
  usePreparingComposerImages,
  getPreparingComposerImages,
  countPreparingComposerImages,
  cancelGenerations,
  type HeldComposerSendResult,
  heldSends,
  invalidatePendingSubmit,
} from "./preparingImageStore";
import { useEffect, useRef } from "react";
import { create } from "zustand";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  composerDraftContentChanged,
  composerSendSettingsChanged,
  sameDraftWorkspace,
} from "../../lib/composerDraftChanges";
export function addPreparingComposerImages(
  targetKey: string,
  images: ReadonlyArray<PreparingComposerImage>,
): void {
  if (images.length > 0) {
    heldSends.get(targetKey)?.({ status: "cancelled" });
  }
  usePreparingComposerImageStore.setState((state) => ({
    byTargetKey: {
      ...state.byTargetKey,
      [targetKey]: [...(state.byTargetKey[targetKey] ?? NO_PREPARING_IMAGES), ...images],
    },
  }));
}

export function isPreparingComposerImage(targetKey: string, imageId: string): boolean {
  return (
    usePreparingComposerImageStore
      .getState()
      .byTargetKey[targetKey]?.some((image) => image.id === imageId) ?? false
  );
}

/** Removes matching images, or all for the target, and returns the ids that were still preparing. */
export function removePreparingComposerImages(
  targetKey: string,
  imageIds: ReadonlySet<string>,
  options?: { readonly cancelSubmission?: boolean },
): ReadonlySet<string> {
  const current =
    usePreparingComposerImageStore.getState().byTargetKey[targetKey] ?? NO_PREPARING_IMAGES;
  const removed = new Set(
    current
      .filter((image) => imageIds === undefined || imageIds.has(image.id))
      .map((image) => image.id),
  );
  if (removed.size === 0) return removed;
  for (const image of current) if (removed.has(image.id)) movedImageThreads.delete(image);
  if (options?.cancelSubmission) invalidatePendingSubmit(targetKey);
  usePreparingComposerImageStore.setState((state) => {
    const remaining = (state.byTargetKey[targetKey] ?? NO_PREPARING_IMAGES).filter(
      (image) => !removed.has(image.id),
    );
    const byTargetKey = { ...state.byTargetKey };
    if (remaining.length > 0) {
      byTargetKey[targetKey] = remaining;
    } else {
      delete byTargetKey[targetKey];
    }
    return { byTargetKey };
  });
  return removed;
}

const useHeldSendStore = create<{ readonly targetKeys: Readonly<Record<string, true>> }>(() => ({
  targetKeys: {},
}));
let preparedImagesJoiningDraft = false;

/** Whether a send from the target's draft is waiting on its images to finish preparing. */
export function useComposerSendHeld(targetKey: string): boolean {
  return useHeldSendStore((state) => state.targetKeys[targetKey] === true);
}

export function cancelHeldComposerSend(targetKey: string): void {
  heldSends.get(targetKey)?.({ status: "cancelled" });
}

/** Inserts finished images into the draft without counting as an edit to a held send. */
export function joinPreparedImagesToDraft<T>(insert: () => T): T {
  preparedImagesJoiningDraft = true;
  try {
    return insert();
  } finally {
    preparedImagesJoiningDraft = false;
  }
}

/** Watches for edits and attachment invalidation while a send waits for routing. */
export function watchComposerSendEdits(
  draftTarget: ComposerThreadTarget,
): () => "ready" | "edited" | "attachments-cancelled" {
  const targetKey = composerTargetKey(draftTarget);
  const submittedImages = new Set(getPreparingComposerImages(targetKey));
  const cancelGeneration = cancelGenerations.get(targetKey);
  let draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
  let changed = false;
  const stopWatchingDraft = useComposerDraftStore.subscribe((state) => {
    const next = state.getComposerDraft(draftTarget);
    if (!preparedImagesJoiningDraft) {
      changed ||=
        composerSendSettingsChanged(draft, next) ||
        (draft && next
          ? composerDraftContentChanged(draft, next)
          : composerDraftHasUserContent(draft ?? next));
    }
    draft = next;
  });
  const stopWatchingImages = usePreparingComposerImageStore.subscribe(() => {
    if (getPreparingComposerImages(targetKey).some((image) => !submittedImages.has(image))) {
      changed = true;
    }
  });
  return () => {
    stopWatchingDraft();
    stopWatchingImages();
    if (cancelGenerations.get(targetKey) !== cancelGeneration) return "attachments-cancelled";
    return changed ? "edited" : "ready";
  };
}

/**
 * Holds a send made while the draft still has images compressing. Resolves ready once they join
 * the draft, or cancelled if the draft is edited or the send cancelled. Null means nothing needs
 * to wait. Lives outside the composer so leaving the thread still completes the send.
 */
export function holdComposerSend(
  draftTarget: ComposerThreadTarget,
): Promise<HeldComposerSendResult> | null {
  const targetKey = composerTargetKey(draftTarget);
  if (countPreparingComposerImages(targetKey) === 0) return null;
  if (heldSends.has(targetKey)) return Promise.resolve({ status: "cancelled" });
  return new Promise((resolve) => {
    const workspace = useComposerDraftStore.getState().getDraftThread(draftTarget);
    let draft = useComposerDraftStore.getState().getComposerDraft(draftTarget);
    const settle = (result: HeldComposerSendResult) => {
      if (heldSends.get(targetKey) !== settle) return;
      heldSends.delete(targetKey);
      stopWatchingImages();
      stopWatchingDraft();
      useHeldSendStore.setState((state) => {
        const targetKeys = { ...state.targetKeys };
        delete targetKeys[targetKey];
        return { targetKeys };
      });
      resolve(result);
    };
    heldSends.set(targetKey, settle);
    const stopWatchingImages = usePreparingComposerImageStore.subscribe((state) => {
      if (state.byTargetKey[targetKey]) return;
      // Let joinPreparedImagesToDraft finish inserting compressed images in this tick first.
      queueMicrotask(() => settle({ status: "ready" }));
    });
    const stopWatchingDraft = useComposerDraftStore.subscribe((state) => {
      const next = state.getComposerDraft(draftTarget);
      if (
        (workspace && !sameDraftWorkspace(workspace, state.getDraftThread(draftTarget))) ||
        (!preparedImagesJoiningDraft &&
          (composerDraftContentChanged(draft, next) || composerSendSettingsChanged(draft, next)))
      ) {
        settle({ status: "cancelled" });
      }
      draft = next;
    });
    useHeldSendStore.setState((state) => ({
      targetKeys: { ...state.targetKeys, [targetKey]: true },
    }));
  });
}

/** Drops every image still preparing for the target, so its compression result is discarded. */
export function cancelPreparingComposerImages(targetKey: string): void {
  invalidatePendingSubmit(targetKey);
  if (!usePreparingComposerImageStore.getState().byTargetKey[targetKey]) return;
  usePreparingComposerImageStore.setState((state) => {
    const byTargetKey = { ...state.byTargetKey };
    delete byTargetKey[targetKey];
    return { byTargetKey };
  });
}

/**
 * Holds a send made while the target still has images compressing, and runs it once they finish,
 * so the turn includes them. Returns false when nothing is compressing and the caller should send.
 * The held send drops when `revision` (the content it would carry) changes, or when an attachment
 * is added or a ready one removed; `attachmentIds` are the draft's own attachments.
 */
export function useSubmitAfterPreparingImages(
  targetKey: string,
  blocked: boolean,
  revision: string,
  attachmentIds: ReadonlyArray<string>,
) {
  const preparing = usePreparingComposerImages(targetKey);
  const pendingRef = useRef<{
    readonly targetKey: string;
    readonly cancelGeneration: number;
    readonly revision: string;
    readonly readyAttachmentIds: Set<string>;
    readonly attachmentIds: ReadonlySet<string>;
    readonly submit: () => void;
  } | null>(null);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- sends only after the render where the compressed images joined the draft
  useEffect(() => {
    const pending = pendingRef.current;
    if (!pending) return;
    const current = new Set([...attachmentIds, ...preparing.map((image) => image.id)]);
    if (
      pending.targetKey !== targetKey ||
      pending.revision !== revision ||
      pending.cancelGeneration !== (cancelGenerations.get(targetKey) ?? 0) ||
      [...current].some((id) => !pending.attachmentIds.has(id)) ||
      [...pending.readyAttachmentIds].some((id) => !current.has(id))
    ) {
      pendingRef.current = null;
      return;
    }
    // An image that joins the draft while the send waits counts as ready, so removing it drops it.
    for (const id of attachmentIds) pending.readyAttachmentIds.add(id);
    if (preparing.length > 0 || blocked) return;
    pendingRef.current = null;
    // After the composer's later effects have synced its draft refs to this render.
    queueMicrotask(pending.submit);
  }, [preparing, targetKey, blocked, revision, attachmentIds]);
  return useStableCallback((submit: () => void) => {
    const preparingNow = getPreparingComposerImages(targetKey);
    if (preparingNow.length === 0) return false;
    pendingRef.current = {
      targetKey,
      cancelGeneration: cancelGenerations.get(targetKey) ?? 0,
      revision,
      readyAttachmentIds: new Set(attachmentIds),
      attachmentIds: new Set([...attachmentIds, ...preparingNow.map((image) => image.id)]),
      submit,
    };
    return true;
  });
}

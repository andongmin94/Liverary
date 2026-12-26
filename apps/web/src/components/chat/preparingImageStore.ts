import type { AttachmentAddition } from "@liverary/client-runtime/state/attachments";
import { scopedThreadKey } from "@liverary/client-runtime/environment";
import type { ScopedThreadRef } from "@liverary/contracts/environment";
import { create } from "zustand";
import type { ComposerThreadTarget } from "../../composerDraftStore";
export interface PreparingComposerImage {
  readonly id: string;
  readonly name: string;
  /** The uncompressed source, thumbnailed so the placeholder shows the image itself. */
  readonly file: File;
  /** Looks like an image the draft already has: it holds its slot but shows no tile. */
  readonly hidden: boolean;
  /** Places its tile where the finished image will join the draft. */
  readonly addition?: AttachmentAddition;
}

export const NO_PREPARING_IMAGES: ReadonlyArray<PreparingComposerImage> = [];

/**
 * Images accepted into a draft but still being compressed, keyed by attachment target. Large
 * screenshots take a noticeable moment to re-encode, so the strip shows these right away and
 * they hold their attachment slots until the real image joins the draft.
 */
export const usePreparingComposerImageStore = create<{
  readonly byTargetKey: Readonly<Record<string, ReadonlyArray<PreparingComposerImage>>>;
}>(() => ({ byTargetKey: {} }));

export const movedImageThreads = new WeakMap<PreparingComposerImage, ComposerThreadTarget>();

export function movedPreparingImageThread(image: PreparingComposerImage) {
  return movedImageThreads.get(image);
}

/** Carries the live tiles to the thread, where they can still be removed or awaited. */
export function movePreparingComposerImagesToThread(
  sourceKey: string,
  thread: ComposerThreadTarget,
): void {
  const images = getPreparingComposerImages(sourceKey);
  if (images.length === 0) return;
  const threadKey = typeof thread === "string" ? thread.trim() : scopedThreadKey(thread);
  for (const image of images) movedImageThreads.set(image, thread);
  invalidatePendingSubmit(sourceKey);
  heldSends.get(threadKey)?.({ status: "cancelled" });
  usePreparingComposerImageStore.setState(({ byTargetKey }) => {
    const next = { ...byTargetKey };
    delete next[sourceKey];
    next[threadKey] = [...(next[threadKey] ?? NO_PREPARING_IMAGES), ...images];
    return { byTargetKey: next };
  });
}

/** Returns `ids` still preparing in the thread to `targetKey`, so they finish there again. */
export function returnPreparingComposerImagesFromThread(
  thread: ScopedThreadRef,
  targetKey: string,
  ids: ReadonlySet<string>,
): ReadonlyArray<string> {
  const threadKey = scopedThreadKey(thread);
  const returning = getPreparingComposerImages(threadKey).filter(
    (image) => ids.has(image.id) && movedImageThreads.has(image),
  );
  if (returning.length === 0) return [];
  for (const image of returning) movedImageThreads.delete(image);
  invalidatePendingSubmit(threadKey);
  usePreparingComposerImageStore.setState(({ byTargetKey }) => {
    const next = { ...byTargetKey };
    const remaining = (next[threadKey] ?? NO_PREPARING_IMAGES).filter(
      (image) => !returning.includes(image),
    );
    if (remaining.length > 0) next[threadKey] = remaining;
    else delete next[threadKey];
    next[targetKey] = [...(next[targetKey] ?? NO_PREPARING_IMAGES), ...returning];
    return { byTargetKey: next };
  });
  return returning.map(({ id }) => id);
}

export function usePreparingComposerImages(targetKey: string) {
  return usePreparingComposerImageStore(
    (state) => state.byTargetKey[targetKey] ?? NO_PREPARING_IMAGES,
  );
}

export function getPreparingComposerImages(
  targetKey: string,
): ReadonlyArray<PreparingComposerImage> {
  return usePreparingComposerImageStore.getState().byTargetKey[targetKey] ?? NO_PREPARING_IMAGES;
}

export function countPreparingComposerImages(targetKey: string): number {
  return getPreparingComposerImages(targetKey).length;
}

// Bumped on cancel so a send held for the cancelled images is dropped rather than released.
export const cancelGenerations = new Map<string, number>();

export type HeldComposerSendResult =
  | { readonly status: "ready" }
  | { readonly status: "cancelled" };

export const heldSends = new Map<string, (result: HeldComposerSendResult) => void>();
export function composerAttachmentCancelGeneration(targetKey: string) {
  return cancelGenerations.get(targetKey) ?? 0;
}

export function invalidatePendingSubmit(targetKey: string) {
  cancelGenerations.set(targetKey, composerAttachmentCancelGeneration(targetKey) + 1);
  heldSends.get(targetKey)?.({ status: "cancelled" });
}

import { useEffect } from "react";
import {
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { serializeComposerImages } from "./composerImagePersistence";

export function useComposerImagePersistence(
  target: ComposerThreadTarget,
  images: ReadonlyArray<ComposerImageAttachment>,
) {
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- reads draft images as data URLs and persists them to the draft store, dropping stale results on cleanup
  useEffect(() => {
    const store = useComposerDraftStore.getState();
    const draft = store.getComposerDraft(target);
    if (!draft || draft.images !== images) return;
    if (images.length === 0) {
      store.clearPersistedAttachments(target);
      return;
    }
    let cancelled = false;
    void serializeComposerImages(images, draft.persistedAttachments).then((attachments) => {
      // An edit keeps its image id. The store can change before React cleans up the old read.
      if (cancelled || store.getComposerDraft(target)?.images !== images) return;
      return store.syncPersistedAttachments(target, attachments);
    });
    return () => {
      cancelled = true;
    };
  }, [target, images]);
}

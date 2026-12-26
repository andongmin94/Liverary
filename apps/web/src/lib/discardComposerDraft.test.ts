import { EnvironmentId, ProjectId, ThreadId } from "@liverary/contracts/baseSchemas";
import { scopeProjectRef, scopeThreadRef } from "@liverary/client-runtime/environment";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import {
  composerTargetKey,
  type ComposerImageAttachment,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { countPreparingComposerImages } from "../components/chat/preparingImageStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { releaseDraftAttachments } from "./attachmentUploadQueue";
import { discardComposerDraft, discardComposerDraftContent } from "./discardComposerDraft";

vi.mock("./attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));

const environmentId = EnvironmentId.make("environment-local");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const draftId = DraftId.make("draft-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function undoNotice() {
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) throw new Error("Undo notice is missing");
  return notice;
}

function imagePreview(name = "image.png") {
  const file = new File(["image bytes"], name, { type: "image/png" });
  const previewUrl = URL.createObjectURL(file);
  return {
    image: {
      type: "image",
      id: name,
      name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl,
    } satisfies ComposerImageAttachment,
    [Symbol.dispose]() {
      URL.revokeObjectURL(previewUrl);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("discardComposerDraft", () => {
  it.each([
    { kind: "new-thread", target: draftId },
    { kind: "existing-thread", target: threadRef },
  ])("cancels preparing images in a discarded $kind draft", ({ target }) => {
    const store = useComposerDraftStore.getState();
    if (typeof target === "string") store.setProjectDraftThreadId(projectRef, target);
    store.setPrompt(target, "half-written prompt");
    const targetKey = composerTargetKey(target);
    const otherTarget = scopeThreadRef(EnvironmentId.make("environment-other"), threadRef.threadId);
    const otherTargetKey = composerTargetKey(otherTarget);
    const image = {
      id: "preparing-image",
      name: "image.png",
      file: new File(["image bytes"], "image.png", { type: "image/png" }),
      hidden: false,
    };
    const preparingIds = new Set([image.id]);
    addPreparingComposerImages(targetKey, [image]);
    addPreparingComposerImages(otherTargetKey, [image]);

    try {
      discardComposerDraft(target);

      expect(countPreparingComposerImages(targetKey)).toBe(0);
      // Compression completion only accepts ids that remain in the preparing store.
      expect(removePreparingComposerImages(targetKey, preparingIds)).toEqual(new Set());
      expect(countPreparingComposerImages(otherTargetKey)).toBe(1);
      expect(store.getComposerDraft(target)?.prompt ?? "").toBe("");
    } finally {
      removePreparingComposerImages(targetKey, preparingIds);
      removePreparingComposerImages(otherTargetKey, preparingIds);
    }
  });

  it("restores a discarded new-thread draft with its project mapping and a usable preview", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setPrompt(draftId, "half-written prompt");
    store.addImage(draftId, preview.image);
    const before = useComposerDraftStore.getState();

    discardComposerDraft(draftId);
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();

    await undoNotice().undo();
    const after = useComposerDraftStore.getState();
    expect(after.getDraftSession(draftId)).toEqual(before.getDraftSession(draftId));
    expect(after.getComposerDraft(draftId)?.prompt).toBe("half-written prompt");
    expect(after.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual(
      before.logicalProjectDraftThreadKeyByLogicalProjectKey,
    );
    const restoredUrl = after.getComposerDraft(draftId)!.images[0]!.previewUrl;
    try {
      expect(await (await fetch(restoredUrl)).text()).toBe("image bytes");
    } finally {
      URL.revokeObjectURL(restoredUrl);
    }
  });

  it("keeps newer draft content and preserves the discarded backup when Undo is refused", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
    using oldPreview = imagePreview("old.png");
    using newPreview = imagePreview("new.png");
    useComposerDraftStore.getState().addImage(threadRef, oldPreview.image);
    discardComposerDraft(threadRef);
    useComposerDraftStore.getState().setPrompt(threadRef, "new reply");
    useComposerDraftStore.getState().addImage(threadRef, newPreview.image);

    await undoNotice().undo();
    expect(addToast).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Discarded", count: 1 });
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("new reply");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
    expect(await (await fetch(newPreview.image.previewUrl)).text()).toBe("image bytes");

    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await undoNotice().undo();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.images).toEqual([
      oldPreview.image,
    ]);
  });
});

describe("discardComposerDraftContent", () => {
  it("drops an image-only draft and releases its upload while keeping the draft thread", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.addImage(draftId, preview.image);
    const session = store.getDraftSession(draftId);

    discardComposerDraftContent(draftId);

    const after = useComposerDraftStore.getState();
    expect(after.getComposerDraft(draftId)?.images ?? []).toEqual([]);
    expect(after.getDraftSession(draftId)).toEqual(session);
    expect(releaseDraftAttachments).toHaveBeenCalledWith([preview.image]);
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();
  });
});

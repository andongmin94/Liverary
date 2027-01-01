import type { PreviewAnnotationPayload } from "@liverary/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";
import {
  type ComposerImageAttachment,
  DraftId,
  readComposerDraft,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { buildMessageContext, previewAnnotationContextId } from "../../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  type RetainedAttachmentContextPayloads,
  createRetainedContextPayloads,
  reconcileDraftContextReferences,
} from "./composerContextUndo";
import { EnvironmentId } from "@liverary/contracts";
import { environmentContextRecord } from "@liverary/shared/composerContextReferences";

const binary = new File(["binary"], "context.png", { type: "image/png" });
const image = {
  type: "image",
  id: "annotation-1",
  name: "annotation.png",
  mimeType: "image/png",
  sizeBytes: binary.size,
  previewUrl: "blob:annotation",
  file: binary,
} satisfies ComposerImageAttachment;
const annotation = {
  id: "annotation-1",
  pageUrl: "https://example.com",
  pageTitle: "Example",
  comment: "Fix this",
  elements: [],
  regions: [],
  strokes: [],
  styleChanges: [],
  screenshot: {
    dataUrl: "data:image/png;base64,YmluYXJ5",
    width: 1,
    height: 1,
    cropRect: { x: 0, y: 0, width: 1, height: 1 },
  },
  createdAt: "2026-01-01T00:00:00.000Z",
} satisfies PreviewAnnotationPayload;

function retention(): RetainedAttachmentContextPayloads {
  return { files: new Map(), previewAnnotations: new Map(), restoredQueuedImageIds: new Set() };
}

it("keeps live records in place and restores only deleted records in chip order", () => {
  const target = DraftId.make("draft-context-undo");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const first = environmentContextRecord(EnvironmentId.make("machine-a"), "a");
  const second = environmentContextRecord(EnvironmentId.make("machine-b"), "b");
  const third = environmentContextRecord(EnvironmentId.make("machine-c"), "c");
  store.setEnvironmentContexts(target, [first, second, third]);
  const retained = createRetainedContextPayloads();
  const reconcile = (contextIds: string[]) =>
    reconcileDraftContextReferences({
      target,
      draft: readComposerDraft(target),
      contextIds,
      retained,
      fromHistory: true,
      queuedEdit: null,
    });
  const files = ["a", "b"].map((id) => ({
    type: "file" as const,
    id,
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 1,
    file: new File([id], "notes.txt"),
  }));
  store.addFiles(target, files, { allowDuplicates: true });
  reconcile([second.contextId, "file_a"]);
  expect(readComposerDraft(target).environmentContexts).toEqual([second]);
  reconcile([
    third.contextId,
    first.contextId,
    second.contextId,
    first.contextId,
    "file_a",
    "file_b",
  ]);
  const restored = readComposerDraft(target);
  expect(restored.environmentContexts).toEqual([second, third, first]);
  expect(restored.files).toEqual(files);
  reconcile([first.contextId, second.contextId, third.contextId, "file_a", "file_b"]);
  expect(readComposerDraft(target)).toBe(restored);
});

describe("reconcileAttachmentContextReferences", () => {
  it("restores an annotation and its screenshot attachment after undo", () => {
    const retained = retention();
    const removed = reconcileAttachmentContextReferences({
      referencedContextIds: new Set(),
      files: [],
      images: [image],
      previewAnnotations: [annotation],
      retained,
    });
    expect(removed.annotationIdsToRemove).toEqual(["annotation-1"]);

    const restored = reconcileAttachmentContextReferences({
      referencedContextIds: new Set([previewAnnotationContextId(annotation.id)]),
      files: [],
      images: [],
      previewAnnotations: [],
      retained,
    });
    expect(restored.annotationsToRestore).toEqual([{ annotation, image }]);
    expect(restored.annotationsToRestore[0]?.annotation.screenshot?.dataUrl).toBe(
      "data:image/png;base64,YmluYXJ5",
    );
    expect(restored.annotationsToRestore[0]?.image?.file).toBe(binary);
    expect(
      buildMessageContext({
        terminalContexts: [],
        reviewComments: [],
        previewAnnotations: restored.annotationsToRestore.map((entry) => entry.annotation),
        attachments: [
          {
            attachment: restored.annotationsToRestore[0]!.image!,
            attachmentId: "uploaded-screenshot",
          },
        ],
      })?.records,
    ).toEqual([
      expect.objectContaining({
        kind: "preview-annotation",
        screenshotContextId: "image_annotation-1",
      }),
      expect.objectContaining({
        kind: "image",
        contextId: "image_annotation-1",
        attachmentId: "uploaded-screenshot",
      }),
    ]);
  });
});

import { toKindScopedComposerContextId } from "@liverary/shared/composerContextReferences";
import {
  type ComposerFileAttachment,
  type ComposerThreadDraftState,
  composerFileMatchesReattachMarker,
  composerFileNeedsReattach,
  hydrateImagesFromPersisted,
} from "../../composerDraftStore";
import type { PromptStashEntry } from "../../promptStashStore";
import { composerImageDedupKey } from "./composerAttachmentFiles";
import { remainingComposerAttachmentSlots } from "./composerThreadImport";

export function planStashAttachments(
  entry: PromptStashEntry,
  draft: ComposerThreadDraftState | null,
  expired: ReadonlySet<string>,
  recordings: ReadonlyMap<string, File>,
  reserved: number,
) {
  const files = draft?.files ?? [];
  const images = draft?.images ?? [];
  const capacity = remainingComposerAttachmentSlots(files.length + images.length, reserved);
  const fileIds = new Set(files.map((file) => file.id));
  const uploads = new Set(files.map((file) => file.uploadedAttachmentId));
  const markers = files.filter(composerFileNeedsReattach);
  const replacements: ComposerFileAttachment[] = [];
  const appended: ComposerFileAttachment[] = [];
  const expiredFileNames: string[] = [];
  const omitted: string[] = [];
  for (const file of entry.files ?? []) {
    if (fileIds.has(file.id)) continue;
    // Different uploads can have the same name, type and size. Only a missing-file
    // marker uses that metadata to find a replacement.
    if (uploads.has(file.attachmentId)) {
      omitted.push(toKindScopedComposerContextId("file", file.id));
      continue;
    }
    fileIds.add(file.id);
    uploads.add(file.attachmentId);
    const missing = expired.has(file.attachmentId);
    const recording = recordings.get(file.attachmentId);
    const marker = markers.findIndex((candidate) =>
      composerFileMatchesReattachMarker(candidate, file),
    );
    if (missing) expiredFileNames.push(file.name);
    if (marker !== -1) {
      markers.splice(marker, 1);
      if (missing) {
        omitted.push(toKindScopedComposerContextId("file", file.id));
        continue;
      }
    }
    const target = marker === -1 ? appended : replacements;
    target.push({
      type: "file",
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      file: recording ?? null,
      ...(file.source ? { source: file.source } : {}),
      ...(missing || recording
        ? {}
        : { uploadedAttachmentId: file.attachmentId, uploadEnvironmentId: file.environmentId }),
    });
  }
  const imageIds = new Set(images.map((image) => image.id));
  const imageKeys = new Set(images.map(composerImageDedupKey));
  const incoming = hydrateImagesFromPersisted(entry.attachments);
  if (incoming.length !== entry.attachments.length) return { status: "unreadable" } as const;
  const addedImages = incoming.filter((image) => {
    if (imageIds.has(image.id)) return false;
    const key = composerImageDedupKey(image);
    if (imageKeys.has(key)) {
      omitted.push(toKindScopedComposerContextId("image", image.id));
      return false;
    }
    imageIds.add(image.id);
    imageKeys.add(key);
    return true;
  });
  if (appended.length + addedImages.length > capacity) return { status: "full" } as const;
  return {
    status: "ready",
    appended,
    replacements,
    addedImages,
    expiredFileNames,
    omitted,
  } as const;
}

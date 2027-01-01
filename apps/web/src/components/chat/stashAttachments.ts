import type { ComposerContextRecord } from "@liverary/contracts/composerContext";
import {
  formatInlineContextReference,
  removeInlineContextReference,
} from "@liverary/client-runtime/composer-editor/inline-context-references";
import { isResponseContextRecord } from "../../lib/composerContextRecords";
import {
  replaceComposerContextReferences,
  toKindScopedComposerContextId,
} from "@liverary/shared/composerContextReferences";
import {
  type ComposerFileAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  resolveComposerDraftKey,
  retryComposerDraftSave,
  useComposerDraftSaveFailed,
  useComposerDraftStore,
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
  const stashedIds = new Set(entry.files?.map((file) => file.id));
  const markers = files.filter(composerFileNeedsReattach);
  const replacements: ComposerFileAttachment[] = [];
  const appended: ComposerFileAttachment[] = [];
  const expiredFileNames: string[] = [];
  const omitted: string[] = [];
  for (const file of entry.files ?? []) {
    const exact = markers.findIndex((candidate) => candidate.id === file.id);
    if (fileIds.has(file.id) && exact < 0) continue;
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
    const marker =
      exact >= 0
        ? exact
        : markers.findIndex(
            (candidate) =>
              !stashedIds.has(candidate.id) && composerFileMatchesReattachMarker(candidate, file),
          );
    if (missing) expiredFileNames.push(file.name);
    if (marker !== -1) {
      markers.splice(marker, 1);
      if (missing) {
        omitted.push(toKindScopedComposerContextId("file", file.id));
        continue;
      }
    }
    const restored: ComposerFileAttachment = {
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
    };
    // Fill exact IDs before addFiles matches any remaining markers by metadata.
    if (exact >= 0) replacements.unshift(restored);
    else if (marker >= 0) replacements.push(restored);
    else appended.push(restored);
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
  // A merged draft can already exceed the send limit. Restore it intact into free space.
  if (
    appended.length + addedImages.length > capacity &&
    files.length + images.length + reserved > 0
  )
    return { status: "full" } as const;
  return {
    status: "ready",
    appended,
    replacements,
    addedImages,
    expiredFileNames,
    omitted,
  } as const;
}

export function restoreStashDraft(
  target: ComposerThreadTarget,
  entry: PromptStashEntry,
  plan: Extract<ReturnType<typeof planStashAttachments>, { status: "ready" }>,
  currentPrompt: string,
  importRecords: (records: readonly ComposerContextRecord[]) => ReadonlyMap<string, string>,
  durable: boolean,
) {
  const store = useComposerDraftStore.getState();
  const key = resolveComposerDraftKey(store, target);
  if (!key) return null;
  const original = store.draftsByThreadKey[key];
  const ids = entry.records ? importRecords(entry.records) : undefined;
  const reply = entry.records?.find(isResponseContextRecord);
  if (
    reply &&
    !original?.replyTo &&
    typeof target !== "string" &&
    reply.citation.threadId === target.threadId &&
    reply.citation.environmentId === target.environmentId
  ) {
    store.setReplyTo(target, reply);
  }
  let prompt = replaceComposerContextReferences(entry.prompt, (reference) => {
    const contextId = ids?.get(reference.contextId);
    return contextId
      ? formatInlineContextReference({
          ...reference,
          contextId,
          kind: reference.kind === "element" ? "preview-annotation" : reference.kind,
        })
      : reference.source;
  });
  for (const id of plan.omitted) prompt = removeInlineContextReference(prompt, id).prompt;
  if (prompt.length) {
    store.setPrompt(
      target,
      currentPrompt.trim().length ? `${currentPrompt.trimEnd()}\n\n${prompt}` : prompt,
    );
  }
  if (plan.replacements.length)
    store.addFiles(target, plan.replacements, { appendReference: true });
  if (plan.appended.length)
    store.addFiles(target, plan.appended, {
      appendReference: true,
      restore: true,
    });
  if (plan.addedImages.length)
    store.addImages(target, plan.addedImages, { persisted: entry.attachments, restore: true });

  const revert = () => {
    useComposerDraftStore.setState((state) => {
      const draftsByThreadKey = { ...state.draftsByThreadKey };
      if (original) draftsByThreadKey[key] = original;
      else delete draftsByThreadKey[key];
      return { draftsByThreadKey };
    });
  };
  // A session-only stash can still move into a volatile draft while storage is blocked.
  if (!durable) return revert;
  if (retryComposerDraftSave() !== "saved") {
    // A conflict keeps the other thread pending even after this draft was written.
    const failure = useComposerDraftSaveFailed.getState();
    if (typeof failure !== "object" || failure.has(key)) {
      revert();
      return null;
    }
  }
  return () => {
    revert();
    retryComposerDraftSave();
  };
}

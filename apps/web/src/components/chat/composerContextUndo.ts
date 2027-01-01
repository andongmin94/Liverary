import type { ChatAttachment } from "@liverary/contracts/chatAttachment";
import type {
  ComposerContextId,
  EnvironmentContextRecord,
  ThreadContextRecord,
} from "@liverary/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@liverary/contracts/ipc";
import { useEffect, useState } from "react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadDraftState,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  fileContextReference,
  previewAnnotationContextId,
  reviewCommentContextId,
  terminalContextReference,
} from "../../lib/composerContextRecords";
import type { TerminalContextDraft } from "../../lib/terminalContext";
import type { ReviewCommentContext } from "../../reviewCommentContext";
import {
  getOrCreateComposerDraftPayloads,
  markComposerDraftMounted,
} from "@liverary/client-runtime/composer-editor/draft-history-cache";
import { isQueuedFileAttachment, isQueuedImageAttachment } from "./queuedMessageEdit";

interface RetainedPreviewAnnotation {
  annotation: PreviewAnnotationPayload;
  image: ComposerImageAttachment | undefined;
}

export interface QueuedAttachmentContextBinding {
  readonly attachment: ChatAttachment;
  readonly contextIds: ReadonlyArray<ComposerContextId>;
}

export interface RetainedAttachmentContextPayloads {
  files: Map<string, ComposerFileAttachment>;
  previewAnnotations: Map<string, RetainedPreviewAnnotation>;
  /** Queued images brought back because their chip reappeared. */
  restoredQueuedImageIds: Set<string>;
}

export interface RetainedContextPayloads extends RetainedAttachmentContextPayloads {
  terminals: Map<string, TerminalContextDraft>;
  reviewComments: Map<string, ReviewCommentContext>;
  threads: Map<string, ThreadContextRecord>;
  environments: Map<string, EnvironmentContextRecord>;
}

export function createRetainedContextPayloads(): RetainedContextPayloads {
  return {
    terminals: new Map(),
    reviewComments: new Map(),
    threads: new Map(),
    environments: new Map(),
    files: new Map(),
    previewAnnotations: new Map(),
    restoredQueuedImageIds: new Set(),
  };
}

function clearRetainedContextPayloads(payloads: RetainedContextPayloads): void {
  for (const collection of Object.values(payloads)) collection.clear();
}

// Deleted chips keep their payloads until their draft's undo history ends.
export function useRetainedContextPayloads(draftTargetKey: string): RetainedContextPayloads {
  const [ephemeralPayloads] = useState(createRetainedContextPayloads);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- clears unnamed composer payloads when the composer unmounts
  useEffect(
    () => () => {
      clearRetainedContextPayloads(ephemeralPayloads);
    },
    [ephemeralPayloads],
  );
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- pins the shown draft in the shared payload cache, which other windows also fill
  useEffect(
    () => (draftTargetKey.length > 0 ? markComposerDraftMounted(draftTargetKey) : undefined),
    [draftTargetKey],
  );
  if (draftTargetKey.length === 0) {
    return ephemeralPayloads;
  }
  return getOrCreateComposerDraftPayloads(
    draftTargetKey,
    createRetainedContextPayloads,
    clearRetainedContextPayloads,
  );
}

/** Keep the existing order, then append restored records in the order their chips returned. */
function reconcileRecords<T>(
  records: ReadonlyArray<T>,
  referenced: ReadonlySet<string>,
  retained: Map<string, T>,
  contextId: (record: T) => string,
) {
  const live = new Set<string>();
  const kept: T[] = [];
  const removed: T[] = [];
  for (const record of records) {
    const id = contextId(record);
    if (referenced.has(id)) {
      live.add(id);
      kept.push(record);
    } else {
      retained.set(id, record);
      removed.push(record);
    }
  }
  const restored: T[] = [];
  for (const id of referenced) {
    if (live.has(id)) continue;
    const record = retained.get(id);
    if (record !== undefined) restored.push(record);
  }
  return {
    removed,
    restored,
    next: removed.length || restored.length ? [...kept, ...restored] : null,
  };
}

/** Reconcile one editor change with its own draft. Question answers have their own editor state. */
export function reconcileDraftContextReferences(input: {
  target: ComposerThreadTarget;
  draft: ComposerThreadDraftState;
  contextIds: ReadonlyArray<string>;
  fromHistory: boolean;
  retained: RetainedContextPayloads;
  queuedEdit: {
    attachments: ReadonlyArray<QueuedAttachmentContextBinding>;
    removedAttachments: ReadonlyArray<QueuedAttachmentContextBinding>;
    removeAttachment: (id: string) => void;
    restoreAttachment: (attachment: ChatAttachment) => void;
  } | null;
}) {
  const { target, draft, retained, queuedEdit } = input;
  const store = useComposerDraftStore.getState();
  const referenced = new Set(input.contextIds);
  const terminals = reconcileRecords(
    draft.terminalContexts,
    referenced,
    retained.terminals,
    (context) => terminalContextReference(context).contextId,
  );
  if (terminals.next) store.setTerminalContexts(target, terminals.next);
  const threads = reconcileRecords(
    draft.threadContexts,
    referenced,
    retained.threads,
    (record) => record.contextId,
  );
  if (threads.next) store.setThreadContexts(target, threads.next);
  const environments = reconcileRecords(
    draft.environmentContexts,
    referenced,
    retained.environments,
    (record) => record.contextId,
  );
  if (environments.next) store.setEnvironmentContexts(target, environments.next);

  const comments = reconcileRecords(
    draft.reviewComments,
    referenced,
    retained.reviewComments,
    (comment) => reviewCommentContextId(comment.id),
  );
  for (const comment of comments.removed) store.removeReviewComment(target, comment.id);
  for (const comment of comments.restored) {
    store.addReviewComment(target, comment, { appendReference: false });
  }

  const changes = reconcileAttachmentContextReferences({
    referencedContextIds: referenced,
    files: draft.files,
    queuedAttachments: queuedEdit?.attachments ?? [],
    removedQueuedAttachments: queuedEdit?.removedAttachments ?? [],
    fromHistory: input.fromHistory,
    images: draft.images,
    previewAnnotations: draft.previewAnnotations,
    retained,
  });
  for (const id of changes.annotationIdsToRemove) store.removePreviewAnnotation(target, id);
  for (const { image, annotation } of changes.annotationsToRestore) {
    if (image) store.addImages(target, [image], { restore: true });
    store.addPreviewAnnotation(target, annotation, { appendReference: false });
  }
  for (const id of changes.filesToRemove) store.removeFile(target, id);
  if (changes.filesToRestore.length > 0)
    store.addFiles(target, changes.filesToRestore, { restore: true });
  for (const id of changes.queuedAttachmentIdsToRemove) queuedEdit?.removeAttachment(id);
  for (const attachment of changes.queuedAttachmentsToRestore)
    queuedEdit?.restoreAttachment(attachment);
}

export function reconcileAttachmentContextReferences(input: {
  referencedContextIds: ReadonlySet<string>;
  files: ReadonlyArray<ComposerFileAttachment>;
  /** Attachments of a queued message being edited, and those removed during the edit. */
  queuedAttachments?: ReadonlyArray<QueuedAttachmentContextBinding>;
  removedQueuedAttachments?: ReadonlyArray<QueuedAttachmentContextBinding>;
  /** The change came from undo or redo. */
  fromHistory?: boolean;
  images: ReadonlyArray<ComposerImageAttachment>;
  previewAnnotations: ReadonlyArray<PreviewAnnotationPayload>;
  retained: RetainedAttachmentContextPayloads;
}): {
  filesToRemove: string[];
  filesToRestore: ComposerFileAttachment[];
  queuedAttachmentIdsToRemove: string[];
  queuedAttachmentsToRestore: ChatAttachment[];
  annotationIdsToRemove: string[];
  annotationsToRestore: RetainedPreviewAnnotation[];
} {
  const files = reconcileRecords(
    input.files,
    input.referencedContextIds,
    input.retained.files,
    (file) => fileContextReference(file).contextId,
  );

  const isReferenced = (entry: QueuedAttachmentContextBinding) =>
    entry.contextIds.some((contextId) => input.referencedContextIds.has(contextId));
  const restoredImageIds = input.retained.restoredQueuedImageIds;
  const queuedAttachmentIdsToRemove = (input.queuedAttachments ?? []).flatMap((entry) => {
    if (entry.contextIds.length === 0 || isReferenced(entry)) return [];
    if (isQueuedFileAttachment(entry.attachment)) return [entry.attachment.id];
    // Like draft images, a queued image outlives its deleted chip, unless undo or redo
    // takes away a chip whose return had brought the image back.
    const wasRestored = restoredImageIds.delete(entry.attachment.id);
    return wasRestored && input.fromHistory ? [entry.attachment.id] : [];
  });
  const queuedAttachmentsToRestore = (input.removedQueuedAttachments ?? []).flatMap((entry) => {
    if (!isReferenced(entry)) return [];
    if (isQueuedImageAttachment(entry.attachment)) restoredImageIds.add(entry.attachment.id);
    return [entry.attachment];
  });

  const imagesById = new Map(input.images.map((image) => [image.id, image]));
  const liveAnnotationContextIds = new Set<string>(
    input.previewAnnotations.map((annotation) => previewAnnotationContextId(annotation.id)),
  );
  const annotationIdsToRemove: string[] = [];
  for (const annotation of input.previewAnnotations) {
    const contextId = previewAnnotationContextId(annotation.id);
    if (input.referencedContextIds.has(contextId)) continue;
    input.retained.previewAnnotations.set(contextId, {
      annotation,
      image: imagesById.get(annotation.id),
    });
    annotationIdsToRemove.push(annotation.id);
  }
  const annotationsToRestore = [...input.referencedContextIds].flatMap((contextId) => {
    if (liveAnnotationContextIds.has(contextId)) return [];
    const retained = input.retained.previewAnnotations.get(contextId);
    return retained ? [retained] : [];
  });

  return {
    filesToRemove: files.removed.map((file) => file.id),
    filesToRestore: files.restored,
    queuedAttachmentIdsToRemove,
    queuedAttachmentsToRestore,
    annotationIdsToRemove,
    annotationsToRestore,
  };
}

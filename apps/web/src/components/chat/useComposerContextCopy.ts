import { copySnapshot } from "./copySnapshot";
import type { ComposerContextRecord, ThreadId, EnvironmentId } from "@liverary/contracts";
import { useGT } from "gt-react";
import { type useComposerThreadDraft } from "../../composerDraftStore";
import type { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import {
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@liverary/shared/composerContextReferences";
import {
  copyableAttachmentContextRecord,
  previewAnnotationContextId,
  previewAnnotationContextRecord,
  reviewCommentContextId,
  reviewCommentContextRecord,
  terminalContextReference,
  terminalContextRecord,
} from "~/lib/composerContextRecords";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import { encodeComposerContextFragment } from "@liverary/shared/composerContextClipboard";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";

export function useComposerContextCopy({
  environmentId,
  activeThreadId,
  composerDraft,
  attachmentDraft,
  uploadsByImageId,
  activeQueuedEdit,
}: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly composerDraft: ReturnType<typeof useComposerThreadDraft>;
  readonly attachmentDraft: ReturnType<typeof useComposerThreadDraft>;
  readonly uploadsByImageId: ReturnType<
    typeof useAttachmentUploadStore.getState
  >["uploadsByImageId"];
  readonly activeQueuedEdit: ReturnType<typeof useQueuedRunEdit>["composerEdit"];
}) {
  const gt = useGT();
  const {
    images: composerImages,
    files: composerFiles,
    threadContexts: composerThreadContexts,
  } = attachmentDraft;
  const {
    terminalContexts: composerTerminalContexts,
    previewAnnotations: composerPreviewAnnotations,
    reviewComments: composerReviewComments,
    environmentContexts: composerEnvironmentContexts,
  } = composerDraft;
  const buildContextClipboardFragment = (contextIds: ReadonlyArray<string>): string | null => {
    const wanted = new Set(contextIds);
    const copiedFiles = new Map<string, File>();
    for (const annotation of composerPreviewAnnotations) {
      if (
        wanted.has(previewAnnotationContextId(annotation.id)) &&
        composerImages.some((image) => image.id === annotation.id)
      ) {
        wanted.add(toKindScopedComposerContextId("image", annotation.id));
      }
    }
    const records: ComposerContextRecord[] = [
      ...composerTerminalContexts
        .filter((c) => wanted.has(terminalContextReference(c).contextId))
        .map(terminalContextRecord),
      ...composerThreadContexts.filter((record) => wanted.has(record.contextId)),
      ...composerEnvironmentContexts.filter((record) => wanted.has(record.contextId)),
      ...composerReviewComments
        .filter((c) => wanted.has(reviewCommentContextId(c.id)))
        .map(reviewCommentContextRecord),
      ...composerPreviewAnnotations
        .filter((a) => wanted.has(previewAnnotationContextId(a.id)))
        .map((annotation) =>
          previewAnnotationContextRecord(annotation, {
            screenshotContextId: composerImages.some((image) => image.id === annotation.id)
              ? annotation.id
              : undefined,
          }),
        ),
      ...[...composerImages, ...composerFiles]
        .filter((attachment) =>
          wanted.has(toKindScopedComposerContextId(attachment.type, attachment.id)),
        )
        .flatMap((attachment) => {
          const record = copyableAttachmentContextRecord(
            attachment,
            uploadsByImageId[attachment.id],
          );
          if (!record) return [];
          if (attachment.file) copiedFiles.set(record.attachmentId, attachment.file);
          return [record];
        }),
      ...(activeQueuedEdit?.copyRecords(wanted) ?? []),
    ];
    if (records.length === 0) return null;
    const fragment = encodeComposerContextFragment({
      version: 1,
      source: { environmentId, ...(activeThreadId ? { threadId: activeThreadId } : {}) },
      records,
    });
    if (fragment) rememberCopiedComposerAttachments(environmentId, copiedFiles);
    return fragment;
  };
  const copyComposerSnapshot = async (imageId: string) => {
    const image = composerImages.find((candidate) => candidate.id === imageId);
    if (!image) throw new Error(gt`Snapshot is no longer available.`);
    const contextId = toKindScopedComposerContextId("image", image.id);
    const fragment = buildContextClipboardFragment([contextId]);
    if (!fragment || !image.previewUrl) throw new Error(gt`The snapshot is not ready to copy.`);
    await copySnapshot(
      image.previewUrl,
      formatComposerContextReference({ kind: "image", contextId, label: image.name }),
      fragment,
    );
  };
  const copyComposerSnapshotStable = useStableCallback(copyComposerSnapshot);
  const buildContextClipboardFragmentStable = useStableCallback(buildContextClipboardFragment);

  return { copyComposerSnapshotStable, buildContextClipboardFragmentStable };
}

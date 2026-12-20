import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
  ScopedThreadRef,
} from "@liverary/contracts";
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { rememberCopiedComposerAttachments } from "~/lib/copiedComposerAttachments";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextFragment,
} from "@liverary/shared/composerContextClipboard";
import { readAttachmentUpload } from "../../lib/attachmentUploadQueue";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "@liverary/client-runtime/composer-editor/inline-context-references";
import {
  asKnownContextRecord,
  copyableAttachmentContextRecord,
} from "../../lib/composerContextRecords";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerSendSnapshot } from "../ChatView.logic";

// Keep the attachment references as they were when the send failed, before another
// upload or edit can change them while the toast is open.
function failedMessageCopyAction(
  source: ScopedThreadRef,
  snapshot: ComposerSendSnapshot,
  context: OrchestrationMessageContext | undefined,
) {
  // Its attachments copy as context records, so pasting the message brings them back.
  const inlineContextIds = new Set(collectInlineContextIds(snapshot.draftText));
  const failedRecords: ComposerContextRecord[] = [];
  const screenshotContextIds = new Set<string>();
  for (const candidate of context?.records ?? []) {
    const record = asKnownContextRecord(candidate);
    if (record?.kind === "image" || record?.kind === "file") continue;
    if (!inlineContextIds.has(candidate.contextId)) continue;
    failedRecords.push(candidate);
    if (record?.kind === "preview-annotation" && record.screenshotContextId) {
      screenshotContextIds.add(record.screenshotContextId);
    }
  }
  const failedFiles = new Map<string, File>();
  const standaloneReferences: string[] = [];
  for (const attachment of snapshot.attachments) {
    const record = copyableAttachmentContextRecord(attachment, readAttachmentUpload(attachment.id));
    if (!record) continue;
    failedRecords.push(record);
    if (attachment.file) failedFiles.set(record.attachmentId, attachment.file);
    if (!inlineContextIds.has(record.contextId) && !screenshotContextIds.has(record.contextId)) {
      standaloneReferences.push(
        formatInlineContextReference({
          kind: record.kind,
          contextId: record.contextId,
          label: record.label,
        }),
      );
    }
  }
  // Attachments sent beside the text get a chip, so the copy carries every one of them.
  const failedText =
    standaloneReferences.length === 0
      ? snapshot.draftText
      : `${snapshot.draftText}\n${standaloneReferences.join(" ")}`;
  const failedFragment =
    failedRecords.length === 0
      ? null
      : encodeComposerContextFragment({
          version: 1,
          source,
          records: failedRecords,
        });
  return {
    children: m(msg("Copy message")),
    onClick: () => {
      if (failedFragment) {
        rememberCopiedComposerAttachments(source.environmentId, failedFiles);
      }
      // Text alone would paste chips with no attachment behind them.
      void writeTextToClipboard(
        failedText,
        {
          target: "failed message",
          unavailableMessage: msg("Clipboard API is unavailable while copying failed message."),
          failureMessage: msg("Failed to copy failed message to the clipboard."),
        },
        failedFragment ? { [COMPOSER_CONTEXT_CLIPBOARD_MIME]: failedFragment } : undefined,
        { requireHtml: failedFragment !== null },
      ).catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title:
              error instanceof Error
                ? error.message
                : m(msg("Failed to copy failed message to the clipboard.")),
          }),
        );
      });
    },
  };
}

/** A newer draft owns the composer. Keep the failed message available until dismissed. */
export function showFailedMessage(
  source: ScopedThreadRef,
  snapshot: ComposerSendSnapshot,
  context: OrchestrationMessageContext | undefined,
  interrupted: boolean,
) {
  const hasText = snapshot.draftText.trim().length > 0;
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: interrupted ? m(msg("Message may not have been sent")) : m(msg("Message not sent")),
      description: hasText
        ? m(msg("Your new draft was kept. Copy the failed message to send it again."))
        : m(msg("Your new draft was kept.")),
      timeout: 0,
      data: { hideCopyButton: true },
      ...(hasText ? { actionProps: failedMessageCopyAction(source, snapshot, context) } : {}),
    }),
  );
}

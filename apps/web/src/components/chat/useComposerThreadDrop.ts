import { invalidatePendingSubmit } from "./preparingComposerImages";
import {
  type ScopedThreadRef,
  type ThreadId,
  EnvironmentRequestInvalidError,
  type EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "@liverary/contracts";
import { settlePromise, squashAtomCommandFailure } from "@liverary/client-runtime/state/runtime";
import { useGT, plural, part } from "gt-react";
import {
  type ComposerThreadTarget,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "@liverary/client-runtime/composer-editor/inline-context-references";
import { threadContextReference } from "~/lib/composerContextRecords";
import { useThreadContextDrop } from "./threadContextDrag";
import { droppedThreadContextRecord } from "./threadContextDrop.logic";
import { readThreadShell } from "~/state/entities";
import { threadContextAttachment } from "~/lib/threadContextAttachment";
import { pendingDraftWork } from "./pendingDraftWork";
import { importComposerThreadAttachment } from "./composerThreadImport";
import { toastManager } from "../ui/toast";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { RefObject } from "react";
import * as Schema from "effect/Schema";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";

const isEnvironmentRequestInvalidError = Schema.is(EnvironmentRequestInvalidError);

export function useComposerThreadDrop({
  freezesEditor,
  composerFormRef,
  routeThreadRef,
  linkedEnvironments,
  activeThreadId,
  composerDraftTarget,
  attachmentTargetKey,
  attachmentTargetKeyRef,
  questionAttachmentTarget,
  pendingThreadImportsRef,
  countReservedAttachments,
  addComposerAttachments,
  setThreadError,
  insertAnswerText,
  onAnswerInserted,
}: {
  readonly freezesEditor: boolean;
  readonly composerFormRef: RefObject<HTMLFormElement | null>;
  readonly routeThreadRef: ScopedThreadRef;
  readonly linkedEnvironments: ReadonlyMap<EnvironmentId, string>;
  readonly activeThreadId: ThreadId | null;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly attachmentTargetKey: string;
  readonly questionAttachmentTarget: DraftId | null;
  readonly attachmentTargetKeyRef: RefObject<string>;
  readonly pendingThreadImportsRef: RefObject<Map<string, number>>;
  readonly countReservedAttachments: () => number;
  readonly addComposerAttachments: (files: File[]) => Promise<boolean>;
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly insertAnswerText: (text: string) => boolean;
  readonly onAnswerInserted?: (() => void) | undefined;
}) {
  const gt = useGT();
  const { environmentId } = routeThreadRef;
  const addComposerDraftThreadContexts = useComposerDraftStore((store) => store.addThreadContexts);
  const loadThreadTranscript = useAtomCommand(orchestrationEnvironment.threadTranscript, {
    reportFailure: false,
  });
  const attachDroppedThreadFile = useStableCallback((file: File) => addComposerAttachments([file]));
  const importDroppedThread = async (ref: ScopedThreadRef, isActive: () => boolean) => {
    const targetKey = attachmentTargetKey;
    pendingDraftWork.begin(targetKey);
    const loadingToast = toastManager.add({
      type: "loading",
      title: gt`Loading thread context…`,
      timeout: 0,
      data: { threadRef: routeThreadRef, hideCopyButton: true },
    });
    const importResult = await settlePromise(() =>
      importComposerThreadAttachment({
        targetKey,
        pendingImports: pendingThreadImportsRef.current,
        countReservedAttachments,
        load: async () => {
          const result = await loadThreadTranscript({
            environmentId: ref.environmentId,
            input: { threadId: ref.threadId },
          });
          if (result._tag !== "Success") {
            throw squashAtomCommandFailure(result);
          }
          return threadContextAttachment(ref.environmentId, result.value);
        },
        isActive,
        attach: attachDroppedThreadFile,
        onLimitReached: () => {
          if (activeThreadId) {
            setThreadError(
              activeThreadId,
              gt`${plural(
                { count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS },
                {
                  one: part`You can attach up to ${{ count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
                  other: part`You can attach up to ${{ count: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
                },
              )}`,
            );
          }
        },
      }),
    );
    if (importResult._tag === "Failure" || !importResult.value) invalidatePendingSubmit(targetKey);
    if (importResult._tag === "Failure" && isActive()) {
      const error = squashAtomCommandFailure(importResult);
      toastManager.add({
        type: "error",
        title: gt`Unable to read the dropped thread`,
        description:
          isEnvironmentRequestInvalidError(error) && error.reason === "thread_transcript_too_large"
            ? gt`This thread exceeds the attachment size limit. Try a shorter thread.`
            : gt`Check that its environment is connected and up to date, then try again.`,
      });
    }
    toastManager.close(loadingToast);
    pendingDraftWork.end(targetKey);
  };

  useThreadContextDrop(composerFormRef, environmentId, attachmentTargetKey, (refs, isActive) => {
    if (freezesEditor) return;
    const records = refs.flatMap((ref) => {
      // The agent reads a linked machine's thread itself, like the `@` picker's; any other
      // machine's comes in as its transcript.
      if (ref.environmentId !== environmentId && !linkedEnvironments.has(ref.environmentId)) {
        void importDroppedThread(
          ref,
          () => isActive() && attachmentTargetKeyRef.current === attachmentTargetKey,
        );
        return [];
      }
      const record = droppedThreadContextRecord(ref, readThreadShell(ref));
      return record ? [record] : [];
    });
    if (records.length === 0) return;
    if (questionAttachmentTarget !== null) {
      const text = `${records
        .map((record) => formatInlineContextReference(threadContextReference(record)))
        .join(" ")} `;
      if (!insertAnswerText(text)) {
        toastManager.add({
          type: "error",
          title: gt`Unable to add thread`,
          description: gt`The composer is busy; try again once it is ready.`,
        });
        return;
      }
      addComposerDraftThreadContexts(questionAttachmentTarget, records, {
        appendReference: false,
      });
      onAnswerInserted?.();
    } else {
      addComposerDraftThreadContexts(composerDraftTarget, records);
    }
  });
}

import type { OrchestrationV2UserInputQuestion } from "@liverary/contracts";
import { serializeComposerFileLink } from "@liverary/shared/composerTrigger";
import {
  canFallbackLocalFileToPath,
  type FolderDropTarget,
  resolveLocalFilePath,
} from "./folderDrop";
import { extendReplacementRangeForTrailingSpace } from "../../composer-logic";
import { leadingBoundary } from "@liverary/client-runtime/composer-editor/inline-context-references";
import { pendingDraftWork } from "./pendingDraftWork";
import { useStableCallback } from "../../hooks/useStableCallback";
import { resolveBackendPath } from "./useComposerFolders";
import { cancelHeldComposerSend } from "./preparingComposerImages";

import type { RefObject } from "react";
import type { PendingUserInputProgress } from "../../pendingUserInput";
import type { LocalFileInsertion, LocalFilePathFallbackEntry } from "./folderDrop";

type LocalFileFallbackInput = Omit<Parameters<typeof canFallbackLocalFileToPath>[0], "target"> & {
  readonly resolveFolderTarget: (trustSavedLoopback?: boolean) => FolderDropTarget;
  readonly activePendingProgress: PendingUserInputProgress<OrchestrationV2UserInputQuestion> | null;
  readonly composerMountedRef: RefObject<boolean>;
  readonly attachmentTargetKeyRef: RefObject<string>;
  readonly promptRef: RefObject<string>;
  readonly isLiteralPendingAnswer: boolean;
  readonly readLiveComposerSelection: () => { start: number; end: number };
  readonly applyPromptReplacement: (
    start: number,
    end: number,
    text: string,
    options?: { focusEditorAfterReplace?: boolean },
  ) => boolean;
  readonly onInserted?: (() => void) | undefined;
};

export function useComposerLocalFileFallback({
  resolveFolderTarget,
  runtimeMode,
  runtimeModeLimits,
  runtimeModeCeilingDenial,
  canInsertComposerText,
  activePendingProgress,
  composerMountedRef,
  attachmentTargetKeyRef,
  promptRef,
  isLiteralPendingAnswer,
  readLiveComposerSelection,
  applyPromptReplacement,
  onInserted,
}: LocalFileFallbackInput) {
  const isCurrentDraft = (key: string) =>
    composerMountedRef.current && attachmentTargetKeyRef.current === key;

  const requiresSelections =
    activePendingProgress?.activeQuestion?.multiSelect === true &&
    activePendingProgress.activeQuestion.required === true &&
    activePendingProgress.activeQuestion.minSelections !== undefined;

  const canUseLocalFileFallback = (target: FolderDropTarget = resolveFolderTarget()) =>
    canFallbackLocalFileToPath({
      runtimeMode,
      runtimeModeCeilingDenial,
      runtimeModeLimits,
      // Writing to customAnswer clears selected options and is ignored when selections are required.
      canInsertComposerText:
        canInsertComposerText &&
        (activePendingProgress?.selectedOptionValues.length ?? 0) === 0 &&
        !requiresSelections,
      target,
    });

  const createLocalFileFallbackPathResolver = () => {
    if (!canUseLocalFileFallback()) return null;
    const sharesDisk = resolveFolderTarget(false) !== "remote";
    return (file: File, replacesUpload: boolean) =>
      replacesUpload && !sharesDisk
        ? null
        : resolveLocalFilePath(file, window.desktopBridge?.getPathForFile);
  };

  const commitPaths = (
    paths: ReadonlyArray<string>,
    options: LocalFileInsertion,
    verifiedTarget?: FolderDropTarget,
  ): boolean => {
    if (
      !paths.length ||
      !isCurrentDraft(options.originTargetKey) ||
      !canUseLocalFileFallback(verifiedTarget)
    )
      return false;
    const text = `${paths
      .map((path) => (isLiteralPendingAnswer ? path : serializeComposerFileLink(path)))
      .join(" ")} `;
    const prompt = promptRef.current;
    const selection = options.selection ?? readLiveComposerSelection();
    const inserted = applyPromptReplacement(
      selection.start,
      extendReplacementRangeForTrailingSpace(prompt, selection.end, text),
      `${leadingBoundary(prompt, selection.start)}${text}`,
      options.focus === false ? { focusEditorAfterReplace: false } : undefined,
    );
    if (inserted) onInserted?.();
    return inserted;
  };
  const commitCurrentPaths = useStableCallback(commitPaths);
  const insertLocalFileFallbackPaths = useStableCallback(
    async (entries: ReadonlyArray<LocalFilePathFallbackEntry>, options: LocalFileInsertion) => {
      // The editor now shows another draft, so no path goes in. A file that can upload still
      // belongs to the draft it was added to.
      const draftLeft = {
        insertedCount: 0,
        failedEntries: entries.filter((entry) => entry.file !== undefined),
        draftLeft: true,
      };
      if (!isCurrentDraft(options.originTargetKey)) return draftLeft;
      if (entries.length === 0) return { insertedCount: 0, failedEntries: [] };
      const target = resolveFolderTarget();
      if (!canUseLocalFileFallback(target)) {
        return { insertedCount: 0, failedEntries: entries };
      }
      const promptBeforeConvert = promptRef.current;
      const initialSelection = options.selection ?? readLiveComposerSelection();
      if (typeof target === "string") {
        const inserted = commitPaths(
          entries.map((entry) => entry.path),
          { ...options, selection: initialSelection },
          target,
        );
        return inserted
          ? { insertedCount: entries.length, failedEntries: [] }
          : { insertedCount: 0, failedEntries: entries };
      }
      cancelHeldComposerSend(options.originTargetKey);
      pendingDraftWork.begin(options.originTargetKey);
      const insertConvertedPaths = async () => {
        const converted = await Promise.all(
          entries.map((entry) => resolveBackendPath(entry.path, target)),
        );
        if (!isCurrentDraft(options.originTargetKey)) return draftLeft;
        const paths = converted.filter((path): path is string => path !== null);
        const failedEntries = entries.filter((_, index) => converted[index] === null);
        if (paths.length === 0) return { insertedCount: 0, failedEntries };
        const selection = promptRef.current === promptBeforeConvert ? initialSelection : undefined;
        const inserted = commitCurrentPaths(paths, {
          originTargetKey: options.originTargetKey,
          ...(selection === undefined ? {} : { selection }),
          ...(options.focus === undefined ? {} : { focus: options.focus }),
        });
        return inserted
          ? { insertedCount: paths.length, failedEntries }
          : { insertedCount: 0, failedEntries: entries };
      };
      return insertConvertedPaths().finally(() => pendingDraftWork.end(options.originTargetKey));
    },
  );
  return { createLocalFileFallbackPathResolver, insertLocalFileFallbackPaths };
}

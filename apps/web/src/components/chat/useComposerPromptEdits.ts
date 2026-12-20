import { useRef } from "react";
import {
  collapseExpandedComposerCursor,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  replaceTextRange,
} from "../../composer-logic";
import { type useComposerTriggerState } from "./useComposerTriggerState";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import {
  type ComposerCitationCommentRequest,
  type ComposerPromptEditorHandle,
} from "../ComposerPromptEditorTiptap";
import { collectInlineContextIds } from "@liverary/client-runtime/composer-editor/inline-context-references";
import { type usePendingUserInputDraft } from "./usePendingThreadRequests";
import { useStableCallback } from "../../hooks/useStableCallback";

export function useComposerPromptEdits({
  composerEditorRef,
  promptRef,
  attachmentTargetKeyRef,
  composerCursor,
  setComposerCursor,
  setComposerTrigger,
  setPrompt,
  isLiteralPendingAnswer,
  onChangeActivePendingUserInputCustomAnswer,
  onTypingGuardDraftChange,
  activePendingQuestion,
}: {
  readonly composerEditorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  readonly promptRef: React.RefObject<string>;
  readonly attachmentTargetKeyRef: React.RefObject<string>;
  readonly composerCursor: number;
  readonly setComposerCursor: (cursor: number) => void;
  readonly setComposerTrigger: ReturnType<typeof useComposerTriggerState>["setTrigger"];
  readonly setPrompt: (prompt: string) => void;
  readonly isLiteralPendingAnswer: boolean;
  readonly activePendingQuestion:
    | NonNullable<
        ReturnType<typeof usePendingUserInputDraft>["activePendingProgress"]
      >["activeQuestion"]
    | null
    | undefined;
  readonly onChangeActivePendingUserInputCustomAnswer: ReturnType<
    typeof usePendingUserInputDraft
  >["onChangeActivePendingUserInputCustomAnswer"];
  readonly onTypingGuardDraftChange: () => void;
}) {
  const pendingPromptCursorRef = useRef<{
    targetKey: string;
    prompt: string;
    expandedCursor: number;
  } | null>(null);

  const applyPromptReplacement = (
    rangeStart: number,
    rangeEnd: number,
    replacement: string,
    options?: {
      expectedText?: string;
      expandedCursorAfterReplace?: number;
      selectionAfterReplace?: { start: number; end: number };
      focusEditorAfterReplace?: boolean;
      citationComment?: {
        start: number;
        sourceAnchor: AssistantCitationSourceAnchor;
        insertedSpaces: ComposerCitationCommentRequest["insertedSpaces"];
      };
    },
  ): boolean => {
    if (activePendingQuestion?.allowCustomAnswer === false) {
      return false;
    }
    const currentText = promptRef.current;
    const safeStart = Math.max(0, Math.min(currentText.length, rangeStart));
    const safeEnd = Math.max(safeStart, Math.min(currentText.length, rangeEnd));
    if (
      options?.expectedText !== undefined &&
      currentText.slice(safeStart, safeEnd) !== options.expectedText
    ) {
      return false;
    }
    const next = replaceTextRange(promptRef.current, rangeStart, rangeEnd, replacement);
    const selection = options?.selectionAfterReplace;
    const nextCursor = collapseExpandedComposerCursor(
      next.text,
      selection?.start ?? options?.expandedCursorAfterReplace ?? next.cursor,
      isLiteralPendingAnswer,
    );
    const nextExpandedCursor =
      selection?.start ??
      expandCollapsedComposerCursor(next.text, nextCursor, isLiteralPendingAnswer);
    if (selection) composerEditorRef.current?.requestSelectionRange(next.text, selection);
    if (options?.citationComment) {
      composerEditorRef.current?.requestCitationComment({
        previousValue: currentText,
        value: next.text,
        citationStart: options.citationComment.start,
        sourceAnchor: options.citationComment.sourceAnchor,
        insertedSpaces: options.citationComment.insertedSpaces,
      });
    }
    promptRef.current = next.text;
    pendingPromptCursorRef.current = {
      targetKey: attachmentTargetKeyRef.current,
      prompt: next.text,
      expandedCursor: nextExpandedCursor,
    };
    if (activePendingQuestion) {
      onChangeActivePendingUserInputCustomAnswer(activePendingQuestion.id, next.text);
    } else {
      setPrompt(next.text);
      onTypingGuardDraftChange();
    }
    setComposerCursor(nextCursor);
    setComposerTrigger(
      isLiteralPendingAnswer ? null : detectComposerTrigger(next.text, nextExpandedCursor),
    );
    if (options?.focusEditorAfterReplace !== false) {
      window.requestAnimationFrame(() => {
        if (promptRef.current !== next.text) return;
        composerEditorRef.current?.focusAt(nextCursor);
      });
    }
    return true;
  };
  const applyPromptReplacementStable = useStableCallback(applyPromptReplacement);

  const readComposerSnapshot = (): {
    value: string;
    cursor: number;
    expandedCursor: number;
    contextIds: string[];
  } => {
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      return editorSnapshot;
    }
    return {
      value: promptRef.current,
      cursor: composerCursor,
      expandedCursor: expandCollapsedComposerCursor(
        promptRef.current,
        composerCursor,
        isLiteralPendingAnswer,
      ),
      contextIds: isLiteralPendingAnswer ? [] : collectInlineContextIds(promptRef.current),
    };
  };
  const readComposerSnapshotStable = useStableCallback(readComposerSnapshot);

  const readLiveComposerSelection = (): { start: number; end: number } => {
    const prompt = promptRef.current;
    const editorSnapshot = composerEditorRef.current?.readSnapshot();
    if (editorSnapshot) {
      if (editorSnapshot.value === prompt) {
        return (
          composerEditorRef.current?.readSelectionRange() ?? {
            start: editorSnapshot.expandedCursor,
            end: editorSnapshot.expandedCursor,
          }
        );
      }
      const pending = pendingPromptCursorRef.current;
      const cursor =
        pending?.targetKey === attachmentTargetKeyRef.current && pending.prompt === prompt
          ? pending.expandedCursor
          : prompt.length;
      return { start: cursor, end: cursor };
    }
    const cursor = readComposerSnapshot().expandedCursor;
    return { start: cursor, end: cursor };
  };

  return {
    applyPromptReplacement,
    applyPromptReplacementStable,
    readComposerSnapshot,
    readComposerSnapshotStable,
    readLiveComposerSelection,
  };
}

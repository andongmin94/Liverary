import { useEffect } from "react";
import { useGT } from "gt-react";
import {
  dataTransferHasComposerMention,
  makeComposerMentionDragHandlers,
} from "./composerMentionDrag";
import { type ComposerThreadTarget, useComposerDraftStore } from "../../composerDraftStore";
import { formatInlineContextReference } from "@liverary/client-runtime/composer-editor/inline-context-references";
import { reviewCommentContextReference } from "~/lib/composerContextRecords";
import { buildPullRequestReferenceContext } from "../pullRequest/pullRequestDetail.logic";
import { toastManager } from "../ui/toast";
import type { ChatComposerHandle } from "../../composerHandleContext";

export function useComposerMentionDrop({
  composerDraftTarget,
  insertTextAtEnd,
  isDragOverComposer,
  setIsDragOverComposer,
}: {
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly insertTextAtEnd: ChatComposerHandle["insertTextAtEnd"];
  readonly isDragOverComposer: boolean;
  readonly setIsDragOverComposer: (active: boolean) => void;
}): {
  readonly composerMentionDragHandlers: ReturnType<typeof makeComposerMentionDragHandlers>;
  readonly onComposerMentionDragLeaveCapture: React.DragEventHandler<HTMLFormElement>;
} {
  const gt = useGT();
  const addComposerDraftReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  // Capture drops before the editor; mention handlers own native propagation and moves.
  const composerMentionDragHandlers = makeComposerMentionDragHandlers({
    insertMentionAtEnd: (text) => insertTextAtEnd(text, { ensureLeadingBoundary: true }),
    insertPullRequestAtEnd: (pullRequest) => {
      const comment = buildPullRequestReferenceContext(pullRequest);
      const inserted = insertTextAtEnd(
        `${formatInlineContextReference(reviewCommentContextReference(comment))} `,
        { ensureLeadingBoundary: true },
      );
      if (inserted) {
        addComposerDraftReviewComment(composerDraftTarget, comment, { appendReference: false });
      }
      return inserted;
    },
    setDragActive: setIsDragOverComposer,
    onInsertRejected: () => {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The composer is busy; try again once it is ready.`,
      });
    },
  });

  const onComposerMentionDragLeaveCapture = (event: React.DragEvent<HTMLFormElement>) => {
    if (!dataTransferHasComposerMention(event.dataTransfer.types)) return;
    event.stopPropagation();
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
    setIsDragOverComposer(false);
  };

  // Escape can cancel without dragleave; clear highlights on bubbling dragend.
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- window dragend listener clears the drop highlight when a drag is cancelled without dragleave
  useEffect(() => {
    if (!isDragOverComposer) return;
    const onWindowDragEnd = () => {
      setIsDragOverComposer(false);
    };
    window.addEventListener("dragend", onWindowDragEnd);
    return () => window.removeEventListener("dragend", onWindowDragEnd);
  }, [isDragOverComposer, setIsDragOverComposer]);

  return { composerMentionDragHandlers, onComposerMentionDragLeaveCapture };
}

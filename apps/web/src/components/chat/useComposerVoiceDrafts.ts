import { createPendingUserInputVoicePersistentDraft } from "../../questionAttachments";
import type { ScopedThreadRef, ThreadId } from "@liverary/contracts";
import { useLayoutEffect, useRef } from "react";
import {
  type DraftId,
  composerTargetKey,
  readComposerDraftPrompt,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { buildDraftThreadRouteParams, buildThreadRouteParams } from "../../threadRoutes";
import { type VoiceInputPersistentDraft } from "../../speech/useEnvironmentSpeechInput";
import type { useNavigate } from "@tanstack/react-router";
import { type usePendingUserInputDraft } from "./usePendingThreadRequests";
import { useStableCallback } from "../../hooks/useStableCallback";

export function useComposerVoiceDrafts({
  navigate,
  routeThreadRef,
  isDraft,
  label,
  activeThreadId,
  composerDraftTarget,
  questionAttachmentTarget,
  questionRequest,
  activePendingProgress,
  prompt,
  promptRef,
}: {
  readonly navigate: ReturnType<typeof useNavigate>;
  readonly routeThreadRef: ScopedThreadRef;
  readonly isDraft: boolean;
  readonly label: string | null;
  readonly activeThreadId: ThreadId | null;
  readonly composerDraftTarget: Parameters<typeof readComposerDraftPrompt>[0];
  readonly questionAttachmentTarget: DraftId | null;
  readonly questionRequest: Parameters<
    typeof usePendingUserInputDraft
  >[0]["activePendingUserInput"];
  readonly activePendingProgress: ReturnType<
    typeof usePendingUserInputDraft
  >["activePendingProgress"];
  readonly prompt: string;
  readonly promptRef: React.RefObject<string>;
}) {
  const { environmentId } = routeThreadRef;
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const openDraftRoute = () =>
    void (isDraft && typeof composerDraftTarget === "string"
      ? navigate({
          to: "/draft/$draftId",
          params: buildDraftThreadRouteParams(composerDraftTarget),
        })
      : navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(routeThreadRef),
        }));
  const activeQuestionForSpeech = activePendingProgress?.activeQuestion ?? null;
  const questionVoicePersistentDraft =
    questionAttachmentTarget &&
    activeThreadId &&
    questionRequest &&
    activePendingProgress &&
    activeQuestionForSpeech
      ? createPendingUserInputVoicePersistentDraft({
          environmentId,
          threadId: activeThreadId,
          requestId: questionRequest.requestId,
          question: activeQuestionForSpeech,
          questionIndex: activePendingProgress.questionIndex,
          onOpen: () =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(routeThreadRef),
            }),
        })
      : undefined;
  const persistentDraft: VoiceInputPersistentDraft | undefined = questionAttachmentTarget
    ? questionVoicePersistentDraft
    : {
        readStoredText: () => readComposerDraftPrompt(composerDraftTarget),
        commitStoredText: (text) => {
          const live = resolveLiveComposerDraftTarget(composerDraftTarget);
          if (live !== null) setComposerDraftPrompt(live, text);
        },
        // The route, not the draft target: a queued-message edit has a draft id but no route.
        open: openDraftRoute,
      };
  const citationVoiceDraft = persistentDraft
    ? {
        ownerScope: questionAttachmentTarget ?? composerDraftTargetKey,
        label,
        readPrompt: persistentDraft.readStoredText,
        commitPrompt: persistentDraft.commitStoredText,
        open: persistentDraft.open,
      }
    : undefined;
  const committedComposerDraftTargetRef = useRef(composerDraftTarget);
  const committedQuestionVoiceDraftRef = useRef<{
    readonly draftKey: string;
    readonly draft: VoiceInputPersistentDraft;
  } | null>(null);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- publishes the active question draft for citation saves that run during thread switches
  useLayoutEffect(() => {
    committedComposerDraftTargetRef.current = composerDraftTarget;
    committedQuestionVoiceDraftRef.current =
      questionAttachmentTarget && questionVoicePersistentDraft
        ? { draftKey: `${composerDraftTargetKey}\u0000answer`, draft: questionVoicePersistentDraft }
        : null;
  });
  // A question or another thread took the editor while a citation comment was
  // unsaved. Keep the comment in the prompt that comes back afterward.
  const saveCitationDraftToPrompt = (
    replacedValue: string,
    savedValue: string,
    draftKey: string,
  ) => {
    const previousQuestion = committedQuestionVoiceDraftRef.current;
    if (previousQuestion && previousQuestion.draftKey === draftKey) {
      if (previousQuestion.draft.readStoredText() !== replacedValue) return;
      previousQuestion.draft.commitStoredText(savedValue);
      return;
    }
    if (draftKey !== composerDraftTargetKey) {
      // The editor's layout effect runs before this component's, so the ref still holds the thread being left.
      const previousTarget = committedComposerDraftTargetRef.current;
      if (composerTargetKey(previousTarget) !== draftKey) return;
      const live = resolveLiveComposerDraftTarget(previousTarget);
      if (live === null || readComposerDraftPrompt(live) !== replacedValue) return;
      setComposerDraftPrompt(live, savedValue);
      return;
    }
    if (replacedValue !== prompt) return;
    if (promptRef.current === replacedValue) promptRef.current = savedValue;
    setComposerDraftPrompt(composerDraftTarget, savedValue);
  };
  const saveCitationDraftToPromptStable = useStableCallback(saveCitationDraftToPrompt);

  return { persistentDraft, citationVoiceDraft, saveCitationDraftToPromptStable };
}

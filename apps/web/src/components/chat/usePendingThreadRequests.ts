import { composerAttachmentLimitReason } from "./composerAttachmentFiles";
import { useMessages, msg } from "gt-react";
import { thrownErrorMessage } from "@liverary/client-runtime/errors";
import type { ThreadStructure } from "@liverary/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@liverary/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@liverary/contracts/baseSchemas";
import type {
  ProviderApprovalDecision,
  UserInputAttachments,
} from "@liverary/contracts/providerPolicy";
import {
  type PendingThreadRequests,
  questionAnswerModel,
  seedUserInputDraftAnswers,
  userInputDraftKey,
} from "@liverary/client-runtime/state/thread-requests";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@liverary/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  type ComposerThreadDraftState,
  type DraftId,
  useComposerDraftStore,
  composerTargetKey,
  EMPTY_THREAD_DRAFT,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import {
  getUploadedAttachments,
  refreshExpiredAttachmentUploads,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { composerDraftContentChanged } from "../../lib/composerDraftChanges";
import {
  buildPendingUserInputAnswers,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "@liverary/client-runtime/state/pending-user-input";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  withdrawDisplacedCustomAnswerFromPrompt,
  derivePendingUserInputProgress,
  answerContextRecords,
  projectPendingUserInputAnswer,
  threadContextsReferencedByAnswer,
} from "../../pendingUserInput";
import {
  changeQuestionAttachmentPreparation,
  hasActiveVoiceInputForQuestionRequest,
  moveDraftAttachments,
  questionAttachmentDraftId,
  setQuestionAttachmentsAside,
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import {
  derivePendingApprovals,
  derivePendingUserInputs,
  type PendingUserInput,
} from "../../session-logic";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { toastManager } from "../ui/toast";
import { returnPreparingComposerImagesFromThread } from "./preparingImageStore";

import { notifyIfDraftWorkPending } from "./pendingDraftWork";
import { m } from "~/i18n/messages";

const EMPTY_PENDING_USER_INPUT_ANSWERS: Record<string, PendingUserInputDraftAnswer> = {};
const NO_PENDING_REQUESTS = { approvals: [], userInputs: [] } as const;
const NO_PENDING_APPROVALS: ReturnType<typeof derivePendingApprovals> = [];
const NO_PENDING_USER_INPUTS: ReturnType<typeof derivePendingUserInputs> = [];

interface PendingUserInputDraftScope {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly activePendingUserInput: PendingUserInput | null;
  readonly supportsQuestionAttachments: boolean;
}

function pendingUserInputDraftKeys(scope: PendingUserInputDraftScope) {
  const { environmentId, activeThreadId, activePendingUserInput } = scope;
  return {
    requestKey: userInputDraftKey(environmentId, activeThreadId, activePendingUserInput?.requestId),
    questionKeys:
      activeThreadId && activePendingUserInput
        ? activePendingUserInput.questions.map((question) =>
            questionAttachmentDraftId(
              environmentId,
              activeThreadId,
              activePendingUserInput.requestId,
              question.id,
            ),
          )
        : [],
  };
}

const selectQuestionComposerDrafts =
  (keys: ReadonlyArray<string>) =>
  (state: { readonly draftsByThreadKey: Record<string, ComposerThreadDraftState> }) =>
    Object.fromEntries(keys.map((key) => [key, state.draftsByThreadKey[key]]));

const selectQuestionUploadsBlocked =
  (
    keys: ReadonlyArray<string>,
    questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
    environmentId: EnvironmentId,
  ) =>
  (state: ReturnType<typeof useAttachmentUploadStore.getState>) =>
    Object.fromEntries(
      keys.map((key) => {
        const draft = questionComposerDrafts[key];
        const attachments = draft ? [...draft.images, ...draft.files] : [];
        return [
          key,
          attachments.some((attachment) => {
            const upload = state.uploadsByImageId[attachment.id];
            return upload?.status !== "ready" || upload.environmentId !== environmentId;
          }),
        ];
      }),
    );

const selectQuestionPreparations =
  (keys: ReadonlyArray<string>) => (state: { readonly counts: Record<string, number> }) =>
    Object.fromEntries(keys.map((key) => [key, state.counts[key] ?? 0]));

function deriveActivePendingDraft(
  scope: PendingUserInputDraftScope,
  questionKeys: ReadonlyArray<DraftId>,
  storedPendingAnswerDrafts: Record<string, PendingUserInputDraftAnswer>,
  activePendingQuestionIndex: number,
  questionComposerDrafts: Record<string, ComposerThreadDraftState | undefined>,
  questionUploadsBlocked: Record<string, boolean>,
  questionPreparations: Record<string, number>,
) {
  const { activeThreadId, activePendingUserInput, supportsQuestionAttachments } = scope;
  // Suggested answers are shown until the user edits them; only edits are stored.
  const activePendingAnswerDrafts: Record<string, PendingUserInputDraftAnswer> =
    activePendingUserInput
      ? seedUserInputDraftAnswers(activePendingUserInput.questions, storedPendingAnswerDrafts)
      : storedPendingAnswerDrafts;
  const activePendingDraftAnswers =
    !activePendingUserInput || !activeThreadId
      ? EMPTY_PENDING_USER_INPUT_ANSWERS
      : Object.fromEntries(
          activePendingUserInput.questions.map((question, index) => {
            const key = questionKeys[index]!;
            const draft = questionComposerDrafts[key];
            const attachmentCount = draft ? draft.images.length + draft.files.length : 0;
            return [
              question.id,
              {
                ...activePendingAnswerDrafts[question.id],
                attachmentCount,
                attachmentsBlocked:
                  (attachmentCount > 0 && !supportsQuestionAttachments) ||
                  (questionPreparations[key] ?? 0) > 0 ||
                  questionUploadsBlocked[key] === true,
              },
            ];
          }),
        );
  const activePendingProgress = activePendingUserInput
    ? derivePendingUserInputProgress(
        activePendingUserInput.questions,
        activePendingDraftAnswers,
        activePendingQuestionIndex,
      )
    : null;
  return { activePendingDraftAnswers, activePendingProgress };
}

// Request callbacks read drafts when called, so the chat view never subscribes to them.
function readPendingUserInputDraft(scope: PendingUserInputDraftScope) {
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const questionComposerDrafts = selectQuestionComposerDrafts(keys)(
    useComposerDraftStore.getState(),
  );
  return deriveActivePendingDraft(
    scope,
    keys,
    usePendingUserInputAnswers.getState()[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
    usePendingUserInputQuestionIndex.getState()[requestKey] ?? 0,
    questionComposerDrafts,
    selectQuestionUploadsBlocked(
      keys,
      questionComposerDrafts,
      scope.environmentId,
    )(useAttachmentUploadStore.getState()),
    selectQuestionPreparations(keys)(useQuestionAttachmentPreparation.getState()),
  );
}

function setPendingQuestionIndex(requestKey: string, nextQuestionIndex: number) {
  usePendingUserInputQuestionIndex.setState((existing) => ({
    ...existing,
    [requestKey]: nextQuestionIndex,
  }));
}

/**
 * The open question's answers, position and progress. These change on every keystroke, so
 * the composer subscribes to them rather than the chat view.
 */
export function usePendingUserInputDraft(
  scope: PendingUserInputDraftScope & { readonly composerDraftTarget: ComposerThreadTarget },
) {
  const { activePendingUserInput, environmentId, activeThreadId, composerDraftTarget } = scope;
  const { requestKey, questionKeys: keys } = pendingUserInputDraftKeys(scope);
  const storedPendingAnswerDrafts = usePendingUserInputAnswers(
    (state) => state[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
  );
  const activePendingQuestionIndex = usePendingUserInputQuestionIndex(
    (state) => state[requestKey] ?? 0,
  );
  const questionComposerDrafts = useComposerDraftStore(
    useShallow(selectQuestionComposerDrafts(keys)),
  );
  const questionUploadsBlocked = useAttachmentUploadStore(
    useShallow(selectQuestionUploadsBlocked(keys, questionComposerDrafts, scope.environmentId)),
  );
  const questionPreparations = useQuestionAttachmentPreparation(
    useShallow(selectQuestionPreparations(keys)),
  );
  const { activePendingDraftAnswers, activePendingProgress } = deriveActivePendingDraft(
    scope,
    keys,
    storedPendingAnswerDrafts,
    activePendingQuestionIndex,
    questionComposerDrafts,
    questionUploadsBlocked,
    questionPreparations,
  );
  const questionAttachmentTarget = activePendingProgress?.activeQuestion
    ? (keys[activePendingProgress.questionIndex] ?? null)
    : null;
  const questionDraft = questionAttachmentTarget
    ? (questionComposerDrafts[questionAttachmentTarget] ?? EMPTY_THREAD_DRAFT)
    : null;

  // In the order the text went into the thread draft, which is how a copy is found again.
  const displacedAnswers = useRef<
    Array<{
      readonly draft: string;
      readonly key: string;
      readonly text: string;
      readonly attachmentIds: ReadonlyArray<string>;
    }>
  >([]);
  // This hook outlives a thread switch, and each thread has its own draft.
  const displacedDraftKey = composerTargetKey(composerDraftTarget);

  const onSelectActivePendingUserInputOption = (questionId: string, optionValue: string) => {
    if (!activePendingUserInput) {
      return false;
    }
    const index = activePendingUserInput.questions.findIndex((entry) => entry.id === questionId);
    const question = activePendingUserInput.questions[index];
    if (!question) return false;
    // The option replaces the custom answer. Anything typed there is the user's text, so it
    // goes back to the thread draft instead of vanishing, with what was attached to it.
    const displacedAnswer = seedUserInputDraftAnswers(
      [question],
      usePendingUserInputAnswers.getState()[requestKey] ?? EMPTY_PENDING_USER_INPUT_ANSWERS,
    )[questionId]?.customAnswer;
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(currentPrompt, displacedAnswer);
    const questionTarget = keys[index];
    // The answer can be attachments alone, so they leave the question with or without text.
    // Without room for them the option is not taken: they would be sent with it.
    const attachmentIds =
      activeThreadId && questionTarget
        ? setQuestionAttachmentsAside(questionTarget, composerDraftTarget, {
            environmentId,
            threadId: activeThreadId,
          })
        : [];
    if (attachmentIds === null) {
      toastManager.add({
        type: "error",
        title: m(msg("The attachment limit has been reached.")),
        data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
      });
      return false;
    }
    if (nextPrompt !== currentPrompt) {
      useComposerDraftStore.getState().setPrompt(composerDraftTarget, nextPrompt);
      displacedAnswers.current.push({
        draft: displacedDraftKey,
        key: `${requestKey}:${questionId}`,
        text: displacedAnswer ?? "",
        attachmentIds,
      });
      toastManager.add({
        type: "info",
        title: m(msg("Your typed text was set aside")),
        description: m(msg("It will be back in the composer once the question is answered.")),
        data: { threadRef: activeThreadId ? { environmentId, threadId: activeThreadId } : null },
      });
      if (questionTarget) {
        const store = useComposerDraftStore.getState();
        store.addThreadContexts(
          composerDraftTarget,
          threadContextsReferencedByAnswer(
            displacedAnswer ?? "",
            store.getComposerDraft(questionTarget)?.threadContexts ?? [],
          ),
          { appendReference: false },
        );
      }
    }
    usePendingUserInputAnswers.setState((existing) => ({
      ...existing,
      [requestKey]: {
        ...existing[requestKey],
        [questionId]: togglePendingUserInputOptionSelection(
          question,
          existing[requestKey]?.[questionId],
          optionValue,
        ),
      },
    }));
    return true;
  };

  // Undo can put set-aside text back into the answer; left in the draft too, it is sent twice.
  const withdrawRestoredAnswer = (questionId: string, value: string) => {
    const key = `${requestKey}:${questionId}`;
    const entries = displacedAnswers.current;
    const index = entries.findLastIndex(
      (entry) =>
        entry.draft === displacedDraftKey &&
        entry.key === key &&
        entry.text.trim() === value.trim(),
    );
    const displaced = entries[index];
    if (displaced === undefined) return;
    const later = entries
      .slice(index + 1)
      .filter((entry) => entry.draft === displaced.draft)
      .map((entry) => entry.text);
    displacedAnswers.current = entries.filter((entry) => entry !== displaced);
    const currentPrompt =
      useComposerDraftStore.getState().getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = withdrawDisplacedCustomAnswerFromPrompt(
      currentPrompt,
      displaced.text,
      later,
    );
    if (nextPrompt !== currentPrompt)
      useComposerDraftStore.getState().setPrompt(composerDraftTarget, nextPrompt);
    if (activeThreadId && activePendingUserInput && displaced.attachmentIds.length > 0) {
      const questionTarget = questionAttachmentDraftId(
        environmentId,
        activeThreadId,
        activePendingUserInput.requestId,
        questionId,
      );
      const ids = new Set(displaced.attachmentIds);
      const moved = moveDraftAttachments(composerDraftTarget, questionTarget, ids);
      for (const id of moved) ids.delete(id);
      // Images set aside while preparing finish, or are still preparing, in the thread draft.
      if (ids.size > 0) {
        const thread = { environmentId, threadId: activeThreadId };
        for (const id of moveDraftAttachments(thread, questionTarget, ids)) ids.delete(id);
        const preparing = returnPreparingComposerImagesFromThread(thread, questionTarget, ids);
        changeQuestionAttachmentPreparation(questionTarget, preparing.length);
      }
    }
  };

  const onChangeActivePendingUserInputCustomAnswer = useStableCallback(
    (questionId: string, value: string) => {
      if (!activePendingUserInput) {
        return;
      }
      const question = activePendingUserInput.questions.find((entry) => entry.id === questionId);
      if (!question || question.allowCustomAnswer === false) {
        return;
      }
      withdrawRestoredAnswer(questionId, value);
      usePendingUserInputAnswers.setState((existing) => ({
        ...existing,
        [requestKey]: {
          ...existing[requestKey],
          [questionId]: setPendingUserInputCustomAnswer(
            question,
            existing[requestKey]?.[questionId],
            value,
          ),
        },
      }));
    },
  );

  const onPreviousActivePendingUserInputQuestion = useStableCallback(() => {
    const { activePendingProgress } = readPendingUserInputDraft(scope);
    if (!activePendingProgress) return;
    setPendingQuestionIndex(requestKey, Math.max(activePendingProgress.questionIndex - 1, 0));
  });

  return {
    activePendingQuestionIndex,
    activePendingDraftAnswers,
    activePendingProgress,
    questionAttachmentTarget,
    questionAttachmentKeys: keys,
    questionDraft,
    onSelectActivePendingUserInputOption,
    onChangeActivePendingUserInputCustomAnswer,
    onPreviousActivePendingUserInputQuestion,
  };
}

export function usePendingThreadRequests(input: {
  readonly environmentId: EnvironmentId;
  readonly activeThreadId: ThreadId | null;
  readonly serverProjection: Pick<ThreadStructure, "thread"> | null;
  /** The thread's pending requests, read apart from `serverProjection` so tool calls leave it be. */
  readonly pendingRequests: PendingThreadRequests | null;
  readonly supportsQuestionAttachments: boolean;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly setThreadError: (threadId: ThreadId, error: string | null) => void;
}) {
  const m = useMessages();
  const {
    environmentId,
    activeThreadId,
    serverProjection,
    pendingRequests: threadPendingRequests,
    supportsQuestionAttachments,
    composerDraftTarget,
    setThreadError,
  } = input;
  const respondToThreadApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissThreadUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const userInputResponsesInFlight = useRef(new Set<string>());
  const [respondingRequestIds, setRespondingRequestIds] = useState<RuntimeRequestId[]>([]);
  const [respondingUserInputKeys, setRespondingUserInputKeys] = useState<readonly string[]>([]);
  const pendingRequests =
    serverProjection !== null &&
    serverProjection.thread.id === activeThreadId &&
    threadPendingRequests !== null
      ? threadPendingRequests
      : NO_PENDING_REQUESTS;
  // The projection changes on every streamed event, so shared empties keep the
  // composer and approval panel from re-rendering while nothing is pending.
  const pendingApprovals =
    pendingRequests.approvals.length === 0
      ? NO_PENDING_APPROVALS
      : derivePendingApprovals(pendingRequests.approvals);
  const pendingUserInputs =
    pendingRequests.userInputs.length === 0
      ? NO_PENDING_USER_INPUTS
      : derivePendingUserInputs(pendingRequests.userInputs);
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const activePendingRequestKey = userInputDraftKey(
    environmentId,
    activeThreadId,
    activePendingUserInput?.requestId,
  );
  const draftScope = {
    environmentId,
    activeThreadId,
    activePendingUserInput,
    supportsQuestionAttachments,
  };
  const activePendingIsResponding = respondingUserInputKeys.includes(activePendingRequestKey);
  const activePendingApproval = pendingApprovals[0] ?? null;

  const onRespondToApproval = async (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
    feedback?: string,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    if (
      pendingApprovals.find((approval) => approval.requestId === requestId)?.responseCapability !==
      "live"
    )
      return;

    setRespondingRequestIds((existing) =>
      existing.includes(requestId) ? existing : [...existing, requestId],
    );
    const result = await respondToThreadApproval({
      environmentId,
      input: {
        threadId: activeThreadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThreadId,
        thrownErrorMessage(error, m) ?? m(msg("Failed to submit approval decision.")),
      );
    }
    setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
    return result;
  };
  const onRespondToApprovalStable = useStableCallback(onRespondToApproval);

  // Answering and dismissing compete for the same request, including while uploads are prepared.
  const runUserInputAction = <A>(key: string, action: () => Promise<A>) => {
    const active = userInputResponsesInFlight.current;
    if (active.has(key)) return;
    active.add(key);
    setRespondingUserInputKeys([...active]);
    return action().finally(() => {
      active.delete(key);
      setRespondingUserInputKeys([...active]);
    });
  };

  const onRespondToUserInput = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    const pendingInput = pendingUserInputs.find((input) => input.requestId === requestId);
    if (!pendingInput || pendingInput.responseCapability === "not_resumable") return;
    const answerDraftKey = userInputDraftKey(environmentId, activeThreadId, requestId);
    const answerDraftBeforePreparation = usePendingUserInputAnswers.getState()[answerDraftKey];
    const prepareAndRespond = async () => {
      const attachmentsByQuestionId = new Map<string, UserInputAttachments[string]>();
      const providerAnswers = { ...answers };
      const threadDraft = useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);
      const pick =
        typeof composerDraftTarget !== "string" &&
        threadDraft?.modelSelectionExplicit &&
        threadDraft.activeProvider
          ? threadDraft.modelSelectionByProvider[threadDraft.activeProvider]
          : undefined;
      const questionDrafts = pendingInput.questions.map((question) => {
        const target = questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          requestId,
          question.id,
        );
        const draft = useComposerDraftStore.getState().getComposerDraft(target);
        return { question, target, draft };
      });
      const reason = composerAttachmentLimitReason(
        questionDrafts.flatMap(({ draft }) => (draft ? [...draft.images, ...draft.files] : [])),
        m,
      );
      if (reason) {
        setThreadError(activeThreadId, reason);
        return;
      }
      for (const { question, target, draft } of questionDrafts) {
        if ((useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0) return;
        // A skipped optional question has no entry and must not gain an undefined one.
        if (Object.hasOwn(answers, question.id)) {
          providerAnswers[question.id] = projectPendingUserInputAnswer(
            answers[question.id],
            answerContextRecords(draft, threadDraft),
          );
        }
        const attachments = draft ? [...draft.images, ...draft.files] : [];
        if (attachments.length === 0) continue;
        await refreshExpiredAttachmentUploads({
          environmentId,
          images: attachments,
          draftTarget: target,
        });
        if (
          composerDraftContentChanged(
            draft,
            useComposerDraftStore.getState().getComposerDraft(target),
          )
        ) {
          setThreadError(
            activeThreadId,
            m(msg("Answer changed while preparing attachments. Review it and send again.")),
          );
          return;
        }
        const uploaded = getUploadedAttachments({ environmentId, images: attachments });
        if (!uploaded) {
          setThreadError(
            activeThreadId,
            m(msg("Wait for attachments to finish uploading, or remove failed uploads.")),
          );
          return;
        }
        attachmentsByQuestionId.set(question.id, uploaded as UserInputAttachments[string]);
      }
      if (
        usePendingUserInputAnswers.getState()[answerDraftKey] !== answerDraftBeforePreparation ||
        questionDrafts.some(
          ({ target, draft }) =>
            (useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0 ||
            composerDraftContentChanged(
              draft,
              useComposerDraftStore.getState().getComposerDraft(target),
            ),
        )
      ) {
        setThreadError(
          activeThreadId,
          m(msg("Answer changed while preparing attachments. Review it and send again.")),
        );
        return;
      }
      if (questionDrafts.some(({ target }) => notifyIfDraftWorkPending(target, m))) return;
      const result = await respondToThreadUserInput({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          answers: providerAnswers,
          ...questionAnswerModel(pendingInput, serverProjection?.thread.modelSelection, pick),
          ...(attachmentsByQuestionId.size > 0
            ? { attachmentsByQuestionId: Object.fromEntries(attachmentsByQuestionId) }
            : {}),
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThreadId,
          thrownErrorMessage(error, m) ?? m(msg("Failed to submit user input.")),
        );
      }
      return result;
    };
    return runUserInputAction(answerDraftKey, prepareAndRespond);
  };

  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    if (!pendingUserInputs.some((input) => input.requestId === requestId && input.dismissible))
      return;
    return runUserInputAction(
      userInputDraftKey(environmentId, activeThreadId, requestId),
      async () => {
        const result = await dismissThreadUserInput({
          environmentId,
          input: { threadId: activeThreadId, requestId },
        });
        if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
          const error = squashAtomCommandFailure(result);
          setThreadError(
            activeThreadId,
            thrownErrorMessage(error, m) ?? m(msg("Failed to dismiss the question.")),
          );
        }
        return result;
      },
    );
  };
  const onDismissUserInputStable = useStableCallback(onDismissUserInput);

  const onAdvanceActivePendingUserInput = () => {
    if (!activePendingUserInput || activePendingUserInput.responseCapability === "not_resumable") {
      return;
    }
    const { activePendingProgress, activePendingDraftAnswers } =
      readPendingUserInputDraft(draftScope);
    if (!activePendingProgress) return;
    if (
      activeThreadId &&
      activePendingProgress.activeQuestion &&
      notifyIfDraftWorkPending(
        questionAttachmentDraftId(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          activePendingProgress.activeQuestion.id,
        ),
        m,
      )
    ) {
      return;
    }
    if (activePendingProgress.isLastQuestion) {
      if (
        activeThreadId &&
        hasActiveVoiceInputForQuestionRequest(
          environmentId,
          activeThreadId,
          activePendingUserInput.requestId,
          activePendingUserInput.questions,
        )
      ) {
        return;
      }
      const answers = buildPendingUserInputAnswers(
        activePendingUserInput.questions,
        activePendingDraftAnswers,
      );
      if (answers) {
        void onRespondToUserInput(activePendingUserInput.requestId, answers);
      }
      return;
    }
    if (!activePendingProgress.canAdvance) return;
    setPendingQuestionIndex(activePendingRequestKey, activePendingProgress.questionIndex + 1);
  };
  const onAdvanceActivePendingUserInputStable = useStableCallback(onAdvanceActivePendingUserInput);

  return {
    pendingApprovals,
    activePendingApproval,
    activePendingUserInput,
    respondingRequestIds,
    onRespondToApproval: onRespondToApprovalStable,
    onAdvanceActivePendingUserInput,
    questions: {
      activeKey: activePendingRequestKey,
      pendingUserInputs,
      isResponding: activePendingIsResponding,
      onAdvance: onAdvanceActivePendingUserInputStable,
      onDismiss: onDismissUserInputStable,
    },
  };
}

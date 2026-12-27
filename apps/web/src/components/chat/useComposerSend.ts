import * as Equal from "effect/Equal";
import { useMessages, msg } from "gt-react";
import { isForkComposerCommand, parseSideChatCommand } from "@liverary/shared/composerTrigger";
import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import { armFreshSession, readFreshSessionArm } from "./freshSessionArms";
import {
  mergeDirectPreviewAnnotation,
  shouldDockDraftHeroForSubmission,
  deriveComposerSendState,
  formatOutgoingPrompt,
  planComposerTurn,
  deriveComposerSendTitle,
  snapshotComposerSend,
  withMessageContext,
  messageContextForSend,
  type ComposerSendSnapshot,
} from "../ChatView.logic";
import { isUsageLimitsCommand } from "@liverary/shared/usageLimits";
import { AuthOrchestrationOperateScope } from "@liverary/contracts/auth";
import type { EnvironmentId, ThreadId } from "@liverary/contracts/baseSchemas";
import type {
  ResponseContextRecord,
  ThreadContextRecord,
} from "@liverary/contracts/composerContext";
import {
  declinePendingApprovals,
  sendApprovalFeedback,
} from "@liverary/client-runtime/state/thread-requests";
import { scopedThreadKey, scopeThreadRef } from "@liverary/client-runtime/environment";
import { type SetStateAction, useRef, type Dispatch } from "react";
import { settlePromise, squashAtomCommandFailure } from "@liverary/client-runtime/state/runtime";
import { type ComposerSubmissionIntent } from "../../composer-logic";
import { useNavigate } from "@tanstack/react-router";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { readPendingWorkspaceDefault } from "../../lib/draftWorkspaceDefaults";
import {
  composerTargetKey,
  type ComposerThreadDraftState,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
  composerDraftHasNonPromptContent,
  readComposerDraft,
} from "../../composerDraftStore";
import {
  collectInlineContextIds,
  ensureInlineContextReferences,
  formatInlineContextReference,
} from "@liverary/client-runtime/composer-editor/inline-context-references";
import {
  previewAnnotationContextReference,
  responseContextReference,
} from "../../lib/composerContextRecords";
import { useAtomCommand } from "../../state/use-atom-command";
import { vcsEnvironment } from "../../state/vcs";
import { runMobileComposerTransition } from "./draftHeroTransition";
import { useStableCallback } from "../../hooks/useStableCallback";
import { environmentPresentations } from "../../state/presentation";
import {
  approvalRedirectNotice,
  loadBalancingSendWarning,
  multipleModelSendBlock,
  referencedThreadContexts,
} from "./composerSend.logic";
import {
  composerDraftContentChanged,
  composerSendSettingsChanged,
  sameDraftWorkspace,
} from "../../lib/composerDraftChanges";
import { useMultipleModelSend } from "./useMultipleModelSend";
import type { SideChatMessage } from "./useSideChat";
import {
  FORK_UNAVAILABLE,
  type ComposerDispatchMode,
  type ForkLatest,
  resolveComposerTextCommand,
} from "@liverary/client-runtime/state/composer-dispatch";
import {
  readAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  releaseSubmittedDraftAttachments,
} from "../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { countPreparingComposerImages } from "./preparingImageStore";
import { holdComposerSend, watchComposerSendEdits } from "./preparingComposerImages";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { readEnvironmentScope } from "../../state/session";
import { ensureWorktreeLayoutApproved } from "../../worktreeLayoutApproval";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextsOutsideEnvironment,
} from "@liverary/shared/composerContextReferences";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  resolveMultipleModelTargets,
  prepareTurnAttachments,
  restoreComposerDraft,
  type ComposerTurn,
  type PreparedTurn,
  warnExpiredContexts,
  liveAttachmentCapabilities,
} from "./chatViewSend";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@liverary/client-runtime/state/shell";
import type { ProviderInstanceEntry } from "../../providerInstances";
import type { useLogicalProjectEnvironments } from "../../hooks/useLogicalProjectEnvironments";
import type { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import type { usePendingThreadRequests } from "./usePendingThreadRequests";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { useUsageLimitsPanel } from "./useUsageLimitsPanel";
import type { useWorktreeSetup } from "./useWorktreeSetup";
import { shouldSteerQueuedEdit } from "./composerSubmission";
import type { ChatComposerHandle } from "../../composerHandleContext";
import type { useComposerFeedback } from "./ComposerFeedback";
import { pendingDraftWork } from "./pendingDraftWork";
import { useSingleModelSend, type SingleModelSendInput } from "./useSingleModelSend";

const ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE = 3;

function readEnvironmentPresentation(environmentId: EnvironmentId) {
  return appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId);
}

// The reply leads the message, so its card sits above the text it is about. Text that
// already points at that response, from a pasted card, keeps its one reference.
function withReplyReference(prompt: string, replyTo: ResponseContextRecord | null) {
  return replyTo && !collectInlineContextIds(prompt).includes(replyTo.contextId)
    ? `${formatInlineContextReference(responseContextReference(replyTo))} ${prompt}`
    : prompt;
}

type SendContext = ReturnType<ChatComposerHandle["getSendContext"]>;
type DirectAnnotation = Parameters<typeof mergeDirectPreviewAnnotation>[0]["direct"];

function messageDraft(
  context: SendContext,
  prompt: string,
  replyTo: ResponseContextRecord | null,
  direct?: DirectAnnotation,
) {
  // A direct annotation can be sent before its reference reaches the editor.
  const text = direct
    ? ensureInlineContextReferences(prompt, [previewAnnotationContextReference(direct.annotation)])
    : prompt;
  return {
    ...mergeDirectPreviewAnnotation({
      images: context.images,
      fileCount: context.files.length,
      previewAnnotations: context.previewAnnotations,
      direct,
    }),
    prompt: withReplyReference(text, replyTo),
    replyTo,
    files: context.files,
    terminalContexts: context.terminalContexts,
    reviewComments: context.reviewComments,
    threadContexts: context.threadContexts,
    environmentContexts: context.environmentContexts,
  };
}

function draftSendContent(draft: ReturnType<typeof messageDraft>) {
  return deriveComposerSendState({
    prompt: draft.prompt,
    imageCount: draft.images.length + draft.files.length,
    terminalContexts: draft.terminalContexts,
    elementContextCount:
      draft.previewAnnotations.length +
      draft.reviewComments.length +
      draft.threadContexts.length +
      draft.environmentContexts.length,
  });
}

type PendingThreadRequests = ReturnType<typeof usePendingThreadRequests>;
type LocalDispatchState = ReturnType<typeof useLocalDispatchState>;
type DraftEnvironmentRouting = ReturnType<typeof useDraftEnvironmentRouting>;
type UsageLimitsPanel = ReturnType<typeof useUsageLimitsPanel>;

interface ComposerSendInput extends SingleModelSendInput {
  readonly workspaceMissing: boolean;
  readonly activeThread: EnvironmentThreadShell | undefined;
  readonly activeProject: EnvironmentProject | null;
  readonly activeProjectIsScratch: boolean;
  readonly hasMessages: boolean;
  /** Undefined until the project folder's Git status has loaded. */
  readonly knownIsGitRepo: boolean | undefined;
  readonly logicalProjectEnvironments: ReturnType<typeof useLogicalProjectEnvironments>;
  readonly providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly composerFeedback: Pick<
    ReturnType<typeof useComposerFeedback>,
    "submitFeedback" | "isFeedbackInFlight"
  >;
  readonly queuedRunEdit: ReturnType<typeof useQueuedRunEdit>;
  readonly sendDisabledReason: string | null;
  readonly activeEnvironmentUnavailable: boolean;
  readonly isSendBusy: boolean;
  readonly sendQueuesBehindSetup: boolean;
  readonly isDraftHeroState: boolean;
  readonly panelAnimationsActive: boolean;
  readonly panelAnimationDurationMs: number;
  readonly keepFullHistory: boolean;
  /** `/clear` can arm a fresh session on this thread. */
  readonly freshSessionAvailable: boolean;
  readonly onForkLatest: ForkLatest | undefined;
  readonly resumeCompactionTokens: number | null;
  readonly onUsageLimitsCommand: UsageLimitsPanel["open"] | undefined;
  readonly draftRouting: Pick<
    DraftEnvironmentRouting,
    "needsLoadBalancing" | "loadBalancing" | "refreshBeforeSend" | "readPendingEnvironmentChange"
  >;
  readonly threadRequests: Pick<
    PendingThreadRequests,
    | "pendingApprovals"
    | "respondingRequestIds"
    | "activePendingUserInput"
    | "onAdvanceActivePendingUserInput"
    | "onRespondToApproval"
  >;
  readonly beginLocalDispatch: LocalDispatchState["beginLocalDispatch"];
  readonly resetLocalDispatch: LocalDispatchState["resetLocalDispatch"];
  readonly beginWorktreeSetup: ReturnType<typeof useWorktreeSetup>["begin"];
  readonly captureDraftHeroComposerRect: () => void;
  readonly setDockedDraftHeroThreadKey: Dispatch<SetStateAction<string | null>>;
  readonly setSetupQueueSendThreadKey: Dispatch<SetStateAction<string | null>>;
  /** Resolves true once the side chat started and got the message. */
  readonly onSideChat?: ((message: SideChatMessage | undefined) => Promise<boolean>) | undefined;
  /** Refuses `/side` with this reason and keeps the draft. */
  readonly sideChatDisabledReason: string | null;
}

/** Route commands, answers and side chats before committing a draft to a turn. */
export function useComposerSend(input: ComposerSendInput) {
  const m = useStableCallback(useMessages());
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    activeThread,
    activeThreadBranch,
    activeProject,
    activeProjectIsScratch,
    hasMessages,
    isLocalDraftThread,
    knownIsGitRepo,
    phase,
    sendEnvMode,
    logicalProjectEnvironments,
    providerInstanceEntries,
    composerRef,
    composerDraftTarget,
    promptRef,
    composerFeedback: { isFeedbackInFlight, submitFeedback },
    queuedRunEdit,
    sendDisabledReason,
    activeEnvironmentUnavailable,
    isSendBusy,
    sendQueuesBehindSetup,
    isDraftHeroState,
    panelAnimationsActive,
    panelAnimationDurationMs,
    keepFullHistory,
    freshSessionAvailable,
    onForkLatest,
    resumeCompactionTokens,
    onUsageLimitsCommand,
    draftRouting: {
      needsLoadBalancing,
      loadBalancing,
      refreshBeforeSend,
      readPendingEnvironmentChange,
    },
    threadRequests: {
      activePendingUserInput,
      onAdvanceActivePendingUserInput,
      onRespondToApproval,
    },
    beginLocalDispatch,
    resetLocalDispatch,
    beginWorktreeSetup,
    captureDraftHeroComposerRect,
    setDockedDraftHeroThreadKey,
    setSetupQueueSendThreadKey,
    setThreadError,
    onSideChat,
    sideChatDisabledReason,
  } = input;
  const activeThreadKey = activeThread
    ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
    : null;
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const refreshLocalStatus = useAtomCommand(vcsEnvironment.refreshLocalStatusForPicker, {
    reportFailure: false,
  });
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const clearComposerDraftContent = useComposerDraftStore((store) => store.clearComposerContent);
  const navigate = useNavigate();
  const sendToSingleModel = useSingleModelSend(input);
  const sendToMultipleModels = useMultipleModelSend(input);
  const { sendInFlight: sendInFlightRef } = draftSendState(routeThreadKey);
  const composerSendGenerationRef = useRef(0);
  const submittedDraftRef = useRef<ComposerThreadDraftState | null>(null);
  const environmentUnavailableSendToastSlotRef = useRef(0);
  // A send awaits uploads before it declines, so it reads the approvals pending by then.
  const readApprovals = useStableCallback(() => input.threadRequests);

  const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
  // A question or queued edit can take the same thread's composer while the send is in flight.
  const isSendingDraftOpen = () =>
    isCurrentRouteThread() &&
    composerRef.current?.getAttachmentTargetKey() === composerTargetKey(composerDraftTarget);

  const readDraft = () => useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);

  const startDraftAttachmentUploads = (
    attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
  ) => {
    for (const attachment of attachments) {
      const upload =
        readAttachmentUpload(attachment.id)?.status === "failed"
          ? retryAttachmentUpload
          : startAttachmentUpload;
      upload({ environmentId, image: attachment, draftTarget: composerDraftTarget });
    }
  };
  const warnStrandedThreadContext = (text: string, records: ReadonlyArray<ThreadContextRecord>) => {
    const strandedThread = threadContextsOutsideEnvironment({
      text,
      records,
      environmentId,
      linkedEnvironments,
    })[0];
    if (!strandedThread) return false;
    const owner =
      readEnvironmentPresentation(strandedThread.environmentId)?.entry.target.label ?? null;
    toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(msg("Attached thread is on another machine")),
        description:
          owner === null
            ? m(
                msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to its machine to send.`,
              )
            : m(
                msg`This machine's agent can't read "${{ title: strandedThread.title }}". Remove it, or switch back to ${{ owner }} to send.`,
              ),
      }),
    );
    return true;
  };

  const sendSideChat = async (
    threadId: ThreadId,
    sendCtx: SendContext,
    promptAtSend: string,
    sidePrompt: string,
    start: NonNullable<ComposerSendInput["onSideChat"]>,
  ) => {
    const draft = messageDraft(sendCtx, sidePrompt, readDraft()?.replyTo ?? null);
    const content = draftSendContent(draft);
    const hasSendableContent = content.hasSendableContent || draft.replyTo !== null;
    // An answer's text and attachments live in the question's draft, apart from this one.
    if (
      sendCtx.answeringPendingUserInput &&
      (content.hasAttachedContext || draft.replyTo !== null)
    ) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Side chat not started")),
          description: m(msg("Remove the attachments and context, then send it again.")),
        }),
      );
      return;
    }
    if (warnStrandedThreadContext(draft.prompt, draft.threadContexts)) return;
    const snapshot = snapshotComposerSend({
      ...draft,
      sendableTerminalContexts: content.sendableTerminalContexts,
    });
    const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files);
    if (capabilities.fileBlockReason !== null) {
      setThreadError(threadId, capabilities.fileBlockReason);
      return;
    }
    const sendsDraft = hasSendableContent && !sendCtx.answeringPendingUserInput;
    sendInFlightRef.current = true;
    if (capabilities.supportsAttachmentUploads) startDraftAttachmentUploads(snapshot.attachments);
    // Cleared at send, like a regular message, so nothing in it can change or vanish mid-start.
    if (sendsDraft) {
      clearComposerDraftContent(composerDraftTarget);
      if (isCurrentRouteThread()) {
        writeToEditor("");
      }
    }
    const started = await settlePromise(async () => {
      if (!hasSendableContent) return start(undefined);
      const attachments = await prepareTurnAttachments({
        environmentId,
        attachments: snapshot.attachments,
        usesAttachmentUploads: capabilities.supportsAttachmentUploads,
        draftTarget: composerDraftTarget,
      });
      // `start` forks the thread on screen, which may have changed during the upload.
      if (!isCurrentRouteThread()) return false;
      return start({
        attachments,
        draftAttachments: snapshot.attachments,
        ...withMessageContext({
          text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
          context: messageContextForSend(snapshot, attachments),
        }),
        titleSeed: deriveComposerSendTitle(snapshot),
      });
    }).finally(() => {
      sendInFlightRef.current = false;
    });
    const startedOk = started._tag === "Success" && started.value;
    if (started._tag === "Failure") {
      const error = squashAtomCommandFailure(started);
      setThreadError(
        threadId,
        error instanceof Error ? error.message : m(msg("Could not start a side chat.")),
      );
    }
    if (sendsDraft) {
      if (startedOk && capabilities.supportsAttachmentUploads) {
        releaseSubmittedDraftAttachments(snapshot.attachments);
      }
      // A restore clones the images first, so the sent previews can go either way.
      if (!startedOk)
        restoreComposerDraft(composerDraftTarget, { ...snapshot, draftText: promptAtSend });
      for (const image of snapshot.images) {
        if (image.previewUrl.startsWith("blob:")) URL.revokeObjectURL(image.previewUrl);
      }
      if (!startedOk && isSendingDraftOpen()) {
        const prompt = readDraft()?.prompt ?? promptAtSend;
        writeToEditor(prompt);
      }
      return;
    }
    // Answering a question, the composer shows the answer, which lives apart from this draft.
    if (startedOk && isCurrentRouteThread()) {
      if (!sendCtx.answeringPendingUserInput && promptRef.current === promptAtSend) {
        setComposerDraftPrompt(composerDraftTarget, "");
        promptRef.current = "";
      }
      composerRef.current?.resetCursorState();
    }
  };

  const notSentToastId = `chat-send-draft-not-sent:${draftId}`;
  // Auto balance can move a draft to another machine, and so to another key, while it stays open.
  const isStillOpen = () => currentRouteThreadKeyRef.current !== null;
  const reportDraftChangedBeforeSend = () => {
    const draft = draftId && useComposerDraftStore.getState().getDraftSession(draftId);
    // A second send can start the thread while the first one still waits.
    if (!draft || draft.promotedTo) return;
    if (!isStillOpen() || !activeThread) {
      toastManager.add({
        id: notSentToastId,
        ...stackedThreadToast({
          type: "warning",
          title: m(msg("Message not sent")),
          description: m(msg("Your new draft was kept.")),
          timeout: 0,
          actionProps: {
            children: m(msg("Open draft")),
            onClick: () => {
              void navigate({ to: "/draft/$draftId", params: { draftId } });
            },
          },
        }),
      });
      return;
    }
    setThreadError(
      activeThread.id,
      m(msg("Draft changed while preparing this message. Review it and send again.")),
    );
  };
  const trackModelGroup = () => {
    const group = draftFanoutSelectionsAtom(routeThreadKey);
    const submitted = appAtomRegistry.get(group);
    return () => !Equal.equals(submitted, appAtomRegistry.get(group));
  };
  const waitBeforeSend = async <T>(pending: Promise<T>) => {
    const finishWatching = watchComposerSendEdits(composerDraftTarget);
    const modelGroupChanged = trackModelGroup();
    sendInFlightRef.current = true;
    const outcome = await settlePromise(() => pending);
    sendInFlightRef.current = false;
    const watchedStatus = finishWatching();
    if (outcome._tag !== "Success") throw squashAtomCommandFailure(outcome);
    const draftStatus = watchedStatus === "ready" && modelGroupChanged() ? "edited" : watchedStatus;
    const sameRoute = currentRouteThreadKeyRef.current === routeThreadKey;
    if (draftStatus === "edited") reportDraftChangedBeforeSend();
    return { result: outcome.value, draftReady: draftStatus === "ready", sameRoute };
  };

  const trackSubmittedDraft = ({ promptAtSend, promptForSend }: ComposerTurn) => {
    const submittedDraft = readDraft();
    const workspace = draftId ? useComposerDraftStore.getState().getDraftSession(draftId) : null;
    const modelGroupChanged = trackModelGroup();
    const draftChangedDuringPreparation = () => {
      const draft = readDraft();
      return (
        (isCurrentRouteThread() && composerRef.current?.hasPendingAttachments() === true) ||
        composerDraftContentChanged(submittedDraft, draft) ||
        composerSendSettingsChanged(submittedDraft, draft) ||
        modelGroupChanged() ||
        (draftId != null &&
          !sameDraftWorkspace(workspace, useComposerDraftStore.getState().getDraftSession(draftId)))
      );
    };
    // Awaits after the preparation check can still race newer input, so only the sent content clears.
    const clearSubmittedComposer = (keepSavedUntil: Promise<unknown>) => {
      const sourceIsActive = isCurrentRouteThread();
      const targetKey = composerTargetKey(composerDraftTarget);
      if (
        countPreparingComposerImages(targetKey) > 0 ||
        pendingDraftWork.has(targetKey) ||
        (sourceIsActive &&
          promptRef.current !== promptAtSend &&
          promptRef.current !== promptForSend)
      ) {
        return false;
      }
      const cleared = clearComposerDraftContent(composerDraftTarget, {
        submitted: submittedDraft,
        keepSavedUntil,
      });
      if (cleared && draftId) submittedDraftRef.current = submittedDraft;
      if (cleared && sourceIsActive) {
        writeToEditor("");
      }
      return cleared;
    };
    return { draftChangedDuringPreparation, clearSubmittedComposer };
  };

  // Declining an approval must still reflect the prompt and attachments the user sent.
  const approvalDraftChanged = ({
    snapshot,
    promptAtSend,
    promptForSend,
    annotationImageId,
  }: ComposerTurn) => {
    const onCurrentThread = isCurrentRouteThread();
    if (onCurrentThread && composerRef.current?.hasPendingAttachments()) return true;
    const liveDraft = readDraft();
    const livePrompt = onCurrentThread ? promptRef.current : (liveDraft?.prompt ?? promptAtSend);
    if (livePrompt !== promptAtSend && livePrompt !== promptForSend) return true;
    if ((liveDraft?.replyTo ?? null) !== snapshot.replyTo) return true;
    const current =
      (onCurrentThread ? composerRef.current?.getSendContext() : undefined) ?? liveDraft;
    if (!current) return false;
    const liveAttachments = [...current.images, ...current.files];
    const matches = (attachments: ComposerSendSnapshot["attachments"]) =>
      liveAttachments.length === attachments.length &&
      liveAttachments.every((item, index) => item.id === attachments[index]?.id);
    if (matches(snapshot.attachments)) return false;
    // A direct annotation send writes its image and reference into the draft as it sends,
    // so the live draft may still lack them; anything else differing is a real edit.
    return (
      annotationImageId === undefined ||
      !matches(snapshot.attachments.filter((attachment) => attachment.id !== annotationImageId))
    );
  };

  const resolveSendApprovals = async (
    turn: ComposerTurn,
    approvalFeedbackTarget: PendingThreadRequests["pendingApprovals"][number] | undefined,
    attachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
    draftChangedDuringPreparation: () => boolean,
  ) => {
    const { thread, snapshot, context } = turn;
    const { attachments } = snapshot;
    // Declining is irreversible, so check any uploads before redirecting.
    if (attachments.length > 0) {
      const result = await settlePromise(() => attachmentsPromise);
      if (draftChangedDuringPreparation()) {
        setThreadError(
          thread.id,
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
        return false;
      }
      const uploadBlockReason =
        liveAttachmentCapabilities(environmentId, snapshot.files).fileBlockReason ??
        (result._tag === "Failure"
          ? m(msg("Retry or remove failed uploads before sending."))
          : null);
      if (uploadBlockReason !== null) {
        setThreadError(thread.id, uploadBlockReason);
        return false;
      }
    }
    // Never decline an approval from a thread the user navigated to during an upload.
    const { pendingApprovals, respondingRequestIds } = readApprovals();
    const approvalsToDecline = isCurrentRouteThread()
      ? pendingApprovals.filter((approval) =>
          context.shownPendingApprovalIds.includes(approval.requestId),
        )
      : [];
    if (!approvalFeedbackTarget && approvalsToDecline.length === 0) return true;
    const draftBeforeDecline = readDraft();
    const changedBeforeDecline = approvalDraftChanged(turn);
    const draftChangedAfterResponse = () =>
      approvalDraftChanged(turn) || readDraft() !== draftBeforeDecline;
    const approvalResponding = approvalsToDecline.some((approval) =>
      respondingRequestIds.includes(approval.requestId),
    );
    if (approvalFeedbackTarget) {
      if (attachments.length > 0 || messageContextForSend(snapshot) !== undefined) {
        setThreadError(
          thread.id,
          m(msg("Send approval feedback without attachments or added context.")),
        );
        return false;
      }
      if (changedBeforeDecline || approvalResponding || !isCurrentRouteThread()) return false;
      const sent = await sendApprovalFeedback(
        approvalFeedbackTarget,
        snapshot.messageText,
        onRespondToApproval,
      ).catch(() => false);
      if (sent && isCurrentRouteThread() && !draftChangedAfterResponse()) {
        promptRef.current = "";
        clearComposerDraftContent(composerDraftTarget);
        composerRef.current?.resetCursorState();
      }
      return false;
    }
    const pendingIdsBeforeDecline = pendingApprovals.map((approval) => approval.requestId);
    const declined =
      !changedBeforeDecline &&
      !approvalResponding &&
      (await declinePendingApprovals(approvalsToDecline, onRespondToApproval).catch(() => false));
    const draftChanged = changedBeforeDecline || draftChangedAfterResponse();
    // An approval that arrived during the decline would block the redirect; keep the draft so
    // the next send declines it too.
    const approvalArrived = readApprovals().pendingApprovals.some(
      (approval) => !pendingIdsBeforeDecline.includes(approval.requestId),
    );
    if (declined && !draftChanged && !approvalArrived && isCurrentRouteThread()) return true;
    const notice = approvalRedirectNotice({
      draftChanged,
      declined,
      approvalResponding,
      approvalArrived,
    });
    if (notice !== null) {
      toastManager.add({
        type: "info",
        title: notice,
        description: m(msg("Send again when it's ready.")),
      });
    }
    return false;
  };

  const validateTurnTargets = ({ context, thread, snapshot }: ComposerTurn) => {
    const text = formatOutgoingPrompt({
      provider: context.selectedProvider,
      model: context.selectedModel,
      models: context.selectedProviderModels,
      effort: context.selectedPromptEffort,
      text: snapshot.messageText || ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
    });
    const valid = (prompt: string) =>
      !isCurrentRouteThread() || composerRef.current?.validateProviderInput(prompt) !== false;
    if (!valid(text)) return null;
    const targets: MultipleModelTarget[] = [];
    for (const resolved of resolveMultipleModelTargets(
      {
        selections: context.multipleModelSelections ?? [],
        providerInstanceEntries,
        messageText: snapshot.messageText,
      },
      m,
    )) {
      if ("error" in resolved) {
        setThreadError(thread.id, resolved.error);
        return null;
      }
      if (!valid(resolved.text)) return null;
      targets.push(resolved);
    }
    return { text, targets };
  };

  const localSubmissionIntent = (intent: ComposerSubmissionIntent) =>
    intent === "background" && !isLocalDraftThread ? "foreground" : intent;

  const worktreeSelectionChanged = useStableCallback(
    (submitted: ComposerSendInput) =>
      activeThreadBranch !== submitted.activeThreadBranch ||
      sendEnvMode !== submitted.sendEnvMode ||
      input.startFromOrigin !== submitted.startFromOrigin ||
      !Equal.equals(input.worktreeRepositories, submitted.worktreeRepositories),
  );
  const approveWorktree = async ({ thread, project, submissionIntent }: ComposerTurn) => {
    const showsWait = isCurrentRouteThread();
    if (showsWait)
      beginLocalDispatch({
        preparingWorktree: true,
        submissionIntent: localSubmissionIntent(submissionIntent),
      });
    const approve = async () => {
      const { result, draftReady, sameRoute } = await waitBeforeSend(
        ensureWorktreeLayoutApproved({
          environmentId,
          projectId: project.id,
          projectTitle: project.title,
        }),
      );
      if (!draftReady || result.status === "cancelled") return false;
      if (sameRoute && worktreeSelectionChanged(input)) {
        reportDraftChangedBeforeSend();
        return false;
      }
      if (result.status === "blocked") {
        setThreadError(thread.id, result.message);
        return false;
      }
      return true;
    };
    return approve().finally(() => {
      if (showsWait && isCurrentRouteThread()) resetLocalDispatch();
    });
  };

  const prepareTurn = async (turn: ComposerTurn) => {
    const { thread, project, context, snapshot, dispatchMode, freshArm } = turn;
    const approvalFeedbackTarget = readApprovals().pendingApprovals.find(
      (approval) =>
        approval.supportsFeedback && approval.requestId === context.shownPendingApprovalIds[0],
    );
    let projectIsGitRepo = knownIsGitRepo;
    if (
      knownIsGitRepo === undefined &&
      readEnvironmentPresentation(environmentId)?.serverConfig?.environment.capabilities
        .worktreeLaunchWithoutBaseRef !== true &&
      sendEnvMode === "worktree" &&
      !activeThreadBranch &&
      !thread.worktreePath &&
      !activeProjectIsScratch
    ) {
      // Older environments require a branch before a worktree launch.
      projectIsGitRepo = true;
      const { result: status, draftReady } = await waitBeforeSend(
        refreshLocalStatus({
          environmentId,
          input: { cwd: project.workspaceRoot, omitResult: false },
        }),
      );
      if (!draftReady) return;
      if (status._tag === "Success" && !("omitted" in status.value) && !status.value.isRepo) {
        projectIsGitRepo = false;
      }
    }
    const plan = planComposerTurn({
      messageText: snapshot.messageText,
      sendQueuesBehindSetup,
      hasMessages,
      sendEnvMode,
      worktreePath: thread.worktreePath,
      activeThreadBranch,
      projectIsGitRepo,
      plainProjectBaseBranch: readWorktreeBaseBranch(project),
      isScratchProject: activeProjectIsScratch,
      resumeCompactionTokens,
      keepFullHistory,
      phase,
      dispatchMode,
      freshContext: freshArm !== undefined,
    });
    if (plan.missingWorktreeBaseBranch) {
      setThreadError(
        thread.id,
        m(msg("Select a base branch before sending in New worktree mode.")),
      );
      return;
    }
    if (plan.baseBranchForWorktree !== null || context.multipleModelSelections !== null) {
      if (!(await approveWorktree(turn))) return;
    }
    const validated = validateTurnTargets(turn);
    if (!validated) return;
    const capabilities = liveAttachmentCapabilities(environmentId, snapshot.files);
    if (capabilities.fileBlockReason !== null) {
      setThreadError(thread.id, capabilities.fileBlockReason);
      return;
    }
    const usesAttachmentUploads =
      snapshot.files.length > 0
        ? capabilities.supportsAttachmentUploads
        : (readEnvironmentPresentation(environmentId)?.serverConfig ?? null) !== null;
    return dispatchTurn(
      {
        ...turn,
        plan,
        text: validated.text,
        createdAt: new Date().toISOString(),
        usesAttachmentUploads,
      },
      validated.targets,
      approvalFeedbackTarget,
    );
  };

  const dispatchTurn = async (
    turn: PreparedTurn,
    targets: ReadonlyArray<MultipleModelTarget>,
    approvalFeedbackTarget: PendingThreadRequests["pendingApprovals"][number] | undefined,
  ) => {
    const { thread, context, snapshot, submissionIntent, plan, usesAttachmentUploads } = turn;
    const { multipleModelSelections } = context;
    const { draftChangedDuringPreparation, clearSubmittedComposer } = trackSubmittedDraft(turn);
    const sendGeneration = ++composerSendGenerationRef.current;
    sendInFlightRef.current = true;
    let dispatchStarted = false;
    let sent = false;
    const send = async () => {
      if (usesAttachmentUploads) startDraftAttachmentUploads(snapshot.attachments);
      if (
        isCurrentRouteThread() &&
        multipleModelSelections === null &&
        shouldDockDraftHeroForSubmission({ isDraftHeroState, activeThreadKey, submissionIntent }) &&
        activeThreadKey
      ) {
        const docking = runMobileComposerTransition(
          () => {
            captureDraftHeroComposerRect();
            setDockedDraftHeroThreadKey(activeThreadKey);
          },
          {
            active: panelAnimationsActive,
            durationMs: panelAnimationDurationMs,
          },
        );
        // Awaiting only a real transition keeps an inline dock in the same render as the send.
        if (docking) await docking;
      }

      // Edits made while the composer docks stay in the draft; the submitted snapshot still sends.
      const { fileBlockReason } = liveAttachmentCapabilities(environmentId, snapshot.files);
      if (
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
        fileBlockReason !== null
      ) {
        setThreadError(
          thread.id,
          fileBlockReason ?? m(msg("This connection cannot change threads.")),
        );
        return;
      }
      const attachmentsPromise = prepareTurnAttachments({
        environmentId,
        attachments: snapshot.attachments,
        usesAttachmentUploads,
        draftTarget: composerDraftTarget,
      });
      if (context.shownPendingApprovalIds.length > 0) {
        const proceed = await resolveSendApprovals(
          turn,
          approvalFeedbackTarget,
          attachmentsPromise,
          draftChangedDuringPreparation,
        );
        if (!proceed) return;
      }
      if (sendQueuesBehindSetup) {
        setSetupQueueSendThreadKey(activeThreadKey);
      } else if (isCurrentRouteThread()) {
        beginLocalDispatch({
          providerInstanceId: context.selectedModelSelection.instanceId,
          preparingWorktree:
            multipleModelSelections !== null || plan.baseBranchForWorktree !== null,
          submissionIntent: localSubmissionIntent(submissionIntent),
        });
        finishProjectCheck = beginWorktreeSetup(
          multipleModelSelections === null && plan.baseBranchForWorktree !== null
            ? scopeThreadRef(thread.environmentId, thread.id)
            : null,
          plan.baseBranchForWorktree === undefined,
        );
      }
      dispatchStarted = true;
      if (multipleModelSelections !== null) {
        return sendToMultipleModels({
          turn,
          branch: activeThreadBranch!,
          selections: multipleModelSelections,
          targets,
          clearSubmittedComposer: () => clearSubmittedComposer(attachmentsPromise),
          attachmentsPromise,
          isCurrentSend: () => composerSendGenerationRef.current === sendGeneration,
          draftChangedDuringPreparation,
        });
      }
      const messageSent = Promise.withResolvers<void>();
      sent = await sendToSingleModel(
        turn,
        attachmentsPromise,
        () => clearSubmittedComposer(messageSent.promise),
        messageSent.resolve,
      ).finally(messageSent.resolve);
    };
    let finishProjectCheck: (() => void) | undefined;
    return send().finally(() => {
      finishProjectCheck?.();
      if (composerSendGenerationRef.current === sendGeneration) submittedDraftRef.current = null;
      // The multi-model path releases the composer while its threads are starting.
      if (!dispatchStarted || multipleModelSelections === null) {
        sendInFlightRef.current = false;
        if (dispatchStarted && sendQueuesBehindSetup) {
          setSetupQueueSendThreadKey((current) => (current === activeThreadKey ? null : current));
        }
        if (!sent) {
          setDockedDraftHeroThreadKey((current) => (current === activeThreadKey ? null : current));
          if (dispatchStarted && !sendQueuesBehindSetup && isCurrentRouteThread())
            resetLocalDispatch();
        }
      }
    });
  };

  const submitMessage = async (
    thread: EnvironmentThreadShell,
    context: SendContext,
    promptAtSend: string,
    submission: Pick<ComposerTurn, "dispatchMode" | "submissionIntent">,
    directAnnotation: DirectAnnotation,
  ) => {
    const { multipleModelSelections, selectedModelSelection, selectedProvider } = context;
    const multipleModelBlock =
      multipleModelSelections === null
        ? null
        : multipleModelSendBlock({
            selectionCount: multipleModelSelections.length,
            serverSupportsWorktreeBootstrap:
              readEnvironmentPresentation(thread.environmentId)?.serverConfig?.environment
                .capabilities.requiredWorktreeBootstrap === true,
            isLocalDraftThread,
            isGitRepo: knownIsGitRepo ?? true,
            branch: activeThreadBranch,
          });
    if (multipleModelBlock === "server-outdated") {
      setThreadError(thread.id, m(msg("Update this server before starting multiple models.")));
      return;
    }
    if (multipleModelBlock === "needs-new-git-thread") {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose models and a base branch")),
          description: m(
            msg("Multiple models need a new thread in a Git project. Each gets its own worktree."),
          ),
        }),
      );
      return;
    }
    const draft = messageDraft(
      context,
      promptAtSend,
      readDraft()?.replyTo ?? null,
      directAnnotation,
    );
    const { prompt: promptForSend, replyTo } = draft;
    if (warnStrandedThreadContext(draft.prompt, draft.threadContexts)) return;
    if (queuedRunEdit.isEditing) {
      // A queued message stays in its thread, so saving `/side` would send it to main.
      if (!directAnnotation && parseSideChatCommand(promptAtSend)) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title: m(msg("Queued message not updated")),
            description: m(
              msg("A queued message can't move to a side chat. Remove /side or /btw to save it."),
            ),
          }),
        );
        return;
      }
      // Edit mode repurposes the composer: sending saves the queued message
      // in place instead of dispatching a new turn.
      await queuedRunEdit.saveEdit(
        { ...draft, modelSelection: selectedModelSelection },
        setThreadError,
        submission,
      );
      return;
    }
    const {
      trimmedPrompt: trimmed,
      sendableTerminalContexts,
      expiredTerminalContextCount,
      hasAttachedContext,
      hasSendableContent,
    } = draftSendContent(draft);
    const localCommand = resolveComposerTextCommand({
      text: trimmed,
      hasAttachedContext,
      hasReply: replyTo !== null,
      codexFeedback: selectedProvider === "codex" && multipleModelSelections === null,
      freshSession: freshSessionAvailable,
    });
    if (localCommand) {
      const clearLocalCommand = () => {
        clearComposerDraftContent(composerDraftTarget);
        if (replyTo) useComposerDraftStore.getState().setReplyTo(composerDraftTarget, replyTo);
        if (isCurrentRouteThread()) {
          writeToEditor("");
        }
      };
      if (localCommand.type === "feedback") {
        await submitFeedback(trimmed, localCommand.feedback, clearLocalCommand);
      } else {
        armFreshSession(routeThreadKey);
        clearLocalCommand();
      }
      return;
    }
    // Read once: an arm made while this send is in flight belongs to the next message.
    const freshArm = freshSessionAvailable ? readFreshSessionArm(routeThreadKey) : undefined;
    if (!hasSendableContent) {
      warnExpiredContexts(expiredTerminalContextCount, "empty");
      return;
    }
    if (!activeProject) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Choose a project first")),
          description: m(msg("This draft no longer points to an available project.")),
        }),
      );
      return;
    }
    return prepareTurn({
      thread,
      project: activeProject,
      context,
      snapshot: snapshotComposerSend({ ...draft, sendableTerminalContexts }),
      promptAtSend,
      promptForSend,
      annotationImageId: directAnnotation?.image?.id,
      trimmedPrompt: trimmed,
      expiredTerminalContextCount,
      freshArm,
      ...submission,
    });
  };

  // After a wait the composer can show another draft: another thread's, a question's answer, or a
  // queued message opened for an edit. Then only the store takes the prompt.
  const writeToEditor = (
    prompt: string,
    cursorState?: { readonly cursor: number; readonly detectTrigger: boolean },
  ) => {
    const composer = composerRef.current;
    if (composer?.getAttachmentTargetKey() !== composerTargetKey(composerDraftTarget)) return false;
    promptRef.current = prompt;
    composer.resetCursorState({ prompt, ...cursorState });
    return true;
  };
  const onSend = async (
    e?: { preventDefault: () => void },
    dispatchMode: ComposerDispatchMode = "auto",
    submissionIntent: ComposerSubmissionIntent = "foreground",
    directAnnotation?: DirectAnnotation,
    detachedOverride?: {
      readonly prompt: string;
      readonly sendContext: SendContext;
    },
  ) => {
    e?.preventDefault();
    // What the user pressed send on; uploads below can take a while, and a redirect must not
    // decline approvals for a draft that changed meanwhile.
    let promptAtSend = detachedOverride ? detachedOverride.prompt : promptRef.current;
    const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
    const fork =
      !queuedRunEdit.isEditing &&
      !activePendingUserInput &&
      readApprovals().pendingApprovals.length === 0 &&
      isForkComposerCommand(promptAtSend);
    if (
      (fork || (onUsageLimitsCommand && isUsageLimitsCommand(promptAtSend))) &&
      !directAnnotation &&
      !composerDraftHasNonPromptContent(readComposerDraft(composerDraftTarget)) &&
      countPreparingComposerImages(composerTargetKey(composerDraftTarget)) === 0
    ) {
      const clearCommand = () => {
        if (
          fork &&
          (promptRef.current !== promptAtSend ||
            composerDraftHasNonPromptContent(readComposerDraft(composerDraftTarget)) ||
            countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0)
        )
          return false;
        setComposerDraftPrompt(composerDraftTarget, "");
        if (isCurrentRouteThread()) {
          writeToEditor("");
        }
        return true;
      };
      if (!fork) {
        if (onUsageLimitsCommand?.()) clearCommand();
        return;
      }
      if (!isCurrentRouteThread() || !onForkLatest) {
        toastManager.add({ type: "info", title: m(FORK_UNAVAILABLE) });
        return;
      }
      await onForkLatest(clearCommand);
      return;
    }

    // Read before any wait; the composer on screen may belong to another thread after it.
    let sendCtx = detachedOverride
      ? detachedOverride.sendContext
      : composerRef.current?.getSendContext();
    // `/side` beats an open question and a plan follow-up, which would send the text to main.
    const sideChatCommand =
      sendCtx && !directAnnotation && !queuedRunEdit.isEditing
        ? parseSideChatCommand(promptAtSend)
        : null;
    const answeringQuestion =
      Boolean(activePendingUserInput) && sendCtx?.answeringPendingUserInput !== false;
    const startsSideChat =
      onSideChat !== undefined && sideChatCommand !== null && sideChatDisabledReason === null;
    // An answer responds to the open request rather than starting a turn, so the new-message
    // guards below (loading, busy, provider) must not swallow it.
    if (answeringQuestion && !startsSideChat && !directAnnotation) {
      if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) && activeThread) {
        onAdvanceActivePendingUserInput();
      }
      return;
    }

    const notifyDirectAnnotationAttached = () => {
      if (!directAnnotation) return;
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title: m(msg("Annotation attached to draft")),
          description: m(
            msg("Sending is unavailable right now. Finish the current action, then send."),
          ),
        }),
      );
    };
    const submission = { dispatchMode, submissionIntent };
    if (
      !activeThread ||
      sendDisabledReason !== null ||
      (input.workspaceMissing && shouldSteerQueuedEdit(submission)) ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      readPendingEnvironmentChange() !== null ||
      isFeedbackInFlight()
    ) {
      notifyDirectAnnotationAttached();
      return;
    }
    if (isSendBusy || sendInFlightRef.current) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
      } else if (
        promptAtSend.trim().length > 0 ||
        composerDraftHasNonPromptContent(readComposerDraft(composerDraftTarget)) ||
        countPreparingComposerImages(composerTargetKey(composerDraftTarget)) > 0
      ) {
        toastManager.add(
          stackedThreadToast({
            type: "info",
            title: m(msg("Still sending your previous message.")),
            description: m(msg("Send again once it goes through or fails.")),
          }),
        );
      }
      return;
    }
    if (needsLoadBalancing) {
      const draft = readDraft();
      toastManager.add({
        type: "warning",
        ...loadBalancingSendWarning(
          {
            pending: loadBalancing.pending,
            threadContexts: draft ? referencedThreadContexts(draft) : [],
            candidateEnvironmentIds: logicalProjectEnvironments.map(
              (candidate) => candidate.environmentId,
            ),
            draftEnvironmentId: environmentId,
            linkedEnvironments,
          },
          m,
        ),
      });
      return;
    }
    if (activeEnvironmentUnavailable) {
      const toastSlot = environmentUnavailableSendToastSlotRef.current;
      environmentUnavailableSendToastSlotRef.current =
        (toastSlot + 1) % ENVIRONMENT_UNAVAILABLE_SEND_TOAST_TRAIL_SIZE;
      toastManager.add({
        ...stackedThreadToast({
          type: "warning",
          title: m(msg("Not connected: message not sent")),
          description: m(msg("Reconnecting to the environment. Try again once it is connected.")),
        }),
        id: `chat-send-environment-unavailable:${toastSlot}`,
      });
      return;
    }
    // Where side chats are unavailable, `/side` text can still be a literal answer.
    if (sideChatDisabledReason !== null && sideChatCommand && !answeringQuestion) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Side chat not started")),
          description: sideChatDisabledReason,
        }),
      );
      return;
    }
    const heldForImages = directAnnotation ? null : holdComposerSend(composerDraftTarget);
    if (heldForImages) {
      if ((await heldForImages).status === "cancelled") return;
      const draftAfterHold = readDraft();
      if (!draftAfterHold) return;
      // A dictation sent after leaving the thread carries its transcript outside the draft.
      promptAtSend = detachedOverride ? detachedOverride.prompt : draftAfterHold.prompt;
      if (sendCtx) {
        sendCtx = {
          ...sendCtx,
          prompt: promptAtSend,
          images: draftAfterHold.images,
          files: draftAfterHold.files,
          terminalContexts: draftAfterHold.terminalContexts,
          previewAnnotations: draftAfterHold.previewAnnotations,
          reviewComments: draftAfterHold.reviewComments,
          threadContexts: draftAfterHold.threadContexts,
          environmentContexts: draftAfterHold.environmentContexts,
        };
      }
    }
    if (onSideChat && sendCtx && sideChatCommand && sideChatDisabledReason === null) {
      return sendSideChat(
        activeThread.id,
        sendCtx,
        promptAtSend,
        sideChatCommand.prompt,
        onSideChat,
      );
    }
    if (answeringQuestion) {
      if (directAnnotation) {
        notifyDirectAnnotationAttached();
        return;
      }
      onAdvanceActivePendingUserInput();
      return;
    }
    if (!sendCtx?.providerAvailable) {
      notifyDirectAnnotationAttached();
      return;
    }
    return submitMessage(activeThread, sendCtx, promptAtSend, submission, directAnnotation);
  };

  const onSendLatest = useStableCallback(onSend);
  const sendWithEnvironmentRefresh = async (...args: Parameters<typeof onSend>) => {
    const refresh =
      args[3] || sendInFlightRef.current || readPendingEnvironmentChange() !== null
        ? null
        : refreshBeforeSend(knownIsGitRepo);
    if (refresh === null) return onSend(...args);
    const { result, draftReady } = await waitBeforeSend(refresh);
    if (!draftReady) return;
    if (result === "changed" || !isStillOpen()) return reportDraftChangedBeforeSend();
    if (result) return onSendLatest(...args);
  };
  const sendWithEnvironmentRefreshLatest = useStableCallback(sendWithEnvironmentRefresh);
  const onSendWithRouting = async (...args: Parameters<typeof onSend>) => {
    args[0]?.preventDefault();
    toastManager.close(notSentToastId);
    const workspaceDefault =
      draftId && !sendInFlightRef.current ? readPendingWorkspaceDefault(draftId) : null;
    if (workspaceDefault === null) return sendWithEnvironmentRefresh(...args);
    const { result, draftReady, sameRoute } = await waitBeforeSend(workspaceDefault);
    if (result === "moved") reportDraftChangedBeforeSend();
    if (result === false || result === "moved" || !draftReady) return;
    if (!sameRoute) return reportDraftChangedBeforeSend();
    return sendWithEnvironmentRefreshLatest(...args);
  };
  // No load-balancing refresh: it bails once the draft is no longer displayed, which is the
  // only time a detached send runs, so the draft keeps the environment it was dictated for.
  const captureDetachedSend = useStableCallback(() => onSend);
  return {
    onSend: onSendWithRouting,
    captureDetachedSend,
    submittedDraftRef,
    reportDraftChangedBeforeSend,
  };
}

import { useAtomValue } from "@effect/atom-react";
import { serverEnvironment } from "../../state/server";
import { composerRequiresModifier } from "@liverary/client-runtime/composer-shortcut-context";
import { voiceMessageDuration } from "@liverary/shared/speech";
import { recordingFile } from "../files/voiceWaveform";
import { saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { useComposerTypingGuard } from "./useComposerTypingGuard";
import { insertAttachmentReferencesForDraft } from "./composerAttachmentReferences";
import type { ComposerAttachmentInsertion } from "@liverary/client-runtime/composer-editor/attachment-insertion";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { runtimeModeConfig } from "./runtimeModeConfig";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useRightPanelStore } from "~/rightPanelStore";
import {
  importPastedComposerText,
  type PastedComposerClipboard,
} from "../composerInlineTokenPaste";
import {
  hasActiveVoiceInputForQuestionRequest,
  trackOpenQuestionAttachmentDraft,
  trackPendingUserInputRequest,
} from "../../questionAttachments";
import { AuthOrchestrationOperateScope, AuthProvidersManageScope } from "@liverary/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@liverary/contracts/baseSchemas";
import {
  type ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
} from "@liverary/contracts/chatAttachment";
import type { ScopedThreadRef } from "@liverary/contracts/environment";
import type { ResolvedKeybindingsConfig } from "@liverary/contracts/keybindings";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import type { RuntimeMode } from "@liverary/contracts/providerPolicy";
import type { ServerProvider } from "@liverary/contracts/server";
import type { EnvironmentConnectionPresentation } from "@liverary/client-runtime/connection";
import { executeAtomQuery } from "@liverary/client-runtime/state/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";
import { pastedSecretReferenceFiles } from "@liverary/client-runtime/secret-request";
import { scopedThreadKey, scopeThreadRef } from "@liverary/client-runtime/environment";
import { isTriggerAtPromptStart } from "@liverary/shared/composerTrigger";
import {
  lazy,
  memo,
  Suspense,
  use,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { flushSync } from "react-dom";
import {
  clampCollapsedComposerCursor,
  type ComposerTrigger,
  type ComposerSubmissionIntent,
  collapseExpandedComposerCursor,
  composerSubmissionIntentForKey,
  sendAndNextChordMeanings,
  composerStateAtPromptEnd,
  detectComposerTrigger,
  expandCollapsedComposerCursor,
  formatAssistantCitationForComposer,
  isComposerMenuShown,
  extendReplacementRangeForTrailingSpace,
} from "../../composer-logic";
import { DEFAULT_COMPOSER_PLACEHOLDER } from "../../composerPlaceholder";
import { deriveComposerSendState, getAntigravitySendBlockReason } from "../ChatView.logic";
import {
  isInsideCollapsedComposerControls,
  isInsideRestingComposerControlScope,
  markOpenToEffort,
  markOpenToPermissions,
} from "./composerEventScope";
import {
  type ComposerFileAttachment,
  type DraftId,
  composerDraftHasNonPromptContent,
  composerDraftHasUserContent,
  composerTargetKey,
  isFollowUpDraft,
  markFollowUpDraft,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
  useComposerThreadDraft,
  readComposerDraft,
  retryComposerDraftSave,
  saveConflictingDraft,
  useComposerDraftSaveFailed,
} from "../../composerDraftStore";
import { ComposerStashBadge } from "./ComposerStashBadge";
import { ComposerStashMenu } from "./ComposerStashMenu";
import { useComposerTriggerState } from "./useComposerTriggerState";
import { useComposerMenuItems } from "./useComposerMenuItems";
import { useComposerMultilinePrompt } from "./useComposerMultilinePrompt";
import { useRetainedContextPayloads, reconcileDraftContextReferences } from "./composerContextUndo";
import { ComposerBanner } from "./ComposerBanner";
import { useReadAloudPlayer } from "./useReadAloudPlayer";
import { composerMainSurfaceClassName } from "./ComposerSurface";
import { CollapsedComposerPromptPreview } from "./CollapsedComposerPromptPreview";
import { ComposerBannerStack, type ComposerBannerStackItem } from "./ComposerBannerStack";
import {
  classifyComposerAttachmentFile,
  composerOtherFilesForPresentation,
  isPreviewableComposerVideo,
  readComposerImageBytes,
  type ComposerAttachmentCapabilities,
} from "./composerAttachmentFiles";
import { readResizeImageAttachments } from "../../hooks/useResizeImageAttachments";
import { prepareImageForAttachment } from "../../lib/imageCompression";
import {
  releaseAttachmentUpload,
  releaseDraftAttachment,
  retryAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { attachmentUploadBlockReason } from "../../lib/attachmentUploadState";
import { useDictationShortcut } from "../../speech/useDictationShortcut";
import { useDictationSubmissionShortcut } from "../../speech/useDictationSubmissionShortcut";
import { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { shortcutLabelForCommand, type ShortcutMatchContext } from "../../keybindings";
import type { TerminalContextSelection } from "../../lib/terminalContext";
import { toKindScopedComposerContextId } from "@liverary/shared/composerContextReferences";
import {
  shouldUseCompactComposerPrimaryActions,
  shouldUseCompactComposerFooter,
} from "../composerFooterLayout";
import { ComposerPromptEditorTiptap as ComposerPromptEditor } from "../ComposerPromptEditorTiptap";
import {
  ComposerContextActionsContext,
  composerContextRecordsFromDraft,
} from "../composerContextPresentation";
import { useOpenPrLink } from "~/lib/openPullRequestLink";
import {
  collectInlineContextIds,
  type ComposerContextReference,
  ensureInlineContextReferences,
  formatInlineContextReference,
  insertInlineContextReference,
  inlineContextReferenceReplacement,
  leadingBoundary,
} from "@liverary/client-runtime/composer-editor/inline-context-references";
import { terminalContextReference } from "~/lib/composerContextRecords";
import { threadContextDropTargetProps } from "./threadContextDrag";
import { readThreadShell } from "~/state/entities";
import { useLinkedEnvironments } from "~/state/peerLinks";
import {
  type ComposerCommandItem,
  ComposerCommandMenu,
  composerSuggestionOptionId,
} from "./ComposerCommandMenu";
import {
  ComposerAttachButton,
  ComposerAttachInput,
  ComposerAttachmentFileList,
  ComposerAttachmentMediaRow,
  ComposerFilePreviewDialog,
  ComposerQueuedAttachmentRow,
  ComposerRestingImagePreviews,
} from "./ComposerAttachmentStrip";
import {
  CollapsedComposerStopAction,
  ComposerPrimaryActions,
  type ComposerStopHandle,
} from "./ComposerPrimaryActions";
import { ComposerFooterPrimaryActions } from "./ComposerFooterControls";
import { ComposerPendingUserInputPanel } from "./ComposerPendingUserInputPanel";
import { resolveComposerMenuActiveItemId } from "./composerMenuHighlight";
import { getComposerPromptInjectionState, getComposerReasoningStep } from "./composerProviderState";
import { readPromptUltrathink } from "./TraitsPicker";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";
import {
  buildAttachmentVideoPreview,
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "./ExpandedImagePreview";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import {
  getComposerPromptLengthValidationMessage,
  getComposerSubmissionValidationMessage,
  submitComposerDraft,
  isQueuedMessageSteerShortcut,
  resolveComposerSubmissionState,
} from "./composerSubmission";
import { ComposerPromptLengthValidation } from "./ComposerPromptLengthValidation";
import { notifyIfDraftWorkPending, pendingDraftWork } from "./pendingDraftWork";
import { observeResize } from "~/lib/observeResize";
import { toastManager } from "../ui/toast";
import { ArrowRightIcon, BuildingIcon, PlayIcon, ReplyIcon, TriangleAlertIcon } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { assistantCitationLabel } from "@liverary/shared/assistantCitations";
import { openAssistantCitation, sideChatParentId } from "../../lib/assistantCitationNavigation";
import { Button } from "../ui/button";
import { closeOpenPopups } from "../ui/open-popups";
import { Spinner } from "../ui/spinner";
import type { UnifiedSettings } from "@liverary/contracts/settings";
import { isVideoAttachment, type SessionPhase, type Thread } from "../../types";
import type { ComposerPromptHistory, ComposerPromptHistoryPosition } from "./composerPromptHistory";
import {
  usePendingUserInputDraft,
  type usePendingThreadRequests,
} from "./usePendingThreadRequests";
import type { PendingApproval } from "../../session-logic";
import {
  composerRunsDraftLocally,
  resolveComposerDispatchMode,
  type ComposerDispatchMode,
  type ForkLatest,
} from "@liverary/client-runtime/state/composer-dispatch";
import type { AttachmentAddition } from "@liverary/client-runtime/state/attachments";
import {
  providerSkillHasFile,
  providerSkillInstructions,
  resolveProviderSkillsForCwd,
  resolveProviderSlashCommandsForCwd,
} from "@liverary/client-runtime/providerSkills";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { Kbd } from "../ui/kbd";
import { hasPendingKeys, usePendingKeys } from "./pendingKeys";
import { PastedSecretChips } from "./PastedSecretChips";
import { AddSecretDialog } from "./AddSecretDialog";
import {
  useHasSoftwareKeyboard,
  useSoftwareKeyboardOpen,
} from "../../hooks/useSoftwareKeyboardOpen";
import { useStableCallback } from "../../hooks/useStableCallback";
import { usePanelAnimationSettings } from "../../panelAnimations";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useComposerRestingTransition } from "./useComposerRestingTransition";
import {
  ComposerCommandMenuLayer,
  DeferredComposerCommandMenuLayer,
} from "./ComposerCommandMenuLayer";
import { useRestingComposerControlsLayout } from "./useRestingComposerControlsLayout";
import { useProviderWorkspaceSnapshotRefresh } from "./useProviderWorkspaceSnapshotRefresh";
import {
  useComposerProviderModel,
  type ComposerProviderSelection,
} from "./useComposerProviderModel";
import { useComposerImageGroups } from "./useComposerImageGroups";
import { useComposerStash } from "./useComposerStash";
import { useComposerContextImport } from "./useComposerContextImport";
import {
  useComposerAttachmentIntake,
  useComposerAttachmentUploads,
} from "./useComposerAttachmentIntake";
import { isQueuedFileAttachment } from "./queuedMessageEdit";
import {
  composerAttachmentCancelGeneration,
  countPreparingComposerImages,
  usePreparingComposerImages,
} from "./preparingImageStore";
import {
  cancelHeldComposerSend,
  useComposerSendHeld,
  useSubmitAfterPreparingImages,
} from "./preparingComposerImages";
import { HELD_COMPOSER_SEND_BANNER_ID } from "./ComposerHeldSendBanner";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { composerCommandKeyHandler } from "./composerCommandKey";
import { promptSuggestionToAccept, usePromptSuggestion } from "./usePromptSuggestion";
import { useFreshSessionArmed } from "./freshSessionArms";
import { ComposerDictationControls, useComposerDictationMeter } from "./ComposerDictation";
import type { ComposerPermissions } from "./useComposerPermissions";
import type { useComposerSelection } from "./useComposerSelection";
import type { RunId } from "@liverary/contracts";
import { useComposerImagePersistence } from "./useComposerImagePersistence";
import { useComposerCollapse } from "./useComposerCollapse";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useComposerFolders } from "./useComposerFolders";
import { useComposerLocalFileFallback } from "./useComposerLocalFileFallback";
import type { useTimelineFollow } from "./useTimelineFollow";
import type { useComposerSend } from "./useComposerSend";
import { ComposerPermissionsContext } from "../../state/runtimeModeLimits";
import { useComposerPaste } from "./useComposerPaste";
import { useComposerContextCopy } from "./useComposerContextCopy";
import { useComposerVoiceDrafts } from "./useComposerVoiceDrafts";
import { useComposerPromptEdits } from "./useComposerPromptEdits";
import { useComposerMentionDrop } from "./useComposerMentionDrop";
import { useComposerThreadDrop } from "./useComposerThreadDrop";
import type { useQueuedRunEdit } from "./useQueuedRunEdit";
import { applyComposerCommand } from "./composerCommandSelection";

interface ChatComposerProps {
  /** Runs on each edit of the message, but not of an answer to a question. */
  onPromptEdit: () => void;
  composerDraftTarget: ScopedThreadRef | DraftId;
  canOperateThread: boolean;
  attachmentCapabilities: ComposerAttachmentCapabilities;
  routeThreadRef: ScopedThreadRef;
  draftId: DraftId | null;
  multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  supportsMultipleModels: boolean;

  activeThread:
    | (Pick<Thread, "id" | "title" | "modelSelection"> & {
        readonly pullRequests: Thread["pullRequests"];
        readonly started: boolean;
        readonly activeRunId: RunId | null;
        readonly suggestionRunId: RunId | null;
      })
    | undefined;
  readPromptHistory: () => ComposerPromptHistory;
  forceExpandedOnMobile: boolean;
  projectSelectionRequired: boolean;

  phase: SessionPhase;
  canInterrupt: boolean;
  isSendBusy: boolean;
  canResume: boolean;
  isRevertingCheckpoint?: boolean;
  sendDisabledReason: string | null;
  isPreparingWorktree: boolean;
  canSteer: boolean;
  bannerItems: readonly ComposerBannerStackItem[];
  /** The Scroll to end button is showing just above the composer, where the level pill floats. */
  scrollToEndShown?: boolean;
  resumeCompactionTokens: number | null;
  keepFullHistory: boolean;
  onToggleKeepFullHistory: () => void;
  onUsageLimitsCommand?: (() => void) | undefined;
  sideChatAvailable?: boolean;
  sideChatDisabledReason?: string | null;
  onForkLatest?: ForkLatest | undefined;
  /** Arms a fresh session for the next message; absent where `/clear` is unavailable. */
  onFreshSession?: (() => void) | undefined;
  environmentUnavailable: {
    readonly label: string;
    readonly connection: EnvironmentConnectionPresentation;
  } | null;

  pendingApprovals: PendingApproval[];
  onHeldRequestIdsChange: (requestIds: ReadonlySet<string>) => void;
  questions: ReturnType<typeof usePendingThreadRequests>["questions"];

  permissions: ComposerPermissions;
  defaultRuntimeMode?: RuntimeMode;

  providerSelection: ComposerProviderSelection;
  providerStatuses: ReadonlyArray<ServerProvider>;
  providerCatalogKnown: boolean;
  activeProjectDefaultModelSelection: ModelSelection | null | undefined;
  reportedModelSelection?: ModelSelection | null;
  projectName?: string | undefined;

  compactThreadUnavailable: boolean;

  resolvedTheme: "light" | "dark";
  settings: UnifiedSettings;
  keybindings: ResolvedKeybindingsConfig;
  getShortcutContext: (eventTarget: EventTarget | null) => ShortcutMatchContext;
  terminalOpen: boolean;
  gitCwd: string | null;
  pullRequestProjectId: ProjectId | null;
  pullRequestRepository: string | null;
  onComposerOverlayHeightChange: (height: number) => void;
  /** The new-thread strip names the permissions, so the controls row hides its chip. */
  permissionsShownInStrip: boolean;

  promptRef: React.RefObject<string>;
  composerRef: ComposerHandleRef;
  pageScroll: ReturnType<typeof useTimelineFollow>["composerPageScroll"];

  queuedEdit: ReturnType<typeof useQueuedRunEdit>["composerEdit"];

  onSend: ReturnType<typeof useComposerSend>["onSend"];
  onSteerNextQueuedMessage: () => boolean;
  /** Queued messages, or background work the thread waits on. */
  threadOwesWork: () => boolean;
  captureDetachedSend: ReturnType<typeof useComposerSend>["captureDetachedSend"];
  onResume: () => void;
  onInterrupt: () => void;

  modelActions: ReturnType<typeof useComposerSelection>["modelActions"];

  focusComposer: () => void;
  scheduleComposerFocus: () => void;
  setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  onExpandImage: (preview: ExpandedImagePreview) => void;
  onFileOpen: (attachment: ChatFileAttachment) => void;
}

const LazyComposerAddProviderDialog = lazy(() =>
  import("./ComposerAddProviderDialog").then((module) => ({
    default: module.ComposerAddProviderDialog,
  })),
);

const NO_PROVIDER_SKILLS: ServerProvider["skills"] = [];
const NO_PROVIDER_SLASH_COMMANDS: ServerProvider["slashCommands"] = [];

// Component-local cursor clamp cache: avoids re-tokenizing unchanged prompts on caret moves
// and reuses already-bounded selections emitted by the Tiptap editor on edits.
function createPromptCursorClamper() {
  let cachedPrompt: string | undefined;
  let cachedCollapsedLength = 0;
  let boundedEditorPrompt: string | undefined;
  let boundedEditorCursor = -1;
  return {
    markEditorCursor(prompt: string, cursor: number) {
      boundedEditorPrompt = prompt;
      boundedEditorCursor = cursor;
    },
    clamp(prompt: string, cursor: number): number {
      if (prompt === boundedEditorPrompt && cursor === boundedEditorCursor) {
        return cursor;
      }
      if (prompt !== cachedPrompt) {
        cachedCollapsedLength = clampCollapsedComposerCursor(prompt, Number.POSITIVE_INFINITY);
        cachedPrompt = prompt;
      }
      if (!Number.isFinite(cursor)) return cachedCollapsedLength;
      return Math.max(0, Math.min(cachedCollapsedLength, Math.floor(cursor)));
    },
  };
}

export const ChatComposer = memo(function ChatComposer(props: ChatComposerProps) {
  const gt = useGT();
  const m = useMessages();
  const {
    composerDraftTarget,
    canOperateThread,
    attachmentCapabilities,
    routeThreadRef,
    draftId,
    multipleModelSelections,
    supportsMultipleModels,
    activeThread,
    readPromptHistory,
    forceExpandedOnMobile,
    projectSelectionRequired,
    phase,
    canInterrupt,
    isSendBusy,
    canResume,
    isRevertingCheckpoint = false,
    sendDisabledReason: externalSendDisabledReason,
    isPreparingWorktree,
    canSteer,
    environmentUnavailable,
    pendingApprovals,
    onHeldRequestIdsChange,
    questions,
    permissions,
    providerSelection,
    providerStatuses,
    providerCatalogKnown,
    activeProjectDefaultModelSelection,
    reportedModelSelection,
    projectName,
    compactThreadUnavailable,
    resolvedTheme,
    settings,
    keybindings,
    getShortcutContext,
    terminalOpen,
    gitCwd,
    pullRequestProjectId,
    pullRequestRepository,
    onComposerOverlayHeightChange,
    promptRef,
    composerRef,
    pageScroll,
    onSend,
    onSteerNextQueuedMessage,
    threadOwesWork,
    captureDetachedSend,
    onResume,
    onInterrupt,
    modelActions,
    focusComposer,
    scheduleComposerFocus,
    setThreadError,
    onExpandImage,
    onFileOpen,
    queuedEdit,
  } = props;
  const { pendingUserInputs: incomingPendingUserInputs } = questions;
  const { environmentId } = routeThreadRef;
  const { projectId: activeProjectId } = permissions.scope;
  const routeKind = draftId === null ? "server" : "draft";
  const activeThreadId = activeThread?.id ?? null;
  const { supportsQuestionAttachments, supportsAttachmentUploads, maxFileAttachmentBytes } =
    attachmentCapabilities;
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const composerDraftTargetKey = composerTargetKey(composerDraftTarget);
  const {
    heldRequestIds,
    onDraftChange: onTypingGuardDraftChange,
    onFocus: onTypingGuardFocus,
    onBlur: onTypingGuardBlur,
    onSend: onTypingGuardSend,
  } = useComposerTypingGuard(composerDraftTargetKey, [
    ...pendingApprovals.map((request) => request.requestId),
    ...incomingPendingUserInputs.map((request) => request.requestId),
  ]);
  // A layout effect so the timeline never paints a held approval as answerable.
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- publishes held requests to the timeline without lifting per-keystroke typing state
  useLayoutEffect(() => {
    onHeldRequestIdsChange(heldRequestIds);
  }, [heldRequestIds, onHeldRequestIdsChange]);
  const incomingPendingApproval = pendingApprovals[0];
  const activePendingApproval =
    incomingPendingApproval && !heldRequestIds.has(incomingPendingApproval.requestId)
      ? incomingPendingApproval
      : null;
  const holdingUserInput = incomingPendingUserInputs[0]
    ? heldRequestIds.has(incomingPendingUserInputs[0].requestId)
    : false;
  const pendingUserInputs = holdingUserInput ? [] : incomingPendingUserInputs;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  const {
    activePendingProgress,
    activePendingDraftAnswers,
    activePendingQuestionIndex,
    questionAttachmentTarget,
    questionAttachmentKeys,
    questionDraft,
    onSelectActivePendingUserInputOption: selectPendingOption,
    onChangeActivePendingUserInputCustomAnswer,
    onPreviousActivePendingUserInputQuestion,
  } = usePendingUserInputDraft({
    environmentId,
    activeThreadId,
    activePendingUserInput,
    supportsQuestionAttachments,
    composerDraftTarget,
  });
  const onSelectActivePendingUserInputOption = useStableCallback(
    (questionId: string, optionValue: string) => {
      if (!selectPendingOption(questionId, optionValue)) return false;
      promptRef.current = "";
      composerRef.current?.resetCursorState({ cursor: 0 });
      return true;
    },
  );
  const activeAnswerBlocked =
    activePendingUserInput !== null &&
    (activePendingUserInput.responseCapability === "not_resumable" || questions.isResponding);
  const isLiteralPendingAnswer = activePendingProgress?.activeQuestion?.initialAnswer !== undefined;
  const isEditingQueuedMessage = queuedEdit !== null;
  const applyThreadModelPick = useApplyThreadModelPick();
  const composerDraft = useComposerThreadDraft(composerDraftTarget);
  const composerDraftTargetKeyRef = useRef("");
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- publishes the committed draft target to refs read by async handlers
  useLayoutEffect(() => {
    composerDraftTargetKeyRef.current = composerDraftTargetKey;
  });
  // A pending question owns its own attachments until the queued edit resumes.
  const activeQueuedEdit =
    questionAttachmentTarget === null && pendingUserInputs.length === 0 ? queuedEdit : null;
  const attachmentDraftTarget = questionAttachmentTarget ?? composerDraftTarget;
  const attachmentDraft = questionDraft ?? composerDraft;
  const questionTakesSnapShots =
    supportsQuestionAttachments &&
    activePendingProgress?.activeQuestion?.allowCustomAnswer !== false &&
    !activeAnswerBlocked;
  const questionRequest = activePendingUserInput;
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- registers the open question request so off-screen voice commits ignore requests resolved afterward
  useLayoutEffect(() => {
    if (!activeThreadId || !questionRequest) return;
    trackPendingUserInputRequest(environmentId, activeThreadId, questionRequest.requestId);
  }, [activeThreadId, environmentId, questionRequest]);
  // Publish eligibility before async captures can observe a question the UI has already closed.
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- registers the open question's attachment draft in the module tracker before async captures read it
  useLayoutEffect(() => {
    if (!questionAttachmentTarget || !questionTakesSnapShots) return;
    return trackOpenQuestionAttachmentDraft(routeThreadRef, {
      draftId: questionAttachmentTarget,
      requestKeys: questionAttachmentKeys,
    });
  }, [questionAttachmentTarget, questionAttachmentKeys, questionTakesSnapShots, routeThreadRef]);
  const attachmentTargetKey = composerTargetKey(attachmentDraftTarget);
  // Reject async imports after a draft switch.
  const attachmentTargetKeyRef = useRef(attachmentTargetKey);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- publishes the committed attachment target key to a ref so async imports reject after a draft switch
  useLayoutEffect(() => {
    attachmentTargetKeyRef.current = attachmentTargetKey;
  });
  const composerMountedRef = useRef(true);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- tracks unmount so an awaited folder conversion cannot write into ChatView's reused promptRef
  useLayoutEffect(() => {
    composerMountedRef.current = true;
    return () => {
      composerMountedRef.current = false;
    };
  }, []);
  const prompt = composerDraft.prompt;
  const composerImages = attachmentDraft.images;
  const composerFiles = attachmentDraft.files;
  const inlineFileIdSet = (() => {
    if (questionAttachmentTarget || composerFiles.length === 0) return new Set<string>();
    const contextIds = new Set(collectInlineContextIds(prompt));
    return new Set(
      composerFiles
        .filter((file) => contextIds.has(toKindScopedComposerContextId("file", file.id)))
        .map((file) => file.id),
    );
  })();
  const composerVideos = composerFiles.filter((file) =>
    isPreviewableComposerVideo(file, environmentId),
  );
  const composerOtherFiles = composerOtherFilesForPresentation(
    composerFiles,
    environmentId,
    inlineFileIdSet,
  );
  const composerTerminalContexts = composerDraft.terminalContexts;
  const composerPreviewAnnotations = composerDraft.previewAnnotations;
  const composerReviewComments = composerDraft.reviewComments;
  const composerThreadContexts = attachmentDraft.threadContexts;
  const composerEnvironmentContexts = composerDraft.environmentContexts;
  const {
    pendingSnapShotAnimations,
    pendingSnapShotIds,
    uncommittedSnapShotIds,
    standaloneComposerImages,
  } = useComposerImageGroups(attachmentDraftTarget, composerImages, composerPreviewAnnotations);
  const allPreparingComposerImages = usePreparingComposerImages(attachmentTargetKey);
  const preparingComposerImages = allPreparingComposerImages.filter((image) => !image.hidden);
  // A message send waits for these itself; an answer waits in the composer below.
  const messageHasPreparingImages =
    questionAttachmentTarget === null && allPreparingComposerImages.length > 0;
  const composerSendHeld = useComposerSendHeld(composerDraftTargetKey);
  const cancelHeldSend = () => cancelHeldComposerSend(composerDraftTargetKey);
  const nonPersistedComposerImageIds = attachmentDraft.nonPersistedImageIds;
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const openPrLink = useOpenPrLink(routeThreadRef);
  const [previewFileId, setPreviewFileId] = useState<string | null>(null);
  const previewFile = composerFiles.find((file) => file.id === previewFileId);
  const queuedTiles = activeQueuedEdit?.attachments?.filter(
    ({ attachment, contextIds }) =>
      !contextIds?.length ||
      !isQueuedFileAttachment(attachment) ||
      voiceMessageDuration(attachment) === null,
  );
  const expandComposerImage = (imageId: string) => {
    const preview =
      buildExpandedImagePreview(
        composerImages,
        imageId,
        copyComposerSnapshotStable,
        saveComposerImageEditStable,
      ) ?? buildExpandedImagePreview(activeQueuedEdit?.previewImages() ?? [], imageId);
    if (preview) onExpandImage(preview);
  };
  const composerContextActionsBase = {
    environmentId,
    cwd: gitCwd ?? undefined,
    projectId: activeProjectId ?? undefined,
    expandImage: expandComposerImage,
    openFile: (fileId: string) => {
      if (composerFiles.some((file) => file.id === fileId)) {
        setPreviewFileId(fileId);
        return;
      }
      const queuedFile = activeQueuedEdit?.findFile(fileId);
      if (queuedFile) onFileOpen(queuedFile);
    },
    // Without it a failed file's name keeps opening its preview, as it did before the retry.
    ...(canOperateThread
      ? {
          retryFileUpload: (fileId: string) => {
            const file = composerFiles.find((candidate) => candidate.id === fileId);
            if (!file) return;
            retryAttachmentUpload({
              environmentId,
              image: file,
              draftTarget: attachmentDraftTarget,
            });
          },
        }
      : {}),
    openMention: (path: string) => useRightPanelStore.getState().openFile(routeThreadRef, path),
    expandVideo: (fileId: string) => {
      const file = composerFiles.find((candidate) => candidate.id === fileId);
      if (file && isVideoAttachment(file)) {
        const localPreview = buildExpandedImagePreview([file], file.id);
        if (localPreview) {
          onExpandImage(localPreview);
          return;
        }
        if (file.uploadedAttachmentId === undefined || file.uploadEnvironmentId !== environmentId) {
          return;
        }
        const persistedPreview = buildAttachmentVideoPreview(environmentId, {
          type: "file",
          id: file.uploadedAttachmentId,
          name: file.name,
          mimeType: file.mimeType,
          sizeBytes: file.sizeBytes,
        });
        if (persistedPreview) onExpandImage(persistedPreview);
        return;
      }
      const queuedFile = activeQueuedEdit?.findFile(fileId);
      if (!queuedFile || !isVideoAttachment(queuedFile)) return;
      const persistedPreview = buildAttachmentVideoPreview(environmentId, queuedFile);
      if (persistedPreview) onExpandImage(persistedPreview);
    },
    openPullRequest: (event: React.MouseEvent<HTMLElement>, url: string) => {
      openPrLink(event, url);
    },
  };
  const composerContextRecords = composerContextRecordsFromDraft({
    terminalContexts: composerTerminalContexts,
    reviewComments: composerReviewComments,
    previewAnnotations: composerPreviewAnnotations,
    threadContexts: composerThreadContexts,
    environmentContexts: composerEnvironmentContexts,
    images: composerImages,
    files: composerFiles,
    existingAttachments: activeQueuedEdit?.attachments,
    environmentId,
    uploadsByImageId,
  });
  const { needsReattachFileCount, fileStagingLimit, fileCapabilityBlockReason } =
    useComposerAttachmentUploads({
      environmentId,
      canOperateThread,
      attachmentDraftTarget,
      composerImages,
      composerFiles,
      capabilities: attachmentCapabilities,
    });
  const [keys, setPendingKeys] = usePendingKeys(composerDraftTargetKey, attachmentTargetKey);
  const [addingSecret, setAddingSecret] = useState<{
    readonly targetKey: string;
    readonly takenNames: readonly string[];
    readonly insertAt: { readonly prompt: string; readonly at: number };
  } | null>(null);
  // The dialog belongs to the draft it opened for; switching threads or to a question's draft closes it.
  if (addingSecret !== null && addingSecret.targetKey !== attachmentTargetKey) {
    setAddingSecret(null);
  }
  /** `at` is where the key goes: the caret, or where `/secret` was typed. */
  const startAddingSecret = (at: number) =>
    setAddingSecret({
      targetKey: attachmentTargetKey,
      takenNames: [
        ...pastedSecretReferenceFiles(promptRef.current).map((ref) => ref.name),
        ...keys.map((key) => key.name),
      ],
      insertAt: { prompt: promptRef.current, at },
    });
  const savedNames = keys.length
    ? pastedSecretReferenceFiles(activePendingProgress?.customAnswer ?? prompt).map(
        (ref) => ref.name,
      )
    : [];
  const names = new Set(savedNames);
  const duplicateNames = keys.some((key) => {
    if (names.has(key.name)) return true;
    names.add(key.name);
    return false;
  });

  const attachmentBlockReason =
    (keys.length
      ? duplicateNames
        ? gt`Resolve duplicate key names before sending.`
        : gt`Secure or remove pending keys before sending.`
      : null) ??
    (questionAttachmentTarget &&
    !supportsQuestionAttachments &&
    (composerImages.length > 0 || composerFiles.length > 0)
      ? gt`Update this server to send files with question answers`
      : null) ??
    fileCapabilityBlockReason ??
    (supportsAttachmentUploads
      ? needsReattachFileCount > 0
        ? needsReattachFileCount === 1
          ? gt`Attach the interrupted file again or remove it`
          : gt`Attach the interrupted files again or remove them`
        : // A plain send waits for its uploads. Answers and approval redirects need them first.
          questionAttachmentTarget ||
            pendingApprovals.some((approval) => !heldRequestIds.has(approval.requestId))
          ? attachmentUploadBlockReason(
              {
                imageIds: [...composerImages, ...composerFiles].map((attachment) => attachment.id),
                uploadsByImageId,
                environmentId,
              },
              m,
            )
          : null
      : null);
  const navigate = useNavigate();
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const replaceComposerDraftImageFile = useComposerDraftStore((store) => store.replaceImageFile);
  const addComposerDraftFiles = useComposerDraftStore((store) => store.addFiles);
  const removeComposerDraftFile = useComposerDraftStore((store) => store.removeFile);
  const { indirectRoute: indirectUploadRoute } = attachmentCapabilities;
  const supportsPastedSecretFiles = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.pastedSecretFiles === true,
  );
  const permitted = useAtomValue(serverEnvironment.storePastedSecret.permissionAtom(environmentId));
  const canStorePastedSecrets = canOperateThread && permitted && supportsPastedSecretFiles;
  const requiresSelections =
    activePendingProgress?.activeQuestion?.multiSelect === true &&
    activePendingProgress.activeQuestion.required === true &&
    activePendingProgress.activeQuestion.minSelections !== undefined;
  const insertComposerDraftTerminalContext = useComposerDraftStore(
    (store) => store.insertTerminalContext,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  const setComposerDraftReplyTo = useComposerDraftStore((store) => store.setReplyTo);

  const providerModel = useComposerProviderModel({
    selection: providerSelection,
    providerCatalogKnown,
    multipleModelSelections,
    providerStatuses,
    settings,
    threadRef: composerDraftTarget,
    threadModelSelection: activeThread?.modelSelection,
    projectModelSelection: activeProjectDefaultModelSelection,
    promptInjectionState: getComposerPromptInjectionState(prompt),
    threadStarted: activeThread?.started ?? false,
  });
  const {
    providerInstanceEntries,
    selectedProviderEntry,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions,
    selectedModel,
    composerProviderState,
    noProviderAvailable,
    showProviderUnavailable,
    selectedModelSelection,
    modelOptionsByInstance,
  } = providerModel;
  const {
    mode: compatibleRuntimeMode,
    limits: runtimeModeLimits,
    ceilingDenial: runtimeModeCeilingDenial,
    ceilingFallback: runtimeModeCeilingFallback,
  } = permissions;
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  // One object per open, so a late close from an earlier wizard cannot clear a newer one.
  const [addProviderRequest, setAddProviderRequest] = useState<{
    environmentId: EnvironmentId;
  } | null>(null);
  const openAddProvider = useStableCallback(() => setAddProviderRequest({ environmentId }));
  const canAddProvider = canManageProviders && permissions.policyAllowsProviders;

  const providerSendBlockReason = getAntigravitySendBlockReason(
    selectedProviderEntry?.snapshot,
    selectedModel,
    m,
  );
  const sendDisabledReason =
    externalSendDisabledReason ??
    (multipleModelSelections?.length === 0 ? gt`Select at least one model.` : null) ??
    attachmentBlockReason ??
    runtimeModeCeilingDenial ??
    (multipleModelSelections === null ? providerSendBlockReason : null);
  const submissionTarget = activePendingProgress ? "pending-user-input" : "provider-turn";
  const {
    blocked: submissionBlocked,
    primaryActionReason,
    primaryActionUnavailable: primaryActionEnvironmentUnavailable,
  } = resolveComposerSubmissionState({
    submissionTarget,
    projectSelectionRequired,
    noProviderAvailable,
    sendDisabledReason,
    attachmentBlockReason,
    environmentUnavailable: environmentUnavailable !== null,
  });
  const selectedProviderStatus = selectedProviderEntry?.snapshot ?? null;
  const selectedProviderSkills = selectedProviderStatus
    ? resolveProviderSkillsForCwd(selectedProviderStatus, gitCwd)
    : NO_PROVIDER_SKILLS;
  const selectedProviderSlashCommands = selectedProviderStatus
    ? resolveProviderSlashCommandsForCwd(selectedProviderStatus, gitCwd)
    : NO_PROVIDER_SLASH_COMMANDS;
  const { refresh: refreshWorkspaceSnapshotOnTyping, scanning: workspaceSkillsScanning } =
    useProviderWorkspaceSnapshotRefresh({
      environmentId,
      gitCwd,
      instanceId: selectedProviderEntry?.instanceId,
    });

  const selectedPromptEffort = composerProviderState.promptEffort;
  const [composerCursor, setComposerCursor] = useState(() => {
    const value = isLiteralPendingAnswer ? (activePendingProgress?.customAnswer ?? prompt) : prompt;
    return collapseExpandedComposerCursor(value, value.length, isLiteralPendingAnswer);
  });
  const [promptCursorClamper] = useState(createPromptCursorClamper);
  const {
    trigger: composerTrigger,
    setTrigger: setComposerTrigger,
    editTrigger: editComposerTrigger,
    followCaret: followComposerCaret,
    resolveTrigger: resolveComposerTrigger,
    settleTrigger: settleComposerTrigger,
    dismissTrigger: dismissComposerTrigger,
    resetTrigger: resetComposerTrigger,
  } = useComposerTriggerState(() =>
    isLiteralPendingAnswer ? null : detectComposerTrigger(prompt, prompt.length),
  );
  const [composerHighlightedItemId, setComposerHighlightedItemId] = useState<string | null>(null);
  const composerSuggestionId = useId();
  const composerSuggestionListId = `${composerSuggestionId}-${encodeURIComponent(draftId ?? activeThreadId ?? "new")}-suggestions`;
  const promptHistoryPositionRef = useRef<{
    targetKey: string;
    position: ComposerPromptHistoryPosition;
  } | null>(null);
  const pendingPromptHistoryRef = useRef<{ targetKey: string } | null>(null);
  const [composerHighlightedSearchKey, setComposerHighlightedSearchKey] = useState<string | null>(
    null,
  );
  const [isDragOverComposer, setIsDragOverComposer] = useState(false);
  const [isComposerPrimaryActionsCompact, setIsComposerPrimaryActionsCompact] = useState(false);
  const [isComposerModelPickerOpen, setIsComposerModelPickerOpen] = useState(false);
  const isMobileViewport = useMediaQuery("max-sm");
  const isSoftwareKeyboardOpen = useSoftwareKeyboardOpen();
  const hasSoftwareKeyboard = useHasSoftwareKeyboard();
  const {
    composerEditorRef,
    composerFormRef,
    composerSurfaceRef,
    isComposerFocused,
    markComposerFocused,
    expandMobileComposer,
    blurMobileComposerAfterSend,
    scheduleComposerCollapseCheck,
  } = useComposerCollapse(isMobileViewport, activePendingUserInput?.requestId ?? null);
  const [composerSubmissionError, setComposerSubmissionError] = useState<string | null>(null);
  const [composerMenuAnchor, setComposerMenuAnchor] = useState<HTMLDivElement | null>(null);
  const [hasWrappedPrompt, observeWrappedPrompt] = useComposerMultilinePrompt();
  const hasMultilinePrompt = prompt.includes("\n") || hasWrappedPrompt;
  // A pending question stays expanded: its card moves into the banner dock,
  // so collapsing would leave the surface empty and squashed beneath it.
  const isComposerCollapsedMobile =
    isMobileViewport &&
    keys.length === 0 &&
    !forceExpandedOnMobile &&
    !isComposerFocused &&
    !hasMultilinePrompt &&
    pendingUserInputs.length === 0;

  const composerAttachInputRef = useRef<HTMLInputElement>(null);
  const footerStopRef = useRef<ComposerStopHandle>(null);
  const collapsedStopRef = useRef<ComposerStopHandle>(null);
  const providerInputRejectedRef = useRef(false);
  const composerSelectLockRef = useRef(false);
  const composerMenuItemsRef = useRef<ComposerCommandItem[]>([]);
  const activeComposerMenuItemRef = useRef<ComposerCommandItem | null>(null);
  const pendingThreadImportsRef = useRef<Map<string, number>>(new Map());
  const isRevertingCheckpointRef = useRef(isRevertingCheckpoint);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- publishes the committed checkpoint revert flag to a ref read by async handlers
  useLayoutEffect(() => {
    isRevertingCheckpointRef.current = isRevertingCheckpoint;
  });

  const backgroundThread = use(BackgroundThreadContext);
  const hiddenThread = use(HiddenThreadContext);
  // The window that shows this composer: a thread pop-out's keys and focus are its own.
  const view = useOwnerWindow();

  const composerSendState = deriveComposerSendState({
    prompt,
    imageCount: composerImages.length + composerFiles.length,
    existingAttachmentCount: queuedEdit?.attachments.length ?? 0,
    terminalContexts: composerTerminalContexts,
    elementContextCount:
      composerPreviewAnnotations.length +
      composerReviewComments.length +
      composerThreadContexts.length +
      composerEnvironmentContexts.length,
  });
  const composerTriggerKind = composerTrigger?.kind ?? null;
  const slashCommandAtPromptStart =
    composerTrigger?.kind === "slash-command" &&
    isTriggerAtPromptStart(
      activePendingProgress ? activePendingProgress.customAnswer : prompt,
      composerTrigger,
    );
  const compactSlashCommandAvailable =
    composerTrigger?.kind === "slash-command" &&
    !compactThreadUnavailable &&
    prompt.slice(composerTrigger.rangeEnd).trim() === "" &&
    composerImages.length + composerFiles.length === 0 &&
    composerDraft.persistedAttachments.length === 0 &&
    composerTerminalContexts.length === 0 &&
    composerPreviewAnnotations.length === 0 &&
    composerReviewComments.length === 0;
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const {
    items: composerMenuItems,
    settledTrigger: settledComposerTrigger,
    isLoading: isComposerMenuLoading,
    emptyState: composerMenuEmptyState,
  } = useComposerMenuItems({
    composerTrigger,
    environmentId,
    linkedEnvironments,
    gitCwd,
    activeThreadId,
    pullRequestProjectId,
    pullRequestRepository,
    threadPullRequests: activeThread?.pullRequests,
    sideChatAvailable: props.sideChatAvailable === true,
    sideChatDisabledReason: props.sideChatDisabledReason ?? null,
    forkAvailable: props.onForkLatest !== undefined,
    secretAvailable: canStorePastedSecrets && !requiresSelections,
    freshSessionAvailable: props.onFreshSession !== undefined,
    compactSlashCommandAvailable,
    slashCommandAtPromptStart,
    selectedProvider,
    selectedProviderSkills:
      composerTrigger &&
      (activePendingProgress?.customAnswer ?? prompt)[composerTrigger.rangeStart] === ":"
        ? selectedProviderSkills.filter(providerSkillHasFile)
        : selectedProviderSkills,
    selectedProviderSlashCommands,
    showSkillsInSlashMenu: settings.showSkillsInSlashMenu,
    workspaceSkillsScanning,
    questionAttachmentTarget,
    modelMentions: { instanceEntries: providerInstanceEntries, modelOptionsByInstance },
  });

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- search results from the server decide whether text typed past a space is still a name
  useLayoutEffect(() => {
    if (settledComposerTrigger !== composerTrigger) {
      settleComposerTrigger(composerTrigger, settledComposerTrigger);
    }
  });
  const composerMenuOpen = isComposerMenuShown(composerTrigger, composerMenuItems.length);
  const composerMenuSearchKey = composerTrigger
    ? `${composerSuggestionListId}:${composerTrigger.kind}:${composerTrigger.query.trim().toLowerCase()}`
    : null;
  const activeComposerMenuItemId = resolveComposerMenuActiveItemId({
    items: composerMenuItems,
    highlightedItemId: composerHighlightedItemId,
    currentSearchKey: composerMenuSearchKey,
    highlightedSearchKey: composerHighlightedSearchKey,
  });
  const activeComposerMenuItem =
    composerMenuItems.find((item) => item.id === activeComposerMenuItemId) ?? null;

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- publishes committed composer menu state to refs read by editor key handlers
  useLayoutEffect(() => {
    composerMenuItemsRef.current = composerMenuItems;
    activeComposerMenuItemRef.current = activeComposerMenuItem;
  });

  const isComposerApprovalState = activePendingApproval !== null;
  // A send declines the approvals shown here to redirect the agent, so it steers the waiting
  // turn instead of queueing behind it. Approvals the typing guard holds stay unseen and pending.
  const followUpBehavior = pendingApprovals.some(
    (approval) => !heldRequestIds.has(approval.requestId),
  )
    ? "steer"
    : settings.followUpBehavior;
  const isChoiceOnlyPendingQuestion =
    activePendingProgress?.activeQuestion?.allowCustomAnswer === false;
  const showCollapsedMobilePromptRow = isComposerCollapsedMobile;
  const showComposerAttachAction =
    fileStagingLimit !== null &&
    (!activePendingProgress ||
      (supportsQuestionAttachments &&
        activePendingProgress.activeQuestion?.allowCustomAnswer !== false));
  const composerFooterHasWideActions = activePendingProgress !== null;

  const editPromptFromTraits = (edit: (prompt: string) => string) => {
    const currentPrompt = getComposerDraft(composerDraftTarget)?.prompt ?? "";
    const nextPrompt = edit(currentPrompt);
    if (nextPrompt === currentPrompt) return;
    if (nextPrompt === promptRef.current) {
      scheduleComposerFocus();
      return;
    }
    promptRef.current = nextPrompt;
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
    const nextCursor = collapseExpandedComposerCursor(nextPrompt, nextPrompt.length);
    setComposerCursor(nextCursor);
    setComposerTrigger(detectComposerTrigger(nextPrompt, nextPrompt.length));
    scheduleComposerFocus();
  };
  const editPromptFromTraitsStable = useStableCallback(editPromptFromTraits);
  const promptUltrathink = readPromptUltrathink(prompt);

  const [inlineRestingControlsHost, setInlineRestingControlsHost] = useState<HTMLDivElement | null>(
    null,
  );
  const {
    controlsRef: restingComposerControlsRef,
    attachControls: attachRestingComposerControls,
    hiddenBlockCount: restingControlsHiddenBlockCount,
    iconOnlyBlockCount: restingControlsIconOnlyBlockCount,
    controlsVisible: restingControlsVisible,
  } = useRestingComposerControlsLayout(inlineRestingControlsHost);
  const {
    attachControls: attachExpandedComposerControls,
    hiddenBlockCount: expandedControlsHiddenBlockCount,
    iconOnlyBlockCount: expandedControlsIconOnlyBlockCount,
  } = useRestingComposerControlsLayout(null, true);
  const hasMessageToSend = composerSendState.hasSendableContent || messageHasPreparingImages;
  const showResumeAction =
    canResume &&
    !composerDraftHasUserContent(composerDraft) &&
    !messageHasPreparingImages &&
    !isEditingQueuedMessage;
  const collapsedComposerPrimaryActionDisabled =
    phase === "running" ||
    isSendBusy ||
    composerSendHeld ||
    !canOperateThread ||
    submissionBlocked ||
    primaryActionEnvironmentUnavailable ||
    (!hasMessageToSend && !showResumeAction);
  const collapsedComposerPrimaryActionLabel = composerSendHeld
    ? gt`Sending when ready`
    : showResumeAction
      ? gt`Resume thread`
      : props.resumeCompactionTokens !== null && !props.keepFullHistory
        ? gt`Open composer to compact and send`
        : gt`Send message`;
  const showMobilePendingAnswerActions =
    isMobileViewport && !isComposerCollapsedMobile && activePendingProgress !== null;

  const setPrompt = (nextPrompt: string) => {
    setComposerDraftPrompt(composerDraftTarget, nextPrompt);
  };

  const addComposerFilesToDraft = (
    files: ComposerFileAttachment[],
    options?: { readonly allowDuplicates?: boolean; readonly addition?: AttachmentAddition },
  ) =>
    addComposerDraftFiles(attachmentDraftTarget, files, {
      ...options,
      appendReference: questionAttachmentTarget === null,
    });

  const removeComposerFileFromDraft = (fileId: string) => {
    if (questionAttachmentTarget && activeAnswerBlocked) return;
    // Hydrated uploads use persisted attachment ids, not queue keys.
    const file = readComposerDraft(attachmentDraftTarget).files.find(
      (candidate) => candidate.id === fileId,
    );
    if (file) {
      releaseDraftAttachment(file);
    } else {
      releaseAttachmentUpload(fileId);
    }
    removeComposerDraftFile(attachmentDraftTarget, fileId);
  };

  const setComposerDraftThreadContexts = useComposerDraftStore((store) => store.setThreadContexts);
  const setComposerDraftEnvironmentContexts = useComposerDraftStore(
    (store) => store.setEnvironmentContexts,
  );
  const { copyComposerSnapshotStable, buildContextClipboardFragmentStable } =
    useComposerContextCopy({
      environmentId,
      activeThreadId,
      composerDraft,
      attachmentDraft,
      uploadsByImageId,
      activeQueuedEdit,
    });
  const saveComposerImageEdit = async (imageId: string, file: File) => {
    if (questionAttachmentTarget && activeAnswerBlocked) return null;
    const prepared = await prepareImageForAttachment(file, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, {
      resize: readResizeImageAttachments(),
    }).catch(() => null);
    if (!prepared?.ok) return null;
    await readComposerImageBytes(prepared.file);
    // The edited bytes replace the old ones under the same id, so its finished upload is stale.
    releaseAttachmentUpload(imageId);
    if (!replaceComposerDraftImageFile(attachmentDraftTarget, imageId, prepared.file)) return null;
    const stored = getComposerDraft(attachmentDraftTarget)?.images.find(
      (image) => image.id === imageId,
    );
    return stored ? { src: stored.previewUrl, file: stored.file } : null;
  };
  const saveComposerImageEditStable = useStableCallback(saveComposerImageEdit);
  // Stable after the callbacks it reads, so the compiler can cache the actions every chip reads.
  const expandImageStable = useStableCallback(expandComposerImage);
  const composerContextActions = { ...composerContextActionsBase, expandImage: expandImageStable };
  const {
    countReservedAttachments,
    importContextRecords,
    importContextFragment,
    importContextFragmentStable,
  } = useComposerContextImport({
    environmentId,
    linkedEnvironments,
    activeThreadId,
    composerDraftTarget,
    attachmentDraftTarget,
    attachmentTargetKey,
    questionAttachmentTarget,
    pendingUserInputs,
    composerContextRecords,
    composerImages,
    pendingThreadImportsRef,
    addComposerFilesToDraft,
    removedQueuedAttachments: activeQueuedEdit?.removedAttachments,
    onRestoreQueuedAttachment: activeQueuedEdit?.restoreAttachment,
  });

  const answeringPendingQuestion = activePendingProgress !== null;
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- keeps the shared prompt ref in step with the committed draft prompt for imperative handlers
  useEffect(() => {
    if (isLiteralPendingAnswer) return;
    // A handoff can fill an empty draft after the composer mounted and took focus; its caret
    // belongs after that text, not at the start where the empty draft left it.
    if (!answeringPendingQuestion && promptRef.current === "" && prompt !== "") {
      const { cursor, trigger } = composerStateAtPromptEnd(prompt);
      setComposerCursor(cursor);
      resetComposerTrigger(trigger);
    }
    promptRef.current = prompt;
  }, [answeringPendingQuestion, isLiteralPendingAnswer, prompt, promptRef, resetComposerTrigger]);
  if (!activePendingProgress) {
    const boundedCursor = promptCursorClamper.clamp(prompt, composerCursor);
    if (boundedCursor !== composerCursor) setComposerCursor(boundedCursor);
  }

  if (composerSubmissionError !== null) {
    const nextError = getComposerPromptLengthValidationMessage(prompt, m);
    if (nextError !== composerSubmissionError) {
      setComposerSubmissionError(nextError);
    }
  }

  const providerInputSignature = (promptValue: string) =>
    [
      composerPreviewAnnotations,
      composerReviewComments,
      composerTerminalContexts,
      promptValue,
      selectedModel,
      selectedPromptEffort,
      selectedProvider,
    ] as const;
  const [providerInputSubmissionError, setProviderInputSubmissionError] = useState<{
    readonly message: string;
    readonly inputs: ReturnType<typeof providerInputSignature>;
  } | null>(null);
  if (
    providerInputSubmissionError !== null &&
    providerInputSignature(prompt).some(
      (value, index) => value !== providerInputSubmissionError.inputs[index],
    )
  ) {
    setProviderInputSubmissionError(null);
  }

  // Never stamp the default top-row fallback into state, or stale kept results stick after a new search resolves.
  const keepComposerHighlight =
    composerHighlightedItemId !== null &&
    composerHighlightedSearchKey === composerMenuSearchKey &&
    activeComposerMenuItemId === composerHighlightedItemId;
  if (
    !keepComposerHighlight &&
    (composerHighlightedItemId !== null || composerHighlightedSearchKey !== null)
  ) {
    setComposerHighlightedItemId(null);
    setComposerHighlightedSearchKey(null);
  }

  const lastSyncedPendingInputRef = useRef<{
    requestId: string | null;
    questionId: string | null;
  } | null>(null);

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- moves the prompt ref and caret to the end when the pending question or its answer changes externally
  useEffect(() => {
    const nextCustomAnswer = activePendingProgress?.customAnswer;
    if (typeof nextCustomAnswer !== "string") {
      if (lastSyncedPendingInputRef.current !== null) {
        promptRef.current = prompt;
        const { cursor, trigger } = composerStateAtPromptEnd(prompt);
        setComposerCursor(cursor);
        resetComposerTrigger(trigger);
      }
      lastSyncedPendingInputRef.current = null;
      return;
    }

    const nextRequestId = activePendingUserInput?.requestId ?? null;
    const nextQuestionId = activePendingProgress?.activeQuestion?.id ?? null;
    const questionChanged =
      lastSyncedPendingInputRef.current?.requestId !== nextRequestId ||
      lastSyncedPendingInputRef.current?.questionId !== nextQuestionId;
    const textChangedExternally = promptRef.current !== nextCustomAnswer;

    lastSyncedPendingInputRef.current = {
      requestId: nextRequestId,
      questionId: nextQuestionId,
    };

    if (!questionChanged && !textChangedExternally) {
      return;
    }

    promptRef.current = nextCustomAnswer;
    const { cursor, trigger } = composerStateAtPromptEnd(nextCustomAnswer, isLiteralPendingAnswer);
    setComposerCursor(cursor);
    resetComposerTrigger(trigger);
    setComposerHighlightedItemId(null);
  }, [
    activePendingProgress?.customAnswer,
    activePendingProgress?.activeQuestion?.id,
    isLiteralPendingAnswer,
    activePendingUserInput?.requestId,
    prompt,
    promptRef,
    resetComposerTrigger,
  ]);

  const composerSessionKey = `${draftId ?? ""}:${activeThreadId ?? ""}:${isLiteralPendingAnswer}`;
  const [shownComposerSessionKey, setShownComposerSessionKey] = useState(composerSessionKey);
  if (shownComposerSessionKey !== composerSessionKey) {
    setShownComposerSessionKey(composerSessionKey);
    setComposerHighlightedItemId(null);
    setComposerHighlightedSearchKey(null);
    setComposerSubmissionError(null);
    setProviderInputSubmissionError(null);
    const pendingAnswer = activePendingProgress?.customAnswer;
    const { cursor, trigger } = composerStateAtPromptEnd(
      typeof pendingAnswer === "string" ? pendingAnswer : prompt,
      isLiteralPendingAnswer,
    );
    setComposerCursor(cursor);
    resetComposerTrigger(trigger);
    setIsDragOverComposer(false);
  }

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- observes composer form resizes to switch the footer and primary actions between compact layouts
  useLayoutEffect(() => {
    const composerForm = composerFormRef.current;
    if (!composerForm) return;
    const measureCompactLayouts = () => {
      const composerFormWidth = composerForm.clientWidth;
      const options = { hasWideActions: composerFooterHasWideActions };
      setIsComposerPrimaryActionsCompact(
        shouldUseCompactComposerFooter(composerFormWidth, options) &&
          shouldUseCompactComposerPrimaryActions(composerFormWidth, options),
      );
    };

    measureCompactLayouts();
    return observeResize(composerForm, measureCompactLayouts);
  }, [composerFormRef, composerFooterHasWideActions]);

  useComposerImagePersistence(attachmentDraftTarget, composerImages);
  const retainedContextPayloads = useRetainedContextPayloads(composerDraftTargetKey);

  const onPromptChange = (
    nextPrompt: string,
    nextCursor: number,
    expandedCursor: number,
    cursorAdjacentToMention: boolean,
    contextIds: string[],
    textChanged: boolean,
    fromHistory = false,
  ) => {
    refreshWorkspaceSnapshotOnTyping();
    const updateTrigger = () => {
      if (textChanged) {
        editComposerTrigger(nextPrompt, expandedCursor, cursorAdjacentToMention);
      } else {
        followComposerCaret(nextPrompt, expandedCursor, cursorAdjacentToMention);
      }
    };
    if (activePendingProgress?.activeQuestion && pendingUserInputs.length > 0) {
      if (activePendingProgress.activeQuestion.allowCustomAnswer === false) return;
      setComposerCursor(nextCursor);
      updateTrigger();
      // Resetting selection here can re-enter Lexical with stale skill-token offsets.
      promptRef.current = nextPrompt;
      onChangeActivePendingUserInputCustomAnswer(
        activePendingProgress.activeQuestion.id,
        nextPrompt,
      );
      return;
    }
    onTypingGuardDraftChange();
    if (textChanged) props.onPromptEdit();
    if (textChanged) pendingPromptHistoryRef.current = null;
    promptRef.current = nextPrompt;
    setPrompt(nextPrompt);
    if (promptHistoryPositionRef.current?.position.recalled !== nextPrompt) {
      promptHistoryPositionRef.current = null;
    }
    if (!isLiteralPendingAnswer) {
      promptCursorClamper.markEditorCursor(nextPrompt, nextCursor);
    }
    setComposerCursor(nextCursor);
    updateTrigger();
    if (contextIds.length === 0 && composerContextRecords.size === 0) return;
    reconcileDraftContextReferences({
      target: composerDraftTarget,
      draft: composerDraft,
      contextIds,
      fromHistory,
      retained: retainedContextPayloads,
      queuedEdit: activeQueuedEdit,
    });
  };
  const onPromptChangeStable = useStableCallback(onPromptChange);

  const {
    applyPromptReplacement,
    applyPromptReplacementStable,
    readComposerSnapshot,
    readComposerSnapshotStable,
    readLiveComposerSelection,
  } = useComposerPromptEdits({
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
    activePendingQuestion: activePendingUserInput ? activePendingProgress?.activeQuestion : null,
  });

  const dictationDisabled =
    !canOperateThread ||
    environmentUnavailable !== null ||
    projectSelectionRequired ||
    isComposerApprovalState ||
    activeAnswerBlocked ||
    activePendingProgress?.activeQuestion?.allowCustomAnswer === false;
  const { persistentDraft, citationVoiceDraft, saveCitationDraftToPromptStable } =
    useComposerVoiceDrafts({
      navigate,
      routeThreadRef,
      isDraft: routeKind === "draft",
      label: activeThread?.title ?? null,
      activeThreadId,
      composerDraftTarget,
      questionAttachmentTarget,
      questionRequest,
      activePendingProgress,
      prompt,
      promptRef,
    });
  const acceptsAudio =
    !activePendingProgress &&
    fileStagingLimit !== null &&
    multipleModelSelections === null &&
    selectedProviderStatus !== null &&
    selectedProviderStatus.models.some(
      (model) => model.slug === selectedModel && model.supportsAudioInput === true,
    );
  const speechInput = useEnvironmentSpeechInput({
    acceptsAudio,
    attachAudio: async (wav, addition) => {
      const file = recordingFile(wav);
      const { staged } = await stageComposerAttachments([file], { addition });
      if (!staged) throw new Error(gt`Could not finish voice recording.`);
      saveVoiceRecording(file);
    },
    environmentId,
    projectId: activeProjectId,
    projectName,
    ownerKey: questionAttachmentTarget ?? composerDraftTargetKey,
    disabled: dictationDisabled,
    label: activeThread?.title ?? null,
    presented: !hiddenThread,
    allowDraftEdits: true,
    readsActivity: false,
    offerSetup: false,
    inlineSetup: true,
    persistentDraft,
    waitForSubmission: (signal) => pendingDraftWork.wait(attachmentTargetKey, signal),
    waitForDraft: (signal) => composerEditorRef.current?.waitForComposition(signal),
    readDraft: () => {
      const snapshot = readComposerSnapshot();
      return {
        text: snapshot.value,
        selection: composerEditorRef.current?.readSelectionRange() ?? {
          start: snapshot.expandedCursor,
          end: snapshot.expandedCursor,
        },
      };
    },
    commitDraft: (text, selection) => {
      const snapshot = readComposerSnapshot();
      applyPromptReplacement(0, snapshot.value.length, text, {
        expectedText: snapshot.value,
        selectionAfterReplace: selection,
        focusEditorAfterReplace: false,
      });
    },
  });
  const { blocksSubmission: voiceInputActive, submitAfterDictation } = speechInput;
  // Another question in the same card may still be recording or transcribing while on the last question.
  const otherQuestionVoiceActive =
    speechInput.busyElsewhere &&
    activeThreadId !== null &&
    activePendingUserInput !== null &&
    hasActiveVoiceInputForQuestionRequest(
      environmentId,
      activeThreadId,
      activePendingUserInput.requestId,
      activePendingUserInput.questions,
    );
  const finalAnswerWaitingForVoice =
    activePendingProgress?.isLastQuestion === true && otherQuestionVoiceActive;
  const pendingPrimaryAction = activePendingProgress
    ? {
        questionIndex: activePendingProgress.questionIndex,
        isLastQuestion: activePendingProgress.isLastQuestion,
        canAdvance:
          activePendingProgress.canAdvance && !attachmentBlockReason && !finalAnswerWaitingForVoice,
        isResponding: activeAnswerBlocked,
        isComplete: activePendingProgress.isComplete,
      }
    : null;
  const submitAfterPreparingImages = useSubmitAfterPreparingImages(
    attachmentTargetKey,
    submissionBlocked,
    JSON.stringify([
      activePendingProgress?.customAnswer ?? "",
      activePendingProgress?.selectedOptionValues ?? [],
    ]),
    [...composerImages, ...composerFiles].map((attachment) => attachment.id),
  );
  const primaryActionSendDisabledReason =
    primaryActionReason ?? (speechInput.preparing ? gt`Preparing voice input` : null);
  const composerSuggestionsVisible =
    composerMenuOpen && !hiddenThread && !speechInput.freezesEditor;
  const composerSuggestionListVisible = composerSuggestionsVisible && composerMenuItems.length > 0;
  const dictationShortcutLabel = useDictationShortcut({
    keybindings,
    speech: speechInput,
    menuOpen: composerSuggestionsVisible,
    disabled: dictationDisabled,
    terminalOpen,
    modelPickerOpen: isComposerModelPickerOpen,
    ...(backgroundThread ? { targetRef: composerFormRef } : {}),
  });
  const { floatingLevel, inlineLevel } = useComposerDictationMeter({
    speechInput,
    composerFormRef,
    ownerKey: questionAttachmentTarget ?? composerDraftTargetKey,
    scrollToEndShown: props.scrollToEndShown,
  });

  const resolveActiveComposerTrigger = (): {
    snapshot: { value: string; cursor: number; expandedCursor: number };
    trigger: ComposerTrigger | null;
  } => {
    const snapshot = readComposerSnapshot();
    return {
      snapshot,
      trigger: isLiteralPendingAnswer
        ? null
        : resolveComposerTrigger(snapshot.value, snapshot.expandedCursor),
    };
  };

  const insertSkillText = useStableCallback(
    (input: {
      sessionKey: string;
      targetKey: string;
      prompt: string;
      trigger: ComposerTrigger;
      instructions: string | null;
    }) => {
      if (
        !composerEditorRef.current ||
        input.sessionKey !== `${environmentId}:${gitCwd}:${composerSessionKey}` ||
        input.targetKey !== attachmentTargetKey ||
        promptRef.current !== input.prompt
      )
        return;
      const selection = composerEditorRef.current.readSelectionRange();
      if (selection.start !== input.trigger.rangeEnd || selection.end !== input.trigger.rangeEnd)
        return;
      if (input.instructions === null) {
        toastManager.add({
          type: "error",
          title: gt`Couldn't insert skill instructions. Choose a complete, readable local skill file.`,
        });
        return;
      }
      const lengthError = answeringPendingQuestion
        ? null
        : getComposerPromptLengthValidationMessage(
            `${input.prompt.slice(0, input.trigger.rangeStart)}${input.instructions}\n${input.prompt.slice(input.trigger.rangeEnd)}`,
            m,
          );
      if (lengthError !== null) {
        toastManager.add({ type: "error", title: lengthError });
        return;
      }
      if (
        applyPromptReplacement(
          input.trigger.rangeStart,
          input.trigger.rangeEnd,
          `${input.instructions}\n`,
          {
            expectedText: input.prompt.slice(input.trigger.rangeStart, input.trigger.rangeEnd),
          },
        )
      )
        setComposerHighlightedItemId(null);
    },
  );
  const onSelectComposerItem = (item: ComposerCommandItem) => {
    if (speechInput.freezesEditor || composerSelectLockRef.current) return;
    composerSelectLockRef.current = true;
    view.requestAnimationFrame(() => {
      composerSelectLockRef.current = false;
    });
    const { snapshot, trigger } = resolveActiveComposerTrigger();
    if (!trigger) return;

    if (item.type === "skill") {
      if (snapshot.value[trigger.rangeStart] === ":") {
        if (!environmentId || !gitCwd) return;
        const workKey = attachmentTargetKey;
        if (pendingDraftWork.has(workKey)) return;
        void pendingDraftWork.readSkillText(workKey, async () => {
          const result = await executeAtomQuery(
            appAtomRegistry,
            projectEnvironment.readFile({
              environmentId,
              input: { cwd: gitCwd, relativePath: item.skill.path },
            }),
            { refresh: true, signal: AbortSignal.timeout(15_000) },
          );
          insertSkillText({
            sessionKey: `${environmentId}:${gitCwd}:${composerSessionKey}`,
            targetKey: workKey,
            prompt: snapshot.value,
            trigger,
            instructions:
              result._tag === "Success" ? providerSkillInstructions(result.value) : null,
          });
        });
        return;
      }
    }
    if ("command" in item && item.command === "secret") {
      const applied = applyPromptReplacement(trigger.rangeStart, trigger.rangeEnd, "", {
        expectedText: snapshot.value.slice(trigger.rangeStart, trigger.rangeEnd),
        focusEditorAfterReplace: false,
      });
      if (applied) {
        setComposerHighlightedItemId(null);
        startAddingSecret(trigger.rangeStart);
      }
      return;
    }
    applyComposerCommand({
      item,
      trigger,
      prompt: snapshot.value,
      menuItems: composerMenuItemsRef.current,
      environmentId,
      cwd: gitCwd,
      draftTarget: composerDraftTarget,
      attachmentTarget: attachmentDraftTarget,
      sideChatDisabled: Boolean(props.sideChatDisabledReason),
      openModelPicker: () => setIsComposerModelPickerOpen(true),
      forkLatest: (consume) => {
        void props.onForkLatest?.(
          () =>
            composerMountedRef.current &&
            composerDraftTargetKeyRef.current === composerDraftTargetKey &&
            promptRef.current === snapshot.value &&
            countPreparingComposerImages(composerDraftTargetKey) === 0 &&
            consume(),
        );
      },
      onFreshSession: props.onFreshSession,
      onUsageLimitsCommand: props.onUsageLimitsCommand,
      replace: (start, end, text, options) => {
        const applied = applyPromptReplacement(start, end, text, options);
        if (applied) setComposerHighlightedItemId(null);
        return applied;
      },
    });
  };
  const onSelectComposerItemStable = useStableCallback(onSelectComposerItem);

  const onComposerMenuItemHighlighted = (itemId: string | null) => {
    setComposerHighlightedItemId(itemId);
    setComposerHighlightedSearchKey(composerMenuSearchKey);
  };
  const onComposerMenuItemHighlightedStable = useStableCallback(onComposerMenuItemHighlighted);
  const onDismissComposerMenuStable = useStableCallback(() => {
    dismissComposerTrigger(composerTrigger);
  });

  const nudgeComposerMenuHighlight = (key: "ArrowDown" | "ArrowUp") => {
    if (composerMenuItems.length === 0) return;
    const highlightedIndex = composerMenuItems.findIndex(
      (item) => item.id === activeComposerMenuItemId,
    );
    const normalizedIndex = highlightedIndex >= 0 ? highlightedIndex : key === "ArrowDown" ? -1 : 0;
    const offset = key === "ArrowDown" ? 1 : -1;
    const nextIndex =
      (normalizedIndex + offset + composerMenuItems.length) % composerMenuItems.length;
    const nextItem = composerMenuItems[nextIndex];
    setComposerHighlightedItemId(nextItem?.id ?? null);
    setComposerHighlightedSearchKey(composerMenuSearchKey);
  };

  const shouldBlurMobileComposerOnSubmit = () => {
    if (!isSoftwareKeyboardOpen) return false;
    if (isSendBusy || submissionBlocked || environmentUnavailable !== null || phase === "running") {
      return false;
    }
    if (activePendingProgress) {
      return activePendingProgress.isLastQuestion && activePendingProgress.isComplete;
    }
    return hasMessageToSend;
  };

  const turnInProgress = phase === "running" || phase === "connecting";
  const readSubmissionIntent = (event: KeyboardEvent) =>
    composerSubmissionIntentForKey({
      event,
      keybindings,
      context: () => getShortcutContext(event.target),
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: routeKind === "draft",
      isRunning: turnInProgress,
      sendShortcut: settings.sendShortcut,
      prompt: promptRef.current,
    });
  const dispatchModeFor = (intent?: ComposerSubmissionIntent) =>
    resolveComposerDispatchMode({
      running: turnInProgress,
      alternateModifier: intent === "alternate",
      activeTurnDefault: followUpBehavior,
      canSteer,
    });
  const trySubmit = useStableCallback(
    (
      retry: (afterDictation?: boolean) => void,
      event?: { preventDefault: () => void },
      dispatchMode?: ComposerDispatchMode,
      submissionIntent?: ComposerSubmissionIntent,
      options?: {
        readonly afterDictation?: boolean;
        readonly fromShortcut?: boolean;
        readonly ctrlEnter?: boolean;
        readonly sendsQueuedMessage?: boolean;
      },
    ): boolean => {
      const resolvedDispatchMode = dispatchMode ?? dispatchModeFor(submissionIntent);
      if (voiceInputActive && !options?.afterDictation) {
        event?.preventDefault();
        const queuedOwnerKey = attachmentTargetKey;
        const cancelGeneration = composerAttachmentCancelGeneration(queuedOwnerKey);
        const capturedDraftTarget = composerDraftTarget;
        const capturedDetachedSend =
          questionAttachmentTarget === null ? captureDetachedSend() : null;
        const capturedSendContext =
          capturedDetachedSend !== null ? (composerRef.current?.getSendContext() ?? null) : null;
        const capturedSubmissionTarget = submissionTarget;
        submitAfterDictation((transcribedText) => {
          if (composerAttachmentCancelGeneration(queuedOwnerKey) !== cancelGeneration) return;
          const stillLive =
            composerMountedRef.current && attachmentTargetKeyRef.current === queuedOwnerKey;
          if (stillLive) {
            retry(true);
            return;
          }
          if (!capturedDetachedSend || !capturedSendContext) return;
          if (hasPendingKeys(queuedOwnerKey)) {
            toastManager.add({
              type: "info",
              title: gt`Dictation wasn’t sent. Secure or remove the keys in the original draft, then send again.`,
            });
            return;
          }
          if (
            pendingDraftWork.has(queuedOwnerKey) ||
            countPreparingComposerImages(queuedOwnerKey) > 0
          ) {
            return;
          }
          const liveTarget = resolveLiveComposerDraftTarget(capturedDraftTarget);
          const latestDraft =
            liveTarget !== null
              ? useComposerDraftStore.getState().getComposerDraft(liveTarget)
              : null;
          submitComposerDraft({
            resolve: m,
            prompt: transcribedText,
            submissionTarget: capturedSubmissionTarget,
            event: undefined,
            onSend: (sendEvent) => {
              capturedDetachedSend(sendEvent, resolvedDispatchMode, submissionIntent, undefined, {
                prompt: transcribedText,
                sendContext: {
                  ...capturedSendContext,
                  ...(latestDraft
                    ? {
                        images: latestDraft.images,
                        files: latestDraft.files,
                        terminalContexts: latestDraft.terminalContexts,
                        previewAnnotations: latestDraft.previewAnnotations,
                        reviewComments: latestDraft.reviewComments,
                        threadContexts: latestDraft.threadContexts,
                        environmentContexts: latestDraft.environmentContexts,
                      }
                    : {}),
                  prompt: transcribedText,
                },
              });
              return true;
            },
          });
        });
        return false;
      }
      if (
        finalAnswerWaitingForVoice ||
        submissionBlocked ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      ) {
        event?.preventDefault();
        return false;
      }
      if (composerSendHeld) {
        event?.preventDefault();
        return false;
      }
      // Sending now would leave a still-compressing image out of the answer, so wait for it.
      if (activeThreadId && questionAttachmentTarget && submitAfterPreparingImages(retry)) {
        event?.preventDefault();
        return false;
      }
      if (notifyIfDraftWorkPending(attachmentTargetKey, m)) {
        event?.preventDefault();
        return false;
      }
      if (
        options?.sendsQueuedMessage &&
        !activePendingProgress &&
        !isEditingQueuedMessage &&
        onSteerNextQueuedMessage()
      )
        return true;
      if (
        options?.fromShortcut &&
        isQueuedMessageSteerShortcut({
          intent: submissionIntent,
          dispatchMode: resolvedDispatchMode,
          requiresModifier: composerRequiresModifier(settings.sendShortcut, promptRef.current),
          ctrlEnter: options.ctrlEnter === true,
          isMac: isMacPlatform(navigator.platform),
        }) &&
        !activePendingProgress &&
        !isEditingQueuedMessage &&
        promptRef.current.trim().length === 0 &&
        !composerDraftHasUserContent(getComposerDraft(composerDraftTarget)) &&
        countPreparingComposerImages(attachmentTargetKey) === 0 &&
        onSteerNextQueuedMessage()
      ) {
        return true;
      }
      // An empty draft has nothing to send; Enter does what the Resume thread button does.
      if (showResumeAction && !activePendingProgress && promptRef.current.trim().length === 0) {
        event?.preventDefault();
        if (isSendBusy || environmentUnavailable !== null) return false;
        onResume();
        return true;
      }
      const submission = submitComposerDraft({
        resolve: m,
        prompt: promptRef.current,
        submissionTarget,
        event,
        onSend: (sendEvent) => {
          providerInputRejectedRef.current = false;
          onSend(sendEvent, resolvedDispatchMode, submissionIntent);
          return !providerInputRejectedRef.current;
        },
      });
      setComposerSubmissionError(submission.validationMessage);
      if (!submission.didDispatch) return false;
      onTypingGuardSend();
      if (shouldBlurMobileComposerOnSubmit()) {
        blurMobileComposerAfterSend();
      }
      return true;
    },
  );
  const turnActive = phase === "running" || phase === "connecting";
  const draftHasContent = composerDraftHasUserContent(composerDraft);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- the server ends the turn, so the draft written during it is marked while both are there
  useLayoutEffect(() => {
    if (turnActive && draftHasContent) markFollowUpDraft(composerDraftTarget);
  }, [turnActive, draftHasContent, composerDraftTarget]);
  // Send-and-next shares its default chord with steer/queue and Send now. While the thread still
  // looks like it means those, the chord must not leave it.
  const readSendAndNextChord = (event: KeyboardEvent) => {
    const { sendsQueuedMessage, followsUp } = sendAndNextChordMeanings({
      event,
      keybindings,
      context: () => getShortcutContext(event.target),
      isSoftwareKeyboardOpen,
      hasSoftwareKeyboard,
      isDraftThread: routeKind === "draft",
      sendShortcut: settings.sendShortcut,
      prompt: promptRef.current,
    });
    return {
      sendsQueuedMessage,
      staysInThread: followsUp && (isFollowUpDraft(composerDraftTarget) || threadOwesWork()),
    };
  };
  const submitComposer = (
    event?: { preventDefault: () => void },
    dispatchMode?: ComposerDispatchMode,
    submissionIntent?: ComposerSubmissionIntent,
    options?: {
      readonly afterDictation?: boolean;
      readonly fromShortcut?: boolean;
      readonly ctrlEnter?: boolean;
      readonly sendsQueuedMessage?: boolean;
      readonly staysInThread?: boolean;
    },
  ) => {
    const sendIntent = options?.staysInThread ? "foreground" : submissionIntent;
    function retry(afterDictation = false) {
      trySubmit(retry, undefined, dispatchMode, sendIntent, { afterDictation });
    }
    return trySubmit(retry, event, dispatchMode, sendIntent, options);
  };
  useDictationSubmissionShortcut({
    enabled: voiceInputActive && !speechInput.preparing,
    onKeyDown: (event) => {
      const intent = readSubmissionIntent(event);
      if (!intent) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      submitComposer(
        undefined,
        resolveComposerDispatchMode({
          running: phase === "running" || phase === "connecting",
          alternateModifier: intent === "alternate",
          canSteer,
          activeTurnDefault: followUpBehavior,
        }),
        intent === "next" && readSendAndNextChord(event).staysInThread ? "foreground" : intent,
      );
    },
  });
  const handleSubmitMessageStable = useStableCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      const alternateModifier = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
      const intent = turnInProgress && alternateModifier ? "alternate" : undefined;
      submitComposer(event, dispatchModeFor(intent), intent);
    },
  );
  const submitCitationAndSendStable = useStableCallback(() =>
    submitComposer(undefined, dispatchModeFor()),
  );
  // Escape dismisses the suggestion so Tab moves focus again.
  const { suggestion: promptSuggestion, dismiss: dismissPromptSuggestion } = usePromptSuggestion(
    environmentId,
    activeThreadId,
    activeThread?.suggestionRunId ?? null,
  );
  // After /clear the next message starts a fresh session that cannot see what the suggestion refers to.
  const freshSessionArmed = useFreshSessionArmed(scopedThreadKey(routeThreadRef));
  // Offered only where the default placeholder would show, so it never hides a pending question.
  const offeredPromptSuggestion =
    phase !== "running" &&
    !isSendBusy &&
    !freshSessionArmed &&
    !voiceInputActive &&
    composerContextRecords.size === 0 &&
    !isComposerApprovalState &&
    !activePendingProgress &&
    !projectSelectionRequired &&
    !showProviderUnavailable
      ? promptSuggestion
      : null;

  const canRecallPromptHistory = useStableCallback((targetKey: string, edge: "start" | "end") => {
    if (composerDraftTargetKey !== targetKey || pendingUserInputs.length > 0) return false;
    const draft = readComposerDraft(composerDraftTarget);
    return (
      draft.images.length === 0 &&
      draft.files.length === 0 &&
      draft.terminalContexts.length === 0 &&
      draft.previewAnnotations.length === 0 &&
      draft.reviewComments.length === 0 &&
      composerEditorRef.current?.isCaretOnVisualEdge(edge) === true
    );
  });

  const commandKeyInput: Parameters<typeof composerCommandKeyHandler>[0] = {
    readSubmissionIntent,
    cancelHeldSend: composerSendHeld ? cancelHeldSend : null,
    composerRichTextEnabled: settings.composerRichTextEnabled,
    isLiteralPendingAnswer,
    readPromptHistory,
    canRecallPromptHistory,
    pendingPromptHistoryRef,
    promptHistoryPositionRef,
    composerDraftTarget,
    promptRef,
    composerEditorRef,
    composerMenuItemsRef,
    activeComposerMenuItemRef,
    setComposerDraftPrompt,
    setComposerDraftThreadContexts,
    setComposerDraftEnvironmentContexts,
    setComposerCursor,
    setComposerTrigger,
    setComposerHighlightedItemId,
    dismissComposerTrigger,
    nudgeComposerMenuHighlight,
    onSelectComposerItem,
    resolveActiveComposerTrigger,
    readComposerSnapshot,
    applyPromptReplacement,
    submitComposer: (intent, event) =>
      submitComposer(undefined, dispatchModeFor(intent), intent, {
        fromShortcut: true,
        ctrlEnter:
          event.key === "Enter" &&
          event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          !event.altKey,
      }),
    promptSuggestion: offeredPromptSuggestion,
    dismissPromptSuggestion,
  };

  const {
    stashQueue,
    isStashMenuOpen,
    closeStashMenu,
    stashPulseKey,
    restoreStashEntryStable,
    deleteStashEntryStable,
    toggleStashMenuStable,
  } = useComposerStash({
    environmentId,
    linkedEnvironments,
    composerDraftTarget,
    promptRef,
    routeThreadRef,
    projectSelectionRequired,
    pendingUserInputs,
    activePendingProgress,
    prompt,
    composerMenuOpen,
    isComposerCollapsedMobile,
    attachmentTargetKey,
    hasPendingKeys: keys.length > 0,
    isComposerDraftTargetOpen: (key) =>
      composerMountedRef.current && composerDraftTargetKeyRef.current === key,
    composerEditorRef,
    isRevertingCheckpoint: () => isRevertingCheckpointRef.current,
    pendingThreadImportsRef,
    setComposerCursor,
    setComposerTrigger,
    importContextRecords,
    expandMobileComposer,
    editingQueuedMessage: activeQueuedEdit?.stash ?? null,
  });
  const composerControlsCollapsed = isComposerCollapsedMobile;
  // The collapsed mobile web composer keeps a second controls row inside the card.
  const showInlineRestingControls = isComposerCollapsedMobile;
  const composerControlsHidden = showInlineRestingControls && !restingControlsVisible;
  // Popovers and menus stack above app modals, so one left open would cover Settings or Usage.
  const composerMenusClosed = composerControlsHidden || hiddenThread || speechInput.freezesEditor;
  if (composerMenusClosed && isComposerModelPickerOpen) {
    setIsComposerModelPickerOpen(false);
  }
  const collapsedComposerImagePreviews =
    standaloneComposerImages.length > 0 ? (
      <ComposerRestingImagePreviews
        images={standaloneComposerImages}
        allImages={composerImages}
        resolvedTheme={resolvedTheme}
        onExpandImage={onExpandImage}
        onCopySnapshot={copyComposerSnapshotStable}
        onSaveImageEdit={saveComposerImageEditStable}
        onShowMore={expandMobileComposer}
      />
    ) : null;
  const { active: panelAnimationsActive, durationMs: panelAnimationDurationMs } =
    usePanelAnimationSettings();
  const composerMainSurfaceRef = useComposerRestingTransition(
    composerControlsCollapsed,
    restingComposerControlsRef,
    onComposerOverlayHeightChange,
    panelAnimationsActive,
    panelAnimationDurationMs,
  );
  const restingHiddenBlockCount = showInlineRestingControls
    ? restingControlsHiddenBlockCount
    : composerControlsCollapsed
      ? 0
      : expandedControlsHiddenBlockCount;
  const iconOnlyBlockCount = showInlineRestingControls
    ? restingControlsIconOnlyBlockCount
    : composerControlsCollapsed
      ? 0
      : expandedControlsIconOnlyBlockCount;
  const composerControls = (
    <ComposerPermissionsContext value={permissions.scope}>
      <ComposerControlsBar
        workspaceCwd={gitCwd}
        routeThreadRef={routeThreadRef}
        composerDraftTarget={composerDraftTarget}
        providerModel={providerModel}
        modelActions={modelActions}
        reportedModelSelection={reportedModelSelection}
        promptUltrathink={promptUltrathink}
        onPromptEdit={editPromptFromTraitsStable}
        permissions={permissions}
        defaultRuntimeMode={props.defaultRuntimeMode}
        composerControlsCollapsed={composerControlsCollapsed}
        effortDisplay={settings.effortDisplay}
        permissionsShownInStrip={props.permissionsShownInStrip}
        composerControlsHidden={composerMenusClosed}
        restingHiddenBlockCount={restingHiddenBlockCount}
        iconOnlyBlockCount={iconOnlyBlockCount}
        onAddProvider={canAddProvider ? openAddProvider : undefined}
        isSendBusy={isSendBusy}
        multipleModelsEnabled={routeKind === "draft" && supportsMultipleModels}
        keybindings={keybindings}
        terminalOpen={terminalOpen}
        modelPickerOpen={isComposerModelPickerOpen}
        onModelPickerOpenChange={setIsComposerModelPickerOpen}
      />
    </ComposerPermissionsContext>
  );
  // An open question owns the space above the composer. Only a machine problem,
  // which is why an answer could not go through, stays beside it.
  const replyTo = composerDraft?.replyTo ?? null;
  const draftRunsLocally = composerRunsDraftLocally({
    text: prompt,
    commandText: composerSendState.trimmedPrompt,
    // A send waits for compressing images, so they count as attached.
    hasAttachedContext:
      composerSendState.hasAttachedContext || allPreparingComposerImages.length > 0,
    hasReply: replyTo !== null,
    sideChat: props.sideChatAvailable === true || (props.sideChatDisabledReason ?? null) !== null,
    usageLimits:
      props.onUsageLimitsCommand !== undefined && !composerDraftHasNonPromptContent(composerDraft),
    codexFeedback: selectedProvider === "codex" && multipleModelSelections === null,
    fork:
      !isEditingQueuedMessage &&
      pendingApprovals.length === 0 &&
      incomingPendingUserInputs.length === 0 &&
      !composerDraftHasNonPromptContent(composerDraft),
    freshSession: props.onFreshSession !== undefined,
  });
  const replyBannerItems: readonly ComposerBannerStackItem[] = replyTo
    ? [
        {
          id: "reply-to",
          variant: "default",
          icon: <ReplyIcon />,
          title: replyTo.subagents
            ? gt`Replying to ${{ titles: replyTo.subagents.map((subagent) => subagent.title).join(", ") }}`
            : gt({ context: "banner title; the message being replied to follows" })`Replying to`,
          description: (
            <button
              type="button"
              className="cursor-pointer hover:text-foreground"
              onClick={() => {
                const { citation } = replyTo;
                const source = readThreadShell(
                  scopeThreadRef(citation.environmentId, citation.threadId),
                );
                openAssistantCitation(navigate, citation, sideChatParentId(source));
              }}
            >
              {assistantCitationLabel(replyTo.citation)}
            </button>
          ),
          dismissLabel: gt`Cancel reply`,
          ...(!speechInput.freezesEditor && {
            onDismiss: () => setComposerDraftReplyTo(composerDraftTarget, null),
          }),
        },
      ]
    : [];
  const player = useReadAloudPlayer(settings.readAloud.provider !== "off");
  const draftSaveFailed = useComposerDraftSaveFailed();
  const baseBanners: ComposerBannerStackItem[] = [...props.bannerItems, ...replyBannerItems];
  const conflictingPrompt =
    typeof draftSaveFailed === "object" ? draftSaveFailed.get(composerDraftTargetKey) : undefined;
  if (conflictingPrompt !== undefined) {
    baseBanners.push({
      id: "draft-conflict",
      group: "environment",
      variant: "warning",
      icon: <TriangleAlertIcon />,
      title: gt`Another tab edited the same part of this draft. Your changes are only in this window.`,
      actions: (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => saveConflictingDraft(composerDraftTargetKey, conflictingPrompt)}
        >
          {gt`Overwrite with this draft`}
        </Button>
      ),
    });
  } else if (draftSaveFailed === true) {
    baseBanners.push({
      id: "draft-save-failed",
      group: "environment",
      variant: "warning",
      icon: <TriangleAlertIcon />,
      title: gt`Could not save draft changes on this device. Keep this window open until they are saved.`,
      actions: (
        <Button type="button" size="xs" variant="ghost" onClick={retryComposerDraftSave}>
          {gt`Retry save`}
        </Button>
      ),
    });
  }
  const bannerItems: readonly ComposerBannerStackItem[] =
    runtimeModeCeilingDenial === undefined || activePendingProgress
      ? baseBanners
      : [
          ...baseBanners,
          {
            id: "managed-runtime-mode",
            variant: "warning",
            icon: <BuildingIcon />,
            title: runtimeModeCeilingDenial,
            ...(runtimeModeCeilingFallback === undefined
              ? {}
              : {
                  actions: (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => modelActions.onRuntimeModeChange(runtimeModeCeilingFallback)}
                    >
                      <T>
                        Switch to{" "}
                        <Var>{m(runtimeModeConfig[runtimeModeCeilingFallback].label)}</Var>
                      </T>
                    </Button>
                  ),
                }),
          },
        ];
  const shelfItems =
    activePendingUserInput !== null
      ? bannerItems.filter(
          (item) =>
            item.id === HELD_COMPOSER_SEND_BANNER_ID ||
            (item.group === "environment" &&
              (item.variant === "error" || item.variant === "warning")),
        )
      : bannerItems;

  const acceptsComposerText =
    !activeAnswerBlocked &&
    !isChoiceOnlyPendingQuestion &&
    (pendingUserInputs.length === 0 || Boolean(activePendingProgress?.activeQuestion)) &&
    !projectSelectionRequired;
  const canInsertComposerText = acceptsComposerText && !speechInput.freezesEditor;

  const insertComposerText = (
    text: string,
    /** A number is an expanded prompt offset. */
    position: "cursor" | "end" | number,
    options?: {
      ensureLeadingBoundary?: boolean;
      citationCommentAnchor?: AssistantCitationSourceAnchor;
      reservedDraftKey?: string;
      clipboardPaste?: PastedComposerClipboard;
      focus?: boolean;
    },
  ): boolean => {
    if (
      text.length === 0 ||
      !acceptsComposerText ||
      (speechInput.freezesEditor && options?.reservedDraftKey !== attachmentTargetKey) ||
      (options?.citationCommentAnchor && !composerEditorRef.current)
    ) {
      return false;
    }
    if (options?.clipboardPaste) {
      text = importPastedComposerText(options.clipboardPaste, importContextFragment);
    }
    const prompt = promptRef.current;
    const cursor =
      position === "cursor"
        ? readLiveComposerSelection().start
        : position === "end"
          ? prompt.length
          : position;
    const boundary = options?.ensureLeadingBoundary ? leadingBoundary(prompt, cursor) : "";
    const rangeEnd = extendReplacementRangeForTrailingSpace(prompt, cursor, text);
    return applyPromptReplacement(
      cursor,
      rangeEnd,
      `${boundary}${text}`,
      options?.citationCommentAnchor
        ? {
            citationComment: {
              start: cursor + boundary.length,
              sourceAnchor: options.citationCommentAnchor,
              insertedSpaces: { before: boundary !== "", after: rangeEnd === cursor },
            },
            focusEditorAfterReplace: false,
          }
        : options?.focus === false
          ? { focusEditorAfterReplace: false }
          : undefined,
    );
  };
  const insertComposerTextStable = useStableCallback(insertComposerText);

  const insertAttachmentReferences = (
    references: ReadonlyArray<ComposerContextReference>,
    selection?: { start: number; end: number },
    pendingInsertion?: ComposerAttachmentInsertion,
    focus = true,
  ): boolean => {
    if (references.length === 0) return false;
    // Question answers carry attachments beside the answer, never as chips. Falling back to
    // the thread prompt here would hide the file behind a reference the question never shows.
    if (questionAttachmentTarget) return false;
    return insertAttachmentReferencesForDraft({
      target: composerDraftTarget,
      liveAttachmentTargetKey: attachmentTargetKeyRef.current,
      references,
      insertReferences: () => {
        if (pendingInsertion?.insert(references)) return true;
        if (selection) {
          const edit = inlineContextReferenceReplacement(promptRef.current, selection, references);
          return applyPromptReplacementStable(edit.start, edit.end, edit.text, {
            focusEditorAfterReplace: focus,
          });
        }
        const text = references.map(formatInlineContextReference).join(" ");
        const inserted = insertComposerTextStable(`${text} `, "cursor", {
          ensureLeadingBoundary: true,
          focus,
        });
        if (!inserted) {
          setPrompt(ensureInlineContextReferences(promptRef.current, references));
        }
        return true;
      },
    });
  };

  const insertComposerTextAtEnd = (
    text: string,
    options?: Parameters<typeof insertComposerText>[2],
  ) => {
    const inserted = insertComposerText(text, "end", options);
    if (inserted && isComposerCollapsedMobile) {
      // Reveal the mobile editor before its focus frame.
      expandMobileComposer();
    }
    return inserted;
  };
  const insertComposerTextAtEndStable = useStableCallback(insertComposerTextAtEnd);

  const {
    resolveFolderTarget,
    addComposerFolders: addComposerFoldersStable,
    pickComposerFolder,
  } = useComposerFolders({
    freezesEditor: speechInput.freezesEditor,
    gitCwd,
    environmentId,
    primaryEnvironmentId,
    attachmentTargetKeyRef,
    composerMountedRef,
    insertTextAtEnd: insertComposerTextAtEndStable,
    focusComposer,
  });

  const {
    createLocalFileFallbackPathResolver,
    insertLocalFileFallbackPaths: insertLocalFileFallbackPathsStable,
  } = useComposerLocalFileFallback({
    resolveFolderTarget,
    runtimeMode: compatibleRuntimeMode,
    runtimeModeCeilingDenial,
    runtimeModeLimits,
    canInsertComposerText,
    activePendingProgress,
    composerMountedRef,
    attachmentTargetKeyRef,
    promptRef,
    isLiteralPendingAnswer,
    readLiveComposerSelection,
    applyPromptReplacement: applyPromptReplacementStable,
    onInserted: isComposerCollapsedMobile ? expandMobileComposer : undefined,
  });

  const { addComposerAttachments, stageComposerAttachments, removeComposerImage, foldPastedText } =
    useComposerAttachmentIntake({
      activeThreadId,
      activePendingProgress,
      activePendingIsResponding: activeAnswerBlocked,
      pendingUserInputs,
      supportsQuestionAttachments,
      isLiteralPendingAnswer,
      projectSelectionRequired,
      questionAttachmentTarget,
      composerDraftTarget,
      fileStagingLimit,
      indirectUploadRoute,
      existingAttachmentNames: activeQueuedEdit?.attachments.map(
        ({ attachment }) => attachment.name,
      ),
      promptRef,
      composerEditorRef,
      isRevertingCheckpointRef,
      setThreadError,
      countReservedAttachments,
      addComposerFilesToDraft,
      insertAttachmentReferences,
      createLocalFileFallbackPathResolver,
      insertLocalFileFallbackPaths: insertLocalFileFallbackPathsStable,
    });

  const addComposerAttachmentsAndFocus = (files: File[]) => {
    if (speechInput.freezesEditor) return;
    const draftKey = attachmentTargetKeyRef.current;
    // Inserting a chip refocuses the editor after the draft renders. Intake can finish after a
    // switch to another chat; leave that chat's focus alone.
    void addComposerAttachments(files).then((inserted) => {
      const sameDraft = composerMountedRef.current && attachmentTargetKeyRef.current === draftKey;
      if (!inserted && sameDraft) focusComposer();
    });
  };

  const onComposerCommandKeyStable = useStableCallback(
    (key: string, event: KeyboardEvent, isTaskItem?: boolean) =>
      composerCommandKeyHandler(commandKeyInput)(key, event, isTaskItem),
  );
  const isPathQueryActiveStable = useStableCallback(
    () => resolveActiveComposerTrigger().trigger?.kind === "path",
  );

  const {
    onComposerPaste: onComposerPasteStable,
    pasteTextAtEnd,
    removeKey,
    pastePlainKey,
    renameKey,
    replaceKey,
    secureKeysStable,
    savingKeys,
    addSecret,
  } = useComposerPaste({
    canOperateThread,
    insertText: insertComposerTextStable,
    canStorePastedSecrets,
    addingSecret,
    stageComposerAttachments,
    environmentId,
    routeThreadId: routeThreadRef.threadId,
    setPendingKeys,
    keys,
    duplicateNames,
    requiresSelections,
    composerDraftTargetKey,
    attachmentTargetKey,
    attachmentTargetKeyRef,
    composerMountedRef,
    draftId,
    importContextFragment,
    readLiveComposerSelection,
    applyPromptReplacement: applyPromptReplacementStable,
    freezesEditor: speechInput.freezesEditor,
    composerFormRef,
    composerEditorRef,
    promptRef,
    activeThreadId,
    setThreadError,
    addFolders: addComposerFoldersStable,
    addComposerAttachments,
    foldPastedText,
    canInsertComposerText,
    isLiteralPendingAnswer,
    insertTextAtEnd: insertComposerTextAtEndStable,
    focusComposer,
  });

  const insertContextReferencesAtCaret = (
    references: ReadonlyArray<ComposerContextReference>,
  ): boolean =>
    insertComposerText(`${references.map(formatInlineContextReference).join(" ")} `, "cursor", {
      ensureLeadingBoundary: true,
    });
  const insertContextReferencesAtCaretStable = useStableCallback(insertContextReferencesAtCaret);
  const setContextInsertionHandler = useComposerDraftStore(
    (store) => store.setContextInsertionHandler,
  );
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- registers this composer's context insertion handler in the draft store for the current target
  useEffect(() => {
    return setContextInsertionHandler(composerDraftTarget, insertContextReferencesAtCaretStable);
  }, [composerDraftTarget, insertContextReferencesAtCaretStable, setContextInsertionHandler]);

  const { composerMentionDragHandlers, onComposerMentionDragLeaveCapture } = useComposerMentionDrop(
    {
      composerDraftTarget,
      insertTextAtEnd: insertComposerTextAtEndStable,
      isDragOverComposer,
      setIsDragOverComposer,
    },
  );
  useComposerThreadDrop({
    freezesEditor: speechInput.freezesEditor,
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
    insertAnswerText: (text) => {
      if (!canOperateThread || activeAnswerBlocked || isChoiceOnlyPendingQuestion) return false;
      const snapshot = readComposerSnapshotStable();
      const cursor = snapshot.expandedCursor;
      return applyPromptReplacementStable(
        cursor,
        extendReplacementRangeForTrailingSpace(snapshot.value, cursor, text),
        `${leadingBoundary(snapshot.value, cursor)}${text}`,
      );
    },
    onAnswerInserted: isComposerCollapsedMobile ? expandMobileComposer : undefined,
  });

  const handleInterruptPrimaryAction = () => {
    void onInterrupt();
  };
  const handleInterruptPrimaryActionStable = useStableCallback(handleInterruptPrimaryAction);
  const openModelPicker = () => {
    if (composerControlsHidden) markComposerFocused();
    setIsComposerModelPickerOpen(true);
  };
  const openModelPickerStable = useStableCallback(openModelPicker);

  const composerBelongsToThread = (threadRef: ScopedThreadRef) =>
    threadRef.environmentId === environmentId && threadRef.threadId === activeThreadId;

  useImperativeHandle(
    composerRef,
    () => ({
      focusAtEnd: () => {
        composerEditorRef.current?.focusAtEnd();
      },
      addDroppedFiles: addComposerAttachmentsAndFocus,
      acceptsNewAttachments: !speechInput.freezesEditor,
      attachFilesToThread: (threadRef, files, options) => {
        if (!composerBelongsToThread(threadRef)) return null;
        const draftKey = attachmentTargetKeyRef.current;
        // A preview read already claimed this draft before dictation locked new edits.
        if (speechInput.freezesEditor && options?.reservedDraftKey !== draftKey) return null;
        return stageComposerAttachments(files, options).then(({ inserted, staged }) => {
          // Intake can finish after a switch to another chat; leave that chat's caret alone.
          const sameDraft =
            composerMountedRef.current && attachmentTargetKeyRef.current === draftKey;
          if (!inserted && sameDraft && options?.focus !== false) focusComposer();
          return staged > 0;
        });
      },
      getAttachmentTargetKey: () => attachmentTargetKeyRef.current,
      attachmentLimitFor: (threadRef, file) => {
        if (!composerBelongsToThread(threadRef)) return null;
        // Images are compressed during intake, so only the app ceiling applies before reading.
        if (classifyComposerAttachmentFile(file) !== "file") {
          return { maxBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES, indirectRoute: null };
        }
        return fileStagingLimit === null
          ? { error: gt`This server does not support file attachments.` }
          : { maxBytes: fileStagingLimit, indirectRoute: indirectUploadRoute };
      },
      attachLocalFilePathToThread: (threadRef, path) => {
        if (speechInput.freezesEditor || !composerBelongsToThread(threadRef)) return null;
        // The caller can upload instead, so the backend must be known to share this disk.
        if (resolveFolderTarget(false) === "remote") return Promise.resolve(false);
        const draftKey = attachmentTargetKeyRef.current;
        return pendingDraftWork.stageAttachment(draftKey, async () => {
          const result = await insertLocalFileFallbackPathsStable([{ path, fallbackError: "" }], {
            originTargetKey: draftKey,
          });
          return result.insertedCount > 0;
        });
      },
      addDroppedFolders: addComposerFoldersStable,
      hasPendingAttachments: () =>
        countPreparingComposerImages(attachmentTargetKey) > 0 ||
        pendingDraftWork.has(attachmentTargetKey),
      insertTextAtEnd: insertComposerTextAtEndStable,
      pasteTextAtEnd,
      citeAssistantText: (citation, sourceAnchor) =>
        insertComposerTextStable(
          formatAssistantCitationForComposer(citation, citation.comment),
          "cursor",
          {
            ensureLeadingBoundary: true,
            ...(sourceAnchor ? { citationCommentAnchor: sourceAnchor } : {}),
          },
        ),
      replyToResponse: (response) => {
        // An open question owns the composer, and its answer would not carry the reply.
        if (speechInput.freezesEditor || pendingUserInputs.length > 0 || projectSelectionRequired)
          return false;
        setComposerDraftReplyTo(composerDraftTarget, response);
        focusComposer();
        return true;
      },
      stepReasoningEffort: (direction) => {
        if (noProviderAvailable || pendingUserInputs.length > 0 || isEditingQueuedMessage) {
          return;
        }
        const change = getComposerReasoningStep({
          provider: selectedProvider,
          instanceId: selectedInstanceId,
          model: selectedModel,
          models: selectedProviderModels,
          modelOptions: composerModelOptions?.[selectedInstanceId],
          reportedModelSelection,
          prompt: promptRef.current,
          cursor: readComposerSnapshotStable().expandedCursor,
          direction,
        });
        if (!change) return;
        useComposerDraftStore
          .getState()
          .setProviderModelOptions(composerDraftTarget, selectedProvider, change.modelOptions, {
            instanceId: selectedInstanceId,
            model: selectedModel,
            persistSticky: true,
          });
        applyThreadModelPick(composerDraftTarget);
        if (change.prompt !== promptRef.current) {
          applyPromptReplacementStable(0, promptRef.current.length, change.prompt, {
            expandedCursorAfterReplace: change.cursor,
          });
        }
      },
      toggleModelPicker: () => {
        if (isComposerModelPickerOpen) {
          setIsComposerModelPickerOpen(false);
        } else {
          openModelPickerStable();
        }
      },
      openControl: (command) => {
        flushSync(markComposerFocused);
        const shell = composerFormRef.current?.closest('[data-slot="composer-shell"]');
        const trigger = Array.from(
          shell?.querySelectorAll<HTMLButtonElement>(
            `button[data-composer-shortcut~="${command}"]:not(:disabled)`,
          ) ?? [],
        ).find(
          (element) =>
            !element.closest("[inert]") && element.checkVisibility({ visibilityProperty: true }),
        );
        if (!trigger) return;
        if (trigger.getAttribute("aria-expanded") !== "true") closeOpenPopups();
        trigger.focus({ preventScroll: true });
        if (command === "composer.mode") markOpenToPermissions(trigger);
        if (command === "composer.effort") markOpenToEffort(trigger);
        trigger.click();
      },
      isModelPickerOpen: () => isComposerModelPickerOpen,
      isVoiceInputActive: () => voiceInputActive,
      requestStop: () => {
        const stop = (isComposerCollapsedMobile ? collapsedStopRef : footerStopRef).current;
        stop?.requestStop();
        return stop !== null;
      },
      isCaretAtStart: () => {
        const range = composerEditorRef.current?.readSelectionRange();
        return range !== undefined && range.start === 0 && range.end === 0;
      },
      resetCursorState: (options?: {
        cursor?: number;
        prompt?: string;
        detectTrigger?: boolean;
      }) => {
        const promptForState = options?.prompt ?? promptRef.current;
        const cursor = clampCollapsedComposerCursor(
          promptForState,
          options?.cursor ?? 0,
          isLiteralPendingAnswer,
        );
        setComposerHighlightedItemId(null);
        setComposerCursor(cursor);
        resetComposerTrigger(
          options?.detectTrigger && !isLiteralPendingAnswer
            ? detectComposerTrigger(
                promptForState,
                expandCollapsedComposerCursor(promptForState, cursor),
              )
            : null,
        );
      },
      addTerminalContext: (selection: TerminalContextSelection) => {
        if (speechInput.freezesEditor || !activeThread) return;
        // Only a pasted terminal chip can join an answer; a direct selection waits for the question.
        if (activePendingProgress) {
          toastManager.add({
            type: "info",
            title: m(msg("Terminal output can't be added to a question answer.")),
            description: m(msg("Answer or dismiss the question first, then add it to chat.")),
          });
          return;
        }
        const snapshot = readComposerSnapshotStable();
        const context = {
          id: randomUUID(),
          threadId: activeThread.id,
          createdAt: new Date().toISOString(),
          ...selection,
        };
        const insertion = insertInlineContextReference(
          snapshot.value,
          snapshot.expandedCursor,
          terminalContextReference(context),
        );
        const nextCollapsedCursor = collapseExpandedComposerCursor(
          insertion.prompt,
          insertion.cursor,
        );
        const inserted = insertComposerDraftTerminalContext(
          composerDraftTarget,
          insertion.prompt,
          context,
          composerTerminalContexts.length,
        );
        if (!inserted) return;
        promptRef.current = insertion.prompt;
        setComposerCursor(nextCollapsedCursor);
        setComposerTrigger(detectComposerTrigger(insertion.prompt, insertion.cursor));
        view.requestAnimationFrame(() => {
          composerEditorRef.current?.focusAt(nextCollapsedCursor);
        });
      },
      getSendContext: () => {
        const draft = readComposerDraft(composerDraftTarget);
        const attachments =
          questionAttachmentTarget === null ? draft : readComposerDraft(questionAttachmentTarget);
        return {
          answeringPendingUserInput: activePendingProgress !== null,
          shownPendingApprovalIds: pendingApprovals
            .map((approval) => approval.requestId)
            .filter((requestId) => !heldRequestIds.has(requestId)),
          prompt: promptRef.current,
          images: attachments.images,
          files: attachments.files,
          terminalContexts: draft.terminalContexts,
          previewAnnotations: draft.previewAnnotations,
          reviewComments: draft.reviewComments,
          threadContexts: attachments.threadContexts,
          environmentContexts: draft.environmentContexts,
          selectedPromptEffort,
          selectedModelSelection,
          multipleModelSelections:
            routeKind === "draft" && multipleModelSelections !== null
              ? multipleModelSelections.map((selection) =>
                  selection.instanceId === selectedModelSelection.instanceId &&
                  selection.model === selectedModelSelection.model
                    ? selectedModelSelection
                    : selection,
                )
              : null,
          providerAvailable:
            multipleModelSelections !== null ||
            (!noProviderAvailable && providerSendBlockReason === null),
          selectedProvider,
          selectedModel,
          selectedProviderModels,
        };
      },
      validateProviderInput: (providerInput: string) => {
        const validationMessage = getComposerSubmissionValidationMessage(
          {
            prompt: promptRef.current,
            providerInput,
            submissionTarget: "provider-turn",
          },
          m,
        );
        providerInputRejectedRef.current = validationMessage !== null;
        setProviderInputSubmissionError(
          validationMessage === null
            ? null
            : {
                message: validationMessage,
                inputs: [
                  composerPreviewAnnotations,
                  composerReviewComments,
                  composerTerminalContexts,
                  promptRef.current,
                  selectedModel,
                  selectedPromptEffort,
                  selectedProvider,
                ] as const,
              },
        );
        return validationMessage === null;
      },
    }),
    [
      activeThread,
      activeThreadId,
      addComposerAttachments,
      stageComposerAttachments,
      fileStagingLimit,
      indirectUploadRoute,
      gt,
      addComposerFoldersStable,
      pasteTextAtEnd,
      composerDraftTarget,
      composerModelOptions,
      isEditingQueuedMessage,
      composerCursor,
      activePendingProgress,
      pendingApprovals,
      heldRequestIds,
      composerTerminalContexts,
      insertComposerDraftTerminalContext,
      setComposerDraftReplyTo,
      insertComposerTextStable,
      insertComposerTextAtEndStable,
      promptRef,
      questionAttachmentTarget,
      composerPreviewAnnotations,
      composerReviewComments,
      focusComposer,
      environmentId,
      primaryEnvironmentId,
      isLiteralPendingAnswer,
      pendingUserInputs.length,
      projectSelectionRequired,
      speechInput.freezesEditor,
      voiceInputActive,
      applyPromptReplacementStable,
      isComposerModelPickerOpen,
      openModelPickerStable,
      readComposerSnapshotStable,
      resetComposerTrigger,
      setComposerTrigger,
      selectedModel,
      selectedInstanceId,
      reportedModelSelection,
      selectedModelSelection,
      multipleModelSelections,
      routeKind,
      noProviderAvailable,
      providerSendBlockReason,
      selectedPromptEffort,
      selectedProvider,
      selectedProviderModels,
      isComposerCollapsedMobile,
    ],
  );

  // Built outside the form's JSX so typing, which rebuilds that JSX, leaves them cached.
  const composerAttachmentMediaRow =
    !isComposerCollapsedMobile &&
    (uncommittedSnapShotIds.length > 0 ||
      composerVideos.length > 0 ||
      standaloneComposerImages.length > 0 ||
      preparingComposerImages.length > 0) ? (
      <ComposerAttachmentMediaRow
        images={composerImages}
        expandedImages={standaloneComposerImages}
        preparingImages={preparingComposerImages}
        videos={composerVideos}
        pendingSnapShotAnimations={pendingSnapShotAnimations}
        pendingSnapShotIds={pendingSnapShotIds}
        uncommittedSnapShotIds={uncommittedSnapShotIds}
        nonPersistedImageIds={nonPersistedComposerImageIds}
        snapShotAnimations={settings.snapShotAnimations}
        supportsAttachmentUploads={supportsAttachmentUploads}
        maxFileAttachmentBytes={maxFileAttachmentBytes}
        environmentId={environmentId}
        attachmentDraftTarget={attachmentDraftTarget}
        canOperateThread={canOperateThread}
        onCopySnapshot={copyComposerSnapshotStable}
        onSaveImageEdit={saveComposerImageEditStable}
        onExpandImage={onExpandImage}
        onFileOpen={onFileOpen}
        onRemoveImage={removeComposerImage}
        onRemoveFile={removeComposerFileFromDraft}
      />
    ) : null;
  const composerAttachmentFileList =
    !isComposerCollapsedMobile && composerOtherFiles.length > 0 ? (
      <ComposerAttachmentFileList
        files={composerOtherFiles}
        resolvedTheme={resolvedTheme}
        supportsAttachmentUploads={supportsAttachmentUploads}
        maxFileAttachmentBytes={maxFileAttachmentBytes}
        fileStagingLimit={fileStagingLimit}
        environmentId={environmentId}
        attachmentDraftTarget={attachmentDraftTarget}
        canOperateThread={canOperateThread}
        onPreviewFile={setPreviewFileId}
        onRemoveFile={removeComposerFileFromDraft}
      />
    ) : null;
  const composerAttachButton = showComposerAttachAction ? (
    <ComposerAttachButton
      onOpenPicker={() => composerAttachInputRef.current?.click()}
      onPickFolder={pickComposerFolder}
      onAddSecret={
        canStorePastedSecrets && !requiresSelections
          ? () => startAddingSecret(readLiveComposerSelection().start)
          : undefined
      }
    />
  ) : null;
  // Resolved outside the footer's JSX: inline, the prompt becomes a dependency of the whole footer and every typed character rebuilds it.
  const alternateSendShortcutLabel = shortcutLabelForCommand(
    keybindings,
    "composer.sendAlternate",
    {
      context: {
        composerFocus: true,
        draftThreadRoute: routeKind === "draft",
        turnRunning: true,
        composerRequiresModifier: composerRequiresModifier(settings.sendShortcut, prompt),
      },
    },
  );
  const stopShortcutLabel = backgroundThread
    ? null
    : shortcutLabelForCommand(keybindings, "thread.stop", {
        context: { composerEmpty: true, turnRunning: true },
      });
  const composerForm = (
    <form
      ref={composerFormRef}
      onSubmit={submitComposer}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          composerSendHeld &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault();
          cancelHeldSend();
        }
      }}
      onFocusCapture={(event) => {
        const activeElement = event.target;
        if (
          activeElement instanceof Element &&
          activeElement.closest('[data-testid="composer-editor"]')
        ) {
          onTypingGuardFocus();
        }
        if (composerControlsCollapsed && isInsideRestingComposerControlScope(activeElement)) {
          return;
        }
        if (isInsideCollapsedComposerControls(activeElement)) {
          return;
        }
        markComposerFocused();
      }}
      onBlurCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('[data-testid="composer-editor"]')
        ) {
          pendingPromptHistoryRef.current = null;
          onTypingGuardBlur();
        }
        scheduleComposerCollapseCheck();
      }}
      onDragEnterCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        composerMentionDragHandlers.onDragEnter(event);
      }}
      onDragOverCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        composerMentionDragHandlers.onDragOver(event);
      }}
      onDragLeaveCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        onComposerMentionDragLeaveCapture(event);
      }}
      onDropCapture={(event) => {
        if (isInsideRestingComposerControlScope(event.target)) return;
        composerMentionDragHandlers.onDrop(event);
      }}
      className="mx-auto w-full min-w-0 max-w-(--chat-content-max-width)"
      data-chat-composer-form="true"
      {...threadContextDropTargetProps()}
    >
      {floatingLevel}
      <ComposerBanner.Dock>
        <ComposerBanner.Column>
          <ComposerBannerStack items={shelfItems} />
          {player && <player.ReadAloudBar />}
          {activePendingUserInput !== null ? (
            <ComposerBanner.Attachment>
              <ComposerBanner.Root data-chat-composer-top-drawer="true" variant="info">
                <ComposerPendingUserInputPanel
                  key={questions.activeKey}
                  prompt={activePendingUserInput}
                  cwd={gitCwd ?? undefined}
                  threadRef={routeThreadRef}
                  disabled={!canOperateThread}
                  isResponding={questions.isResponding}
                  answers={activePendingDraftAnswers}
                  questionIndex={activePendingQuestionIndex}
                  onToggleOption={onSelectActivePendingUserInputOption}
                  onAdvance={questions.onAdvance}
                  onDismiss={questions.onDismiss}
                />
              </ComposerBanner.Root>
            </ComposerBanner.Attachment>
          ) : null}
        </ComposerBanner.Column>
        <ComposerStashBadge
          count={stashQueue.length}
          menuOpen={isStashMenuOpen}
          pulseKey={stashPulseKey}
          onToggleMenu={toggleStashMenuStable}
        />
      </ComposerBanner.Dock>
      {showComposerAttachAction && !speechInput.freezesEditor ? (
        <ComposerAttachInput
          ref={composerAttachInputRef}
          onPickFiles={addComposerAttachmentsAndFocus}
        />
      ) : null}
      <div className="relative">
        <div
          data-chat-composer-main-surface="true"
          className={composerMainSurfaceClassName(composerProviderState.composerFrameClassName)}
          ref={composerMainSurfaceRef}
          data-inline-resting-controls="true"
        >
          <div
            ref={composerSurfaceRef}
            data-chat-composer-surface="true"
            data-chat-composer-mobile-collapsed={isComposerCollapsedMobile ? "true" : "false"}
            className={cn(
              "rounded-2xl transition-[background-color] duration-200",
              "in-data-[thread-context-over]:bg-accent/45 in-data-[thread-context-over]:ring-1 in-data-[thread-context-over]:ring-inset in-data-[thread-context-over]:ring-primary/70",
              isDragOverComposer ? "bg-accent/45 ring-1 ring-inset ring-primary/70" : null,
              projectSelectionRequired ? "opacity-75" : null,
              composerProviderState.composerSurfaceClassName,
            )}
          >
            {showCollapsedMobilePromptRow ? (
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <button
                  type="button"
                  data-chat-composer-transition-prompt="true"
                  className={cn(
                    "min-w-0 flex-1 truncate bg-transparent p-0 text-left text-sm focus:outline-none",
                    prompt.trim() ? "text-foreground" : "text-placeholder",
                  )}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={expandMobileComposer}
                  aria-label={gt`Expand composer`}
                >
                  {prompt.trim() ? (
                    <CollapsedComposerPromptPreview
                      prompt={prompt}
                      skills={selectedProviderSkills}
                      contextRecords={composerContextRecords}
                      theme={resolvedTheme}
                    />
                  ) : showProviderUnavailable ? (
                    gt`Enable a provider in Settings`
                  ) : prompt.length === 0 && offeredPromptSuggestion !== null ? (
                    <span dir="auto" className="block truncate text-start">
                      {offeredPromptSuggestion}
                    </span>
                  ) : (
                    gt`Ask anything...`
                  )}
                </button>
                {collapsedComposerImagePreviews}
                <CollapsedComposerStopAction
                  key={`${environmentId}:${activeThreadId ?? "new"}`}
                  canOperateThread={canOperateThread}
                  canInterrupt={canInterrupt}
                  stopShortcutLabel={stopShortcutLabel}
                  runId={activeThread?.activeRunId ?? null}
                  hasSendableContent={hasMessageToSend}
                  isEditingQueuedMessage={isEditingQueuedMessage}
                  onInterrupt={handleInterruptPrimaryActionStable}
                  stopRef={collapsedStopRef}
                >
                  <button
                    type="button"
                    data-chat-composer-transition-actions="true"
                    className="flex size-8 shrink-0 items-center justify-center rounded-full bg-message-action text-message-action-foreground hover:bg-message-action-hover disabled:opacity-64"
                    disabled={collapsedComposerPrimaryActionDisabled}
                    aria-label={collapsedComposerPrimaryActionLabel}
                    aria-busy={composerSendHeld || isSendBusy || undefined}
                    onPointerDown={(event) => event.preventDefault()}
                    onClick={(event) => {
                      event.stopPropagation();
                      if (showResumeAction) onResume();
                      else if (props.resumeCompactionTokens !== null && !props.keepFullHistory)
                        expandMobileComposer();
                      else submitComposer();
                    }}
                  >
                    {composerSendHeld || isSendBusy ? (
                      <Spinner size="sm" aria-hidden="true" />
                    ) : showResumeAction ? (
                      <PlayIcon className="size-4 fill-current" aria-hidden="true" />
                    ) : (
                      <svg
                        width="16"
                        height="16"
                        viewBox="0 0 16 16"
                        fill="none"
                        aria-hidden="true"
                      >
                        <path
                          d="M8 3L8 13M8 3L4 7M8 3L12 7"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </button>
                </CollapsedComposerStopAction>
              </div>
            ) : null}

            <div
              ref={(node) => {
                setComposerMenuAnchor(node);
                const stopObserving = observeWrappedPrompt(node);
                return () => {
                  setComposerMenuAnchor(null);
                  stopObserving?.();
                };
              }}
              data-chat-composer-body="true"
              className={cn(
                "relative px-4 pb-2",
                "pt-3.5 sm:pt-4",
                isComposerCollapsedMobile && "hidden",
              )}
            >
              {isStashMenuOpen && !composerMenuOpen && (
                <ComposerCommandMenuLayer anchor={composerMenuAnchor} canOverflowTop>
                  <ComposerStashMenu
                    environmentId={environmentId}
                    composerFormRef={composerFormRef}
                    entries={stashQueue}
                    stashShortcutLabel={shortcutLabelForCommand(keybindings, "composer.stash", {
                      context: {
                        terminalFocus: false,
                        terminalOpen,
                        modelPickerOpen: false,
                      },
                    })}
                    onRestore={restoreStashEntryStable}
                    onDelete={deleteStashEntryStable}
                    onClose={closeStashMenu}
                  />
                </ComposerCommandMenuLayer>
              )}

              <div role="status" aria-atomic="true" className="sr-only">
                {composerSuggestionsVisible && composerMenuItems.length === 0
                  ? isComposerMenuLoading
                    ? composerTriggerKind === "pull-request"
                      ? gt`Finding pull request...`
                      : composerTriggerKind === "skill" || composerTriggerKind === "slash-command"
                        ? gt`Searching workspace skills...`
                        : gt`Searching workspace files...`
                    : composerMenuEmptyState
                  : ""}
              </div>
              <DeferredComposerCommandMenuLayer
                open={composerSuggestionsVisible}
                anchor={composerMenuAnchor}
              >
                {floatingLevel}
                <ComposerCommandMenu
                  listId={composerSuggestionListId}
                  composerFormRef={composerFormRef}
                  items={composerMenuItems}
                  resolvedTheme={resolvedTheme}
                  isLoading={isComposerMenuLoading}
                  triggerKind={composerTriggerKind}
                  emptyStateText={composerMenuEmptyState}
                  activeItemId={activeComposerMenuItem?.id ?? null}
                  onHighlightedItemChange={onComposerMenuItemHighlightedStable}
                  onSelect={onSelectComposerItemStable}
                  onDismiss={onDismissComposerMenuStable}
                />
              </DeferredComposerCommandMenuLayer>

              {!isComposerCollapsedMobile &&
                activeQueuedEdit &&
                queuedTiles &&
                queuedTiles.length > 0 && (
                  <ComposerQueuedAttachmentRow
                    attachments={queuedTiles}
                    environmentId={environmentId}
                    onOpen={onFileOpen}
                    onRemove={activeQueuedEdit.removeAttachment}
                  />
                )}
              {composerAttachmentMediaRow}
              {composerAttachmentFileList}

              <div
                className={cn(
                  "relative transition-opacity duration-150",
                  composerSendHeld && "opacity-65",
                )}
              >
                {previewFile && !speechInput.freezesEditor ? (
                  <ComposerFilePreviewDialog
                    file={previewFile}
                    onRemove={removeComposerFileFromDraft}
                    onPreviewFileIdChange={setPreviewFileId}
                  />
                ) : null}
                {inlineLevel}
                {/* The draft keeps its place and height under the level row; only its text hides.
                    Opacity, not visibility: a hidden editor hands a thread switch's focus to Attach. */}
                <div className={cn(inlineLevel !== null && "opacity-0")}>
                  <ComposerContextActionsContext value={composerContextActions}>
                    <ComposerPromptEditor
                      draftKey={composerDraftTargetKey}
                      answeringQuestion={activePendingProgress !== null}
                      // Switching threads lands focus here, so the label names the thread.
                      ariaLabel={
                        activeThread
                          ? gt`Message ${{ title: activeThread.title }}`
                          : gt({ context: "noun, label of the message input" })`Message`
                      }
                      suggestionListId={composerSuggestionListId}
                      activeSuggestionId={
                        composerSuggestionListVisible && activeComposerMenuItem
                          ? composerSuggestionOptionId(
                              composerSuggestionListId,
                              activeComposerMenuItem.id,
                            )
                          : undefined
                      }
                      editorRef={composerEditorRef}
                      richTextEnabled={settings.composerRichTextEnabled}
                      literalText={isLiteralPendingAnswer}
                      isPathQueryActive={isPathQueryActiveStable}
                      value={activePendingProgress ? activePendingProgress.customAnswer : prompt}
                      cursor={composerCursor}
                      contextRecords={composerContextRecords}
                      buildContextClipboardFragment={buildContextClipboardFragmentStable}
                      importContextFragment={importContextFragmentStable}
                      skills={selectedProviderSkills}
                      className={cn(showMobilePendingAnswerActions && "max-sm:pb-12")}
                      onChange={onPromptChangeStable}
                      onCommandKeyDown={onComposerCommandKeyStable}
                      {...pageScroll}
                      onCitationSubmitAndSend={submitCitationAndSendStable}
                      onCitationDraftSave={saveCitationDraftToPromptStable}
                      citationVoiceDraft={citationVoiceDraft}
                      onPaste={onComposerPasteStable}
                      placeholder={
                        isComposerApprovalState
                          ? activePendingApproval?.supportsFeedback
                            ? gt`Send feedback to decline this request`
                            : gt`Send a message to decline and redirect the agent`
                          : activePendingProgress
                            ? isChoiceOnlyPendingQuestion
                              ? gt`Choose an option above`
                              : activePendingProgress.activeQuestion?.options.length === 0
                                ? gt`Type your answer`
                                : gt`Type your own answer, or leave this blank to use the selected option`
                            : projectSelectionRequired
                              ? gt`Choose a project above to start a thread`
                              : showProviderUnavailable
                                ? gt`Enable a provider in Settings to send a message`
                                : (offeredPromptSuggestion ?? m(DEFAULT_COMPOSER_PLACEHOLDER))
                      }
                      placeholderSuffix={
                        offeredPromptSuggestion !== null ? (
                          // The placeholder ignores pointer events so clicks reach the editor; only this hint opts back in.
                          <button
                            type="button"
                            tabIndex={-1}
                            aria-label={gt`Use suggested prompt`}
                            className="pointer-events-auto relative ms-2 inline-flex cursor-pointer rounded align-[1px] pointer-coarse:after:absolute pointer-coarse:after:left-1/2 pointer-coarse:after:top-1/2 pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 pointer-coarse:after:-translate-x-1/2 pointer-coarse:after:-translate-y-1/2 [&:hover_kbd]:text-foreground"
                            onPointerDown={(event) => event.preventDefault()}
                            onClick={() => {
                              const accepted = promptSuggestionToAccept(
                                offeredPromptSuggestion,
                                promptRef.current,
                              );
                              if (accepted !== null) applyPromptReplacementStable(0, 0, accepted);
                            }}
                          >
                            <span className="pointer-coarse:hidden">
                              <Kbd dir="ltr" variant="outline">
                                ⇥ Tab
                              </Kbd>
                            </span>
                            <span
                              aria-hidden="true"
                              className="hidden h-5 items-center justify-center rounded-full border border-foreground/15 px-1.5 text-muted-foreground pointer-coarse:inline-flex"
                            >
                              <ArrowRightIcon className="size-3.5" />
                            </span>
                          </button>
                        ) : undefined
                      }
                      disabled={
                        projectSelectionRequired ||
                        isChoiceOnlyPendingQuestion ||
                        activeAnswerBlocked ||
                        speechInput.freezesEditor
                      }
                      workspaceUnavailable={isChoiceOnlyPendingQuestion}
                    />
                  </ComposerContextActionsContext>
                </div>
                {showMobilePendingAnswerActions ? (
                  <div
                    data-chat-composer-mobile-pending-actions="true"
                    className="absolute bottom-0 right-0 flex items-center justify-end gap-1"
                  >
                    <ComposerPrimaryActions
                      compact
                      canOperateThread={canOperateThread}
                      pendingAction={pendingPrimaryAction}
                      isRunning={false}
                      canInterrupt={false}
                      isSendBusy={isSendBusy}
                      sendDisabledReason={primaryActionSendDisabledReason}
                      isEnvironmentUnavailable={primaryActionEnvironmentUnavailable}
                      isPreparingWorktree={false}
                      hasSendableContent={false}
                      preserveComposerFocusOnPointerDown
                      onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                      onInterrupt={handleInterruptPrimaryActionStable}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>

          {keys.length > 0 ? (
            <div className="px-3 pb-2">
              <PastedSecretChips
                items={keys}
                savedNames={savedNames}
                busy={savingKeys}
                onRemove={removeKey}
                onPlain={pastePlainKey}
                onRename={renameKey}
                onReplace={replaceKey}
              />
            </div>
          ) : null}
          <ComposerPromptLengthValidation
            message={providerInputSubmissionError?.message ?? composerSubmissionError}
          />

          {isComposerCollapsedMobile &&
          speechInput.state.phase === "idle" &&
          // A model download reports in this footer, and its failure opens the setup dialog from it.
          speechInput.download == null &&
          !speechInput.setup.open ? null : (
            <div
              data-chat-composer-footer="true"
              className={cn(
                "flex min-w-0 flex-nowrap items-center overflow-visible px-2 pb-2",
                pendingUserInputs.length > 0 && "pt-2",
                showMobilePendingAnswerActions &&
                  keys.length === 0 &&
                  speechInput.state.phase === "idle" &&
                  "hidden sm:flex",
              )}
            >
              {composerAttachButton ? <div className="me-2">{composerAttachButton}</div> : null}
              {keys.length > 0 ? (
                <Button
                  type="button"
                  size="xs"
                  disabled={duplicateNames || !canStorePastedSecrets || savingKeys}
                  onClick={secureKeysStable}
                >
                  {keys.length === 1 ? gt`Secure key` : gt`Secure all (${{ count: keys.length }})`}
                </Button>
              ) : null}
              <div
                data-chat-composer-actions="right"
                data-chat-composer-transition-actions="true"
                data-chat-composer-primary-actions-compact={
                  isComposerPrimaryActionsCompact ? "true" : "false"
                }
                className="relative flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-2"
              >
                <div
                  ref={attachExpandedComposerControls}
                  data-chat-composer-controls="footer"
                  data-chat-composer-footer-controls="true"
                  className={cn("relative flex min-w-0 flex-1 items-center justify-end gap-0.5")}
                >
                  {composerControls}
                </div>
                <ComposerFooterPrimaryActions
                  // Stop state belongs to one thread; the composer stays mounted across threads.
                  key={`${environmentId}:${activeThreadId ?? "new"}`}
                  compact={isComposerPrimaryActionsCompact}
                  canOperateThread={canOperateThread}
                  pendingAction={pendingPrimaryAction}
                  isRunning={(phase === "running" || phase === "connecting") && !draftRunsLocally}
                  canInterrupt={canInterrupt}
                  runId={activeThread?.activeRunId ?? null}
                  followUpBehavior={followUpBehavior}
                  canSteer={canSteer}
                  alternateShortcutLabel={alternateSendShortcutLabel}
                  stopShortcutLabel={stopShortcutLabel}
                  voiceInputActive={voiceInputActive}
                  isSendBusy={isSendBusy}
                  isSendHeld={composerSendHeld}
                  sendDisabledReason={primaryActionSendDisabledReason}
                  isEnvironmentUnavailable={primaryActionEnvironmentUnavailable}
                  isPreparingWorktree={isPreparingWorktree}
                  hasSendableContent={hasMessageToSend || voiceInputActive}
                  canResume={showResumeAction}
                  preserveComposerFocusOnPointerDown={isMobileViewport}
                  isEditingQueuedMessage={isEditingQueuedMessage}
                  onSubmitMessage={handleSubmitMessageStable}
                  onResume={onResume}
                  onPreviousPendingQuestion={onPreviousActivePendingUserInputQuestion}
                  onInterrupt={handleInterruptPrimaryActionStable}
                  stopRef={footerStopRef}
                  compactBeforeSendTokens={props.resumeCompactionTokens}
                  hideCompactToggle={false}
                  keepFullHistory={props.keepFullHistory}
                  onToggleKeepFullHistory={props.onToggleKeepFullHistory}
                >
                  <ComposerDictationControls
                    speechInput={speechInput}
                    disabled={dictationDisabled}
                    shortcutLabel={dictationShortcutLabel}
                  />
                </ComposerFooterPrimaryActions>
              </div>
            </div>
          )}
          {showInlineRestingControls ? (
            <div className="h-8">
              <div
                ref={setInlineRestingControlsHost}
                className="absolute bottom-2 inset-x-4 min-w-0"
              >
                <div
                  ref={attachRestingComposerControls}
                  data-chat-composer-resting-controls="true"
                  aria-hidden={restingControlsVisible ? undefined : true}
                  inert={restingControlsVisible ? undefined : true}
                  className={cn(
                    "relative flex w-max min-w-0 max-w-full items-center gap-1 text-muted-foreground/70 [&_button]:text-xs!",
                    !restingControlsVisible && "invisible",
                  )}
                >
                  {composerControls}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </form>
  );
  return (
    <>
      {composerForm}
      {addingSecret ? (
        <AddSecretDialog
          environmentId={environmentId}
          takenNames={addingSecret.takenNames}
          onAdd={addSecret}
          close={() => setAddingSecret(null)}
        />
      ) : null}
      {addProviderRequest ? (
        <Suspense fallback={null}>
          <LazyComposerAddProviderDialog
            environmentId={addProviderRequest.environmentId}
            onClose={() =>
              setAddProviderRequest((current) => (current === addProviderRequest ? null : current))
            }
          />
        </Suspense>
      ) : null}
    </>
  );
});

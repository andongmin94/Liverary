import { readWorktreeBaseBranch } from "../../worktreeRepositoryChoiceStore";
import type { PersistThreadSettingsForNextTurn } from "./useTurnSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { thrownErrorMessage } from "@liverary/client-runtime/errors";
import { m } from "~/i18n/messages";
import { disarmFreshSession } from "./freshSessionArms";
import {
  collectUserMessageBlobPreviewUrls,
  resolveBackgroundDraftWorkspaceOptions,
  messageContextForSend,
  optimisticMessageAttachments,
  deriveComposerSendTitle,
  withMessageContext,
  cloneComposerImageForRetry,
} from "../ChatView.logic";
import { isSkillReloadCommand } from "@liverary/client-runtime/providerSkills";
import { DEFAULT_MODEL, type ModelSelection, type ScopedThreadRef } from "@liverary/contracts";
import { wasBootstrapThreadDeleted, wasLaunchThreadIdTaken } from "@liverary/client-runtime/errors";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@liverary/client-runtime/environment";
import { createModelSelection } from "@liverary/shared/model";
import type { OptimisticMessageAction } from "./optimisticUserMessages";
import { useNavigate } from "@tanstack/react-router";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@liverary/client-runtime/state/runtime";
import { type ChatMessage, DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { showFailedMessage } from "./composerSendFailure";
import { newMessageId, newThreadId } from "~/lib/utils";
import { planAdvanceToNextThread } from "../../advanceToNextThread";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  beginBackgroundDraftSubmissionByRef,
  clearBackgroundDraftSubmissionByRef,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  checkoutPullRequestUrlToLink,
  composerDraftHasUserContent,
  type DraftThreadEnvMode,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { threadEnvironment } from "../../state/threads";
import { releaseSubmittedDraftAttachments } from "../../lib/attachmentUploadQueue";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  type ComposerSendTarget,
  type PreparedTurn,
  restoreSubmittedDraft,
  warnExpiredContexts,
  liveAttachmentCapabilities,
  type prepareTurnAttachments,
} from "./chatViewSend";
import type { EnvironmentProject } from "@liverary/client-runtime/state/shell";
import type { SessionPhase } from "../../types";
import type { DraftSessionState } from "../../composerDraftStore";
import type { useTimelineFollow } from "./useTimelineFollow";
import type { useUsageLimitsPanel } from "./useUsageLimitsPanel";

type UsageLimitsPanel = ReturnType<typeof useUsageLimitsPanel>;
type TimelineFollow = ReturnType<typeof useTimelineFollow>;

export interface SingleModelSendInput extends ComposerSendTarget {
  readonly draftThread: DraftSessionState | null;
  readonly activeThreadBranch: string | null;
  readonly activeProjectDefaultModelSelection: ModelSelection | null;
  readonly isServerThread: boolean;
  readonly isLocalDraftThread: boolean;
  readonly phase: SessionPhase;
  readonly sendEnvMode: DraftThreadEnvMode;
  readonly clearUsageLimitsFor: UsageLimitsPanel["clearFor"];
  readonly updateOptimisticMessage: (action: OptimisticMessageAction) => void;
  readonly setKeepFullHistory: (threadKey: string, keep: boolean) => void;
  readonly anchorNewTurn: TimelineFollow["anchorNewTurn"];
  readonly acknowledgeActiveThreadWoke: () => void;
  readonly handleNewThreadInActiveProject: () => void;
  readonly persistThreadSettingsForNextTurn: PersistThreadSettingsForNextTurn;
  /** Links a checked-out pull request to its thread; best effort, failures only logged. */
  readonly linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void;
}

export function useSingleModelSend(input: SingleModelSendInput) {
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    draftThread,
    activeThreadBranch,
    activeProjectDefaultModelSelection,
    isServerThread,
    isLocalDraftThread,
    phase,
    runtimeMode,
    sendEnvMode,
    worktreeRepositories,
    startFromOrigin,
    composerDraftTarget,
    clearUsageLimitsFor,
    updateOptimisticMessage,
    setThreadError,
    setKeepFullHistory,
    anchorNewTurn,
    acknowledgeActiveThreadWoke,
    handleNewThreadInActiveProject,
    persistThreadSettingsForNextTurn,
    linkCheckoutPullRequest,
  } = input;
  const handleNewThread = useNewThreadHandler();
  const navigate = useNavigate();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const isCurrentRouteThread = () => currentRouteThreadKeyRef.current === routeThreadKey;
  const readDraft = () => useComposerDraftStore.getState().getComposerDraft(composerDraftTarget);

  const showSubmittedMessage = (turn: PreparedTurn, clearedDraft: boolean) => {
    const { thread, snapshot, dispatchMode, createdAt, plan } = turn;
    const messageId = newMessageId();
    const context = messageContextForSend(snapshot);
    const optimisticAttachments = optimisticMessageAttachments(
      // A retained draft still owns its previews; the sent row must release only its own copies.
      clearedDraft
        ? snapshot.attachments
        : snapshot.attachments.map((attachment) =>
            attachment.type === "image" ? cloneComposerImageForRetry(attachment) : attachment,
          ),
    );
    if (!plan.shouldQueueBehindActiveRun) {
      anchorNewTurn(scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), messageId);
    }
    const optimisticMessage: ChatMessage = {
      id: messageId,
      role: "user",
      text: turn.text,
      ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
      ...(context ? { context } : {}),
      runId: null,
      createdAt,
      updatedAt: createdAt,
      streaming: false,
      ...(plan.shouldQueueBehindActiveRun
        ? { inputIntent: "queued_turn" as const }
        : phase === "running" && dispatchMode === "steer"
          ? { inputIntent: "steer" as const }
          : {}),
    };
    if (isCurrentRouteThread()) {
      updateOptimisticMessage({ type: "add", message: optimisticMessage });
    } else {
      // Upload finished after navigation. No view will own these local previews.
      for (const url of collectUserMessageBlobPreviewUrls(optimisticMessage))
        URL.revokeObjectURL(url);
    }
    setThreadError(thread.id, null);
    warnExpiredContexts(turn.expiredTerminalContextCount, "omitted");
    return optimisticMessage;
  };

  const restoreFailedTurn = (
    turn: PreparedTurn,
    optimisticMessage: ChatMessage,
    failure: AsyncResult.Failure<unknown, unknown>,
    backgroundDraftOpened: boolean,
  ) => {
    const { thread, snapshot, submissionIntent } = turn;
    const source = scopeThreadRef(environmentId, thread.id);
    const error = squashAtomCommandFailure(failure);
    if (isLocalDraftThread && draftId && draftThread) {
      restoreFailedDraftThread(
        draftId,
        draftThread,
        wasBootstrapThreadDeleted(error) || wasLaunchThreadIdTaken(error)
          ? newThreadId()
          : thread.id,
      );
      clearBackgroundDraftSubmissionByRef(source);
    }
    updateOptimisticMessage({ type: "remove", messageId: optimisticMessage.id });
    const interrupted = isAtomCommandInterrupted(failure);
    if (composerDraftHasUserContent(readDraft())) {
      showFailedMessage(source, snapshot, optimisticMessage.context, interrupted);
    } else {
      restoreSubmittedDraft(input, snapshot);
    }
    if (interrupted) return;
    const description = thrownErrorMessage(error, m) ?? m(msg("Failed to send message."));
    setThreadError(thread.id, description);
    if (draftId && (backgroundDraftOpened || !isCurrentRouteThread())) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title:
            submissionIntent === "background"
              ? m(msg("Background task failed"))
              : m(msg("Could not start thread")),
          description,
          actionProps: {
            children: m(msg("Open draft")),
            onClick: () => {
              void navigate({ to: "/draft/$draftId", params: { draftId } });
            },
          },
        }),
      );
    }
  };

  const bootstrapForTurn = ({ thread, project, context, plan }: PreparedTurn, title: string) => {
    const { baseBranchForWorktree } = plan;
    if (!isLocalDraftThread && baseBranchForWorktree === null) return undefined;
    const group = isLocalDraftThread
      ? draftSendGroup(draftThread?.group, environmentId)
      : undefined;
    const target = isLocalDraftThread
      ? {
          createThread: {
            projectId: project.id,
            title,
            modelSelection: createModelSelection(
              context.selectedModelSelection.instanceId,
              context.selectedModel || activeProjectDefaultModelSelection?.model || DEFAULT_MODEL,
              context.selectedModelSelection.options,
            ),
            runtimeMode,
            interactionMode: DEFAULT_INTERACTION_MODE,
            branch: activeThreadBranch,
            worktreePath: thread.worktreePath,
            createdAt: thread.createdAt,
            ...(group ? { group } : {}),
          },
        }
      : { existingThread: { projectId: project.id, title: thread.title } };
    if (baseBranchForWorktree === null) return target;
    const plainProjectBaseBranch = readWorktreeBaseBranch(project);
    return {
      ...target,
      prepareWorktree: {
        projectCwd: project.workspaceRoot,
        ...(baseBranchForWorktree === undefined
          ? plainProjectBaseBranch && { plainProjectBaseBranch }
          : { baseBranch: baseBranchForWorktree }),
        ...(startFromOrigin ? { startFromOrigin: true } : {}),
        ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
      },
      runSetupScript: true,
    };
  };

  const openBackgroundDraft = async (project: EnvironmentProject, source: ScopedThreadRef) => {
    try {
      return Boolean(
        await handleNewThread(
          scopeProjectRef(project.environmentId, project.id),
          resolveBackgroundDraftWorkspaceOptions({
            envMode: sendEnvMode,
            branch: activeThreadBranch,
            startFromOrigin,
          }),
        ),
      );
    } catch (error) {
      clearBackgroundDraftSubmissionByRef(source);
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: m(msg("Could not open a fresh composer")),
          description: thrownErrorMessage(error, m) ?? undefined,
        }),
      );
      return false;
    }
  };

  const finishSingleTurn = (
    turn: PreparedTurn,
    source: ScopedThreadRef,
    backgroundDraftOpened: boolean,
    advanceToNextThread: (() => void) | null,
    checkoutPullRequestUrl: string | null,
  ) => {
    if (isSkillReloadCommand(turn.trimmedPrompt)) {
      void refreshProviders({
        environmentId,
        input: {
          instanceId: turn.context.selectedModelSelection.instanceId,
          cwd: turn.thread.worktreePath ?? turn.project.workspaceRoot,
          fresh: true,
        },
      });
    }
    if (checkoutPullRequestUrl) linkCheckoutPullRequest(source, checkoutPullRequestUrl);
    setKeepFullHistory(routeThreadKey, false);
    if (turn.freshArm !== undefined) disarmFreshSession(routeThreadKey, turn.freshArm);
    clearUsageLimitsFor(routeThreadKey);
    if (turn.usesAttachmentUploads) releaseSubmittedDraftAttachments(turn.snapshot.attachments);
    acknowledgeActiveThreadWoke();
    // A draft still on screen finalizes once its thread route takes over.
    if (isLocalDraftThread) {
      if (backgroundDraftOpened || !isCurrentRouteThread())
        finalizePromotedDraftThreadByRef(source);
      else clearBackgroundDraftSubmissionByRef(source);
    }
    if (turn.submissionIntent === "background" && isLocalDraftThread) {
      if (!backgroundDraftOpened) return;
      toastManager.add({
        type: "success",
        title: m(msg("Started in background")),
        timeout: 5_000,
        actionProps: {
          children: m(msg({ context: "verb, opens the background thread" })`Open`),
          onClick: () => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(source),
            });
          },
        },
      });
    } else if (isCurrentRouteThread()) {
      if (turn.submissionIntent === "background") handleNewThreadInActiveProject();
      else advanceToNextThread?.();
    }
  };

  return async (
    turn: PreparedTurn,
    attachmentsPromise: ReturnType<typeof prepareTurnAttachments>,
    clearSubmittedComposer: () => boolean,
    onSent: () => void,
  ) => {
    const { thread, project, context, snapshot, plan } = turn;
    const source = scopeThreadRef(environmentId, thread.id);
    // A draft can't be reused until this send succeeds or restores it.
    if (isLocalDraftThread) markPromotedDraftThreadByRef(source);
    const optimisticMessage = showSubmittedMessage(turn, clearSubmittedComposer());
    const fail = (failure: AsyncResult.Failure<unknown, unknown>, opened = false) => {
      restoreFailedTurn(turn, optimisticMessage, failure, opened);
      return false;
    };
    // Observe the upload before waiting on settings. Either may fail first.
    const [uploads, settingsResult] = await Promise.all([
      settlePromise(() => attachmentsPromise),
      isServerThread ? persistThreadSettingsForNextTurn(turn.createdAt) : null,
    ]);
    if (settingsResult?._tag === "Failure") return fail(settingsResult);
    if (uploads._tag === "Failure") return fail(uploads);
    const { fileBlockReason } = liveAttachmentCapabilities(environmentId, snapshot.files);
    if (fileBlockReason !== null)
      return fail(AsyncResult.failure(Cause.fail(new Error(fileBlockReason))));

    const target = {
      threadId: thread.id,
      modelSelection: context.selectedModelSelection,
      runtimeMode,
      interactionMode: DEFAULT_INTERACTION_MODE,
    };
    // Starting a turn can move the thread in the list.
    const advanceToNextThread =
      turn.submissionIntent === "next" && !isLocalDraftThread
        ? (planAdvanceToNextThread(source) ?? handleNewThreadInActiveProject)
        : null;
    if (plan.compactBeforeSend) {
      const result = await startThreadTurn({
        environmentId,
        input: {
          ...target,
          message: {
            messageId: newMessageId(),
            role: "user",
            text: "/compact",
            attachments: [],
            idleCompaction: "onReturn",
          },
        },
      });
      if (result._tag === "Failure") return fail(result);
    }

    const title = deriveComposerSendTitle(snapshot);
    const bootstrap = bootstrapForTurn(turn, title);
    const background = turn.submissionIntent === "background" && isLocalDraftThread;
    // Read the live session, not the render snapshot: the draft is finalized away once the
    // thread exists.
    const checkoutPullRequestUrl = isLocalDraftThread
      ? checkoutPullRequestUrlToLink(
          draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId),
        )
      : null;
    if (background) beginBackgroundDraftSubmissionByRef(source);
    const start = startThreadTurn({
      environmentId,
      input: {
        ...target,
        message: {
          messageId: optimisticMessage.id,
          role: "user",
          attachments: uploads.value,
          ...withMessageContext({
            text: turn.text,
            context: messageContextForSend(snapshot, uploads.value),
          }),
        },
        titleSeed: title,
        dispatchMode: plan.turnDispatchMode,
        ...(turn.freshArm === undefined ? {} : { freshContext: true }),
        ...(bootstrap ? { bootstrap } : {}),
        createdAt: turn.createdAt,
        waitForSession: true,
        onSent,
      },
    });
    const opened = background && (await openBackgroundDraft(project, source));
    const result = await start;
    if (result._tag === "Failure") return fail(result, opened);
    finishSingleTurn(turn, source, opened, advanceToNextThread, checkoutPullRequestUrl);
    return true;
  };
}

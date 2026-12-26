import { useMessages, msg, plural, part } from "gt-react";
import { thrownErrorMessage } from "@liverary/client-runtime/errors";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import { scopeThreadRef } from "@liverary/client-runtime/environment";
import { settlePromise, squashAtomCommandFailure } from "@liverary/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { newMessageId } from "~/lib/utils";
import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadEnvironment } from "../../state/threads";
import { draftSendGroup } from "../../lib/draftThreadGroup";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  deriveComposerSendTitle,
  withMessageContext,
  messageContextForSend,
} from "../ChatView.logic";
import {
  draftFanoutSelectionsAtom,
  draftSendState,
  type MultipleModelTarget,
  type prepareTurnAttachments,
  startFanoutThread,
  liveAttachmentCapabilities,
  restoreSubmittedDraft,
  type ComposerSendTarget,
  type PreparedTurn,
} from "./chatViewSend";
import type { useLocalDispatchState } from "./useLocalDispatchState";
import { releaseSubmittedDraftAttachments } from "../../lib/attachmentUploadQueue";

interface MultipleModelSendInput extends ComposerSendTarget {
  readonly resetLocalDispatch: ReturnType<typeof useLocalDispatchState>["resetLocalDispatch"];
}

/**
 * Starts one background thread per selected model, each in its own worktree. Failed models
 * stay selected and the prompt comes back, either straight into this composer or, when the
 * user has moved on, through a "Restore prompt" toast.
 */
export function useMultipleModelSend(input: MultipleModelSendInput) {
  const m = useMessages();
  const {
    environmentId,
    routeThreadKey,
    currentRouteThreadKeyRef,
    draftId,
    composerDraftTarget,
    composerRef,
    runtimeMode,
    startFromOrigin,
    worktreeRepositories,
    resetLocalDispatch,
    setThreadError,
  } = input;
  const navigate = useNavigate();
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const fanoutSelectionsAtom = draftFanoutSelectionsAtom(routeThreadKey);
  const { sendInFlight: sendInFlightRef, uncertainSubmissions: uncertainSubmissionsRef } =
    draftSendState(routeThreadKey);

  return async ({
    turn,
    branch,
    selections,
    targets,
    clearSubmittedComposer,
    attachmentsPromise,
    isCurrentSend,
    draftChangedDuringPreparation,
  }: {
    readonly turn: PreparedTurn;
    readonly branch: string;
    readonly selections: ReadonlyArray<ModelSelection>;
    readonly targets: ReadonlyArray<MultipleModelTarget>;
    readonly clearSubmittedComposer: () => boolean;
    readonly attachmentsPromise: ReturnType<typeof prepareTurnAttachments>;
    /** False once a newer send from this composer started. */
    readonly isCurrentSend: () => boolean;
    readonly draftChangedDuringPreparation: () => boolean;
  }) => {
    const {
      thread: { id: threadId },
      project,
      snapshot: sendSnapshot,
      createdAt,
      usesAttachmentUploads,
    } = turn;
    const { attachments: attachmentsSnapshot } = sendSnapshot;
    const failedSelections: ModelSelection[] = [];
    let submittedDraft = false;
    let releasedComposer = false;
    let canRestoreDraft = () => false;
    let startedCount = 0;
    // Anything thrown here (an attachment the server can no longer take)
    // fails every selection; the draft restore below still runs.
    const sendResult = await settlePromise(async () => {
      const attachments = await attachmentsPromise;
      if (draftChangedDuringPreparation())
        throw new Error(
          m(msg("Draft changed while preparing this message. Review it and send again.")),
        );
      const { fileBlockReason } = liveAttachmentCapabilities(environmentId, sendSnapshot.files);
      if (fileBlockReason !== null) throw new Error(fileBlockReason);
      const context = messageContextForSend(sendSnapshot, attachments);
      const title = deriveComposerSendTitle(sendSnapshot, m);
      const clearedDraft = clearSubmittedComposer();
      submittedDraft = true;
      const clearedDraftSnapshot = useComposerDraftStore
        .getState()
        .getComposerDraft(composerDraftTarget);
      const submittedSelections = appAtomRegistry.get(fanoutSelectionsAtom);
      canRestoreDraft = () =>
        clearedDraft &&
        currentRouteThreadKeyRef.current === routeThreadKey &&
        isCurrentSend() &&
        useComposerDraftStore.getState().getComposerDraft(composerDraftTarget) ===
          clearedDraftSnapshot &&
        appAtomRegistry.get(fanoutSelectionsAtom) === submittedSelections;
      setThreadError(threadId, null);
      // Every thread a group draft starts joins the draft's group.
      const group = draftSendGroup(
        draftId ? useComposerDraftStore.getState().getDraftSession(draftId)?.group : undefined,
        environmentId,
      );
      const starts = Promise.all(
        targets.map(async (target) => {
          const started = await startFanoutThread({
            retryKey: JSON.stringify([
              routeThreadKey,
              target.selection.instanceId,
              target.selection.model,
              sendSnapshot.messageText,
              // Context IDs survive draft restoration and attachment re-uploads.
              context?.records.map((record) => record.contextId) ?? [],
            ]),
            model: target.selection.model,
            uncertainSubmissions: uncertainSubmissionsRef.current,
            start: (targetThreadId) => {
              return startThreadTurn({
                environmentId,
                input: {
                  threadId: targetThreadId,
                  message: {
                    messageId: newMessageId(),
                    role: "user",
                    attachments,
                    ...withMessageContext({
                      text: target.text,
                      context,
                    }),
                  },
                  modelSelection: target.selection,
                  titleSeed: title,
                  runtimeMode,
                  interactionMode: DEFAULT_INTERACTION_MODE,
                  bootstrap: {
                    createThread: {
                      projectId: project.id,
                      title,
                      modelSelection: target.selection,
                      runtimeMode,
                      interactionMode: DEFAULT_INTERACTION_MODE,
                      branch,
                      worktreePath: null,
                      createdAt: createdAt,
                      ...(group ? { group } : {}),
                    },
                    prepareWorktree: {
                      projectCwd: project.workspaceRoot,
                      baseBranch: branch,
                      requireWorktree: true,
                      ...(startFromOrigin ? { startFromOrigin: true } : {}),
                      ...(worktreeRepositories ? { repositories: worktreeRepositories } : {}),
                    },
                    runSetupScript: true,
                  },
                  createdAt: createdAt,
                },
              });
            },
            openThread: (threadId) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
              }),
          });
          if (started) startedCount += 1;
          else failedSelections.push(target.selection);
        }),
      );
      sendInFlightRef.current = false;
      resetLocalDispatch();
      releasedComposer = true;
      await starts;
      if (startedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: m(
              msg`${plural(
                { count: startedCount },
                {
                  one: part`Started ${{ count: startedCount }} thread in background`,
                  other: part`Started ${{ count: startedCount }} threads in background`,
                },
              )}`,
            ),
          }),
        );
      }
      if (failedSelections.length === 0 && usesAttachmentUploads) {
        releaseSubmittedDraftAttachments(attachmentsSnapshot);
      }
    });
    if (sendResult._tag === "Failure") {
      const error = squashAtomCommandFailure(sendResult);
      failedSelections.push(...selections);
      setThreadError(threadId, thrownErrorMessage(error, m) ?? m(msg("Failed to send messages.")));
    }
    const restoreFailedDraft = () => {
      appAtomRegistry.set(fanoutSelectionsAtom, failedSelections);
      if (submittedDraft) restoreSubmittedDraft(input, sendSnapshot);
    };
    if (failedSelections.length > 0) {
      if (canRestoreDraft() && composerRef.current) {
        restoreFailedDraft();
      } else if (submittedDraft) {
        const recoveryToastId = toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(msg("A background prompt could not be sent")),
            description: m(
              msg(
                "Your newer draft is unchanged. Restore the failed prompt when this composer is empty.",
              ),
            ),
            timeout: 0,
            actionProps: {
              children: m(msg("Restore prompt")),
              onClick: () => {
                if (
                  !draftId ||
                  !useComposerDraftStore.getState().getDraftSession(draftId) ||
                  sendInFlightRef.current ||
                  composerDraftHasUserContent(
                    useComposerDraftStore.getState().getComposerDraft(composerDraftTarget),
                  )
                ) {
                  toastManager.update(recoveryToastId, {
                    description: m(
                      msg(
                        "Return to the original draft and send or clear its current prompt before restoring.",
                      ),
                    ),
                  });
                  return;
                }
                restoreFailedDraft();
                void navigate({ to: "/draft/$draftId", params: { draftId } });
                toastManager.close(recoveryToastId);
              },
            },
          }),
        );
      }
    }
    if (!releasedComposer) {
      sendInFlightRef.current = false;
      resetLocalDispatch();
    }
  };
}

import { useGT, useMessages, msg } from "gt-react";
import type { AssistantCitation } from "@liverary/contracts/assistantCitations";
import { orchestrationV2WorktreePending } from "@liverary/shared/orchestrationV2ThreadError";
import { formatAssistantCitationForComposer } from "../../composer-logic";
import { thrownErrorMessage } from "@liverary/client-runtime/errors";

import { CommandId, type ThreadId } from "@liverary/contracts/baseSchemas";
import type { ScopedThreadRef } from "@liverary/contracts/environment";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import type { RuntimeMode } from "@liverary/contracts/providerPolicy";
import { scopeThreadRef } from "@liverary/client-runtime/environment";
import type { StartThreadTurnInput } from "@liverary/client-runtime/operations";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
} from "@liverary/client-runtime/state/runtime";
import {
  FORGET_SIDE_CHAT_ATTEMPT,
  FORGET_SIDE_CHAT_WARNING,
  SIDE_CHAT_UNCONFIRMED,
  makeUnconfirmedSideChatForks,
  sideChatHasStarted,
  sideChatTurnKey,
} from "@liverary/client-runtime/unconfirmed-side-chat-fork";
import { useRef } from "react";

import { newMessageId, newThreadId, randomUUID } from "~/lib/utils";
import { requestConfirmDialog } from "../../confirmDialog";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { startPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { readThreadShell, waitForThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

const unconfirmedForks = makeUnconfirmedSideChatForks(() => window.sessionStorage);

export type SideChatMessage = Pick<
  StartThreadTurnInput["message"],
  "text" | "attachments" | "context"
> & {
  readonly titleSeed: string;
  readonly draftAttachments: ReadonlyArray<{ readonly id: string }>;
};

/** What a new side chat starts with: a message it sends, or a prompt left unsent in its composer. */
type SideChatStart = { readonly message?: SideChatMessage; readonly draft?: string };

/**
 * Starts a side chat from a supported main thread. `open` forks the thread,
 * `send` dispatches a message, and `openCitation` leaves the citation in its composer unsent.
 */
export function useSideChat(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly isServerThread: boolean;
  readonly isSubagentThread: boolean;
  readonly isSideChat: boolean;
  readonly inMainView: boolean;
  readonly poppedOut: boolean;
  readonly supported: boolean | null;
  readonly worktreePath: string | null;
  readonly runs: Parameters<typeof orchestrationV2WorktreePending>[1];
  readonly readSettings: () => {
    readonly runtimeMode: RuntimeMode;
    readonly modelSelection: ModelSelection | undefined;
  };
  readonly onError: (message: string) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const offered =
    input.inMainView &&
    !input.poppedOut &&
    !input.isSideChat &&
    !input.isSubagentThread &&
    input.supported === true;
  const threadRef = offered && input.isServerThread ? input.threadRef : null;
  // Main-thread surfaces show this reason; `/side` sent anyway gets it as a toast.
  const disabledReason = input.isSideChat
    ? gt`Side chats cannot start side chats.`
    : input.isSubagentThread
      ? gt`Subagent threads cannot start side chats.`
      : input.supported === null
        ? gt`Side chats are not ready yet. Try again in a moment.`
        : !input.supported
          ? gt`Update this environment's Liverary server to use side chats.`
          : input.poppedOut
            ? gt`Return to the main window to start a side chat.`
            : offered && !input.isServerThread
              ? gt`Side chats start after the first message.`
              : threadRef !== null && orchestrationV2WorktreePending(input.worktreePath, input.runs)
                ? gt`Available once the thread's worktree is set up.`
                : null;
  const pendingRef = useRef(false);
  const confirmSideChatTurn = useAtomCommand(threadEnvironment.confirmSideChatTurn, {
    reportFailure: false,
  });
  const forkSideChat = useAtomCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const reportFailure = (
    failure: Extract<AtomCommandResult<unknown, unknown>, { readonly _tag: "Failure" }>,
    fallback: string,
  ) => {
    if (isAtomCommandInterrupted(failure)) return;
    const error = squashAtomCommandFailure(failure);
    input.onError(thrownErrorMessage(error, m) ?? fallback);
  };
  const start = async (
    threadRef: ScopedThreadRef,
    content: SideChatStart,
    openPanel: ReturnType<typeof startPanelOpen>,
    reuseUnconfirmed = true,
  ): Promise<boolean> => {
    const { message, draft } = content;
    const { runtimeMode, modelSelection } = input.readSettings();
    const readShell = (targetThreadId: ThreadId) =>
      readThreadShell(scopeThreadRef(threadRef.environmentId, targetThreadId));
    const turnKey = message === undefined ? undefined : sideChatTurnKey(message);
    const reused = reuseUnconfirmed
      ? unconfirmedForks.readReusable(threadRef, readShell, turnKey)
      : null;
    const { targetThreadId, commandId } = reused ?? {
      targetThreadId: newThreadId(),
      commandId: CommandId.make(randomUUID()),
    };
    const targetRef = scopeThreadRef(threadRef.environmentId, targetThreadId);
    if (reused?.messageId !== undefined) {
      const confirmed = await confirmSideChatTurn({
        environmentId: targetRef.environmentId,
        input: { threadId: targetThreadId, messageId: reused.messageId },
      });
      if (isAtomCommandInterrupted(confirmed)) return false;
      if (confirmed._tag === "Failure" || !confirmed.value) {
        const warning = [
          m(SIDE_CHAT_UNCONFIRMED),
          m(FORGET_SIDE_CHAT_WARNING),
          confirmed._tag === "Failure"
            ? thrownErrorMessage(squashAtomCommandFailure(confirmed), m)
            : null,
        ]
          .filter(Boolean)
          .join("\n\n");
        const question = `${m(FORGET_SIDE_CHAT_ATTEMPT)}\n${warning}`;
        const confirmation = requestConfirmDialog(question, { variant: "destructive" });
        if (!confirmation) input.onError(warning);
        void confirmation?.then((forget) => {
          if (forget) unconfirmedForks.clear(threadRef, commandId, turnKey);
        });
        return false;
      }
      unconfirmedForks.clear(threadRef, commandId, turnKey);
      openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
      return true;
    }
    // Stored before sending so a reload while the fork is in flight still resends it.
    unconfirmedForks.write(threadRef, { targetThreadId, commandId });
    const fork = await forkSideChat({
      environmentId: threadRef.environmentId,
      input: {
        commandId,
        sourceThreadId: threadRef.threadId,
        targetThreadId,
        title: m(msg`Side chat`),
      },
    });
    if (fork._tag === "Failure") {
      if (!isAtomCommandOutcomeUnknown(fork)) unconfirmedForks.clear(threadRef, commandId);
      reportFailure(fork, m(msg("Could not start a side chat.")));
      return false;
    }
    if (!(await waitForThreadShell(targetRef))) {
      if (reused !== null) unconfirmedForks.clear(threadRef, commandId);
      input.onError(m(msg("The side chat was created, but it did not reach this client.")));
      return false;
    }
    unconfirmedForks.clear(threadRef, commandId);
    const sideChat = readShell(targetThreadId);
    if (sideChat === null || sideChat.archivedAt !== null) {
      input.onError(m(msg("The side chat is no longer available.")));
      return false;
    }
    // A reused fork-only side chat not yet loaded at the retry may turn out to have its own run.
    if (reused !== null && sideChatHasStarted(sideChat)) {
      return start(threadRef, content, openPanel, false);
    }
    // A recovered fork may belong to another client even if it still has no messages.
    const discard = () => {
      if (reused !== null || readShell(targetThreadId)?.archivedAt !== null) return;
      void deleteThread({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, onlyIfUnused: true },
      });
    };
    if (runtimeMode !== sideChat.runtimeMode) {
      const mode = await setThreadRuntimeMode({
        environmentId: threadRef.environmentId,
        input: { threadId: targetThreadId, runtimeMode, createdAt: new Date().toISOString() },
      });
      if (mode._tag === "Failure") {
        reportFailure(mode, m(msg("Could not set the side chat's permission mode.")));
        discard();
        return false;
      }
    }
    // Send before showing the tab: closing a tab whose side chat has no run deletes it.
    if (message) {
      const { titleSeed, draftAttachments: _draftAttachments, ...turnMessage } = message;
      const turnId = CommandId.make(randomUUID());
      const messageId = newMessageId();

      unconfirmedForks.write(threadRef, { targetThreadId, commandId: turnId, messageId }, turnKey);
      const turn = await startThreadTurn({
        environmentId: threadRef.environmentId,
        input: {
          commandId: turnId,
          threadId: targetThreadId,
          message: { messageId, role: "user", ...turnMessage },
          ...(modelSelection === undefined ? {} : { modelSelection }),
          titleSeed,
          runtimeMode,
          interactionMode: "default",
          createdAt: new Date().toISOString(),
          resendAfterSocketLoss: false,
        },
      });
      if (turn._tag === "Failure") {
        if (!isAtomCommandOutcomeUnknown(turn)) {
          unconfirmedForks.clear(threadRef, turnId, turnKey);
          discard();
        }
        reportFailure(turn, m(msg("Could not send the side chat message.")));
        return false;
      }
      unconfirmedForks.clear(threadRef, turnId, turnKey);
    } else {
      const drafts = useComposerDraftStore.getState();
      if (modelSelection !== undefined) drafts.setModelSelection(targetRef, modelSelection);
      if (draft !== undefined) drafts.setPrompt(targetRef, draft);
    }
    openPanel(() => useRightPanelStore.getState().openThread(threadRef, targetThreadId));
    return true;
  };
  const begin = async (content: SideChatStart) => {
    if (!threadRef || pendingRef.current) return false;
    pendingRef.current = true;
    return start(threadRef, content, startPanelOpen()).finally(() => {
      pendingRef.current = false;
    });
  };
  return {
    offered,
    disabledReason,
    available: threadRef !== null,
    open: useStableCallback(() => {
      void begin({});
    }),
    send: useStableCallback((message?: SideChatMessage) => begin(message ? { message } : {})),
    openCitation: useStableCallback((citation: AssistantCitation) => {
      if (!threadRef || pendingRef.current) return false;
      void begin({ draft: formatAssistantCitationForComposer(citation) });
      return true;
    }),
  };
}

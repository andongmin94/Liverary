import { AuthOrchestrationOperateScope } from "@liverary/contracts/auth";
import { DEFAULT_INTERACTION_MODE } from "../../types";
import {
  codexArtifactTemplatePromptToAppend,
  type CodexArtifactTemplate,
} from "@liverary/shared/codexArtifactTemplates";
import { deriveCanInterruptRunningThread } from "../../session-logic";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@liverary/client-runtime/state/runtime";
import { newMessageId } from "~/lib/utils";
import { readEnvironmentScope } from "../../state/session";
import { thrownErrorMessage } from "@liverary/client-runtime/errors";
import { toastManager } from "../ui/toast";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { RefObject } from "react";
import type { EnvironmentId, ThreadId } from "@liverary/contracts/baseSchemas";
import type { RuntimeMode } from "@liverary/contracts/providerPolicy";
import { useGT, useMessages } from "gt-react";
import type { ChatComposerHandle } from "../../composerHandleContext";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

export function useChatTurnActions({
  environmentId,
  canOperateThread,
  activeThread,
  activeRuntime,
  isServerThread,
  composerRef,
  runtimeMode,
  setThreadError,
  scheduleComposerFocusStable,
}: {
  environmentId: EnvironmentId;
  canOperateThread: boolean;
  activeThread: { readonly environmentId: EnvironmentId; readonly id: ThreadId } | undefined;
  activeRuntime: Parameters<typeof deriveCanInterruptRunningThread>[1];
  isServerThread: boolean;
  composerRef: RefObject<ChatComposerHandle | null>;
  runtimeMode: RuntimeMode;
  setThreadError: (id: ThreadId, message: string) => void;
  scheduleComposerFocusStable: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const activeThreadId = activeThread?.id ?? null;
  const startThreadTurn = useOrchestrationCommand(threadEnvironment.startTurn, {
    reportFailure: false,
  });
  const interruptThreadTurn = useOrchestrationCommand(threadEnvironment.interruptTurn, {
    reportFailure: false,
  });
  const canInterruptRunningThread =
    canOperateThread && deriveCanInterruptRunningThread(activeThread !== undefined, activeRuntime);
  const onInterrupt = async () => {
    if (
      !activeThread ||
      !readEnvironmentScope(activeThread.environmentId, AuthOrchestrationOperateScope)
    )
      return;
    const result = await interruptThreadTurn({
      environmentId,
      input: { threadId: activeThread.id },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      setThreadError(
        activeThread.id,
        thrownErrorMessage(error, messages) ?? gt`Failed to interrupt the current turn.`,
      );
    }
  };
  const onInterruptStable = useStableCallback(onInterrupt);
  const insertArtifactTemplate = (template: CodexArtifactTemplate) => {
    const composer = composerRef.current;
    if (!composer) return;

    const currentDraft = composer.getSendContext().prompt;
    const prompt = codexArtifactTemplatePromptToAppend(currentDraft, template);
    if (prompt !== null && !composer.insertTextAtEnd(prompt, { ensureLeadingBoundary: true })) {
      toastManager.add({
        type: "error",
        title: gt`Unable to add to chat`,
        description: gt`The composer is busy; try again once it is ready.`,
      });
      return;
    }
    scheduleComposerFocusStable();
  };
  const insertArtifactTemplateStable = useStableCallback(insertArtifactTemplate);
  const sendAppMessage = async (text: string) => {
    if (!isServerThread || activeThreadId === null) {
      throw new Error(gt`Messages from apps need a started thread.`);
    }
    const result = await startThreadTurn({
      environmentId,
      input: {
        threadId: activeThreadId,
        message: { messageId: newMessageId(), role: "user", text, attachments: [] },
        runtimeMode,
        interactionMode: DEFAULT_INTERACTION_MODE,
        dispatchMode: "queue",
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      throw error instanceof Error ? error : new Error(gt`Could not send the app's message.`);
    }
  };
  const sendAppMessageStable = useStableCallback(sendAppMessage);
  return {
    canInterruptRunningThread,
    onInterruptStable,
    insertArtifactTemplateStable,
    sendAppMessageStable,
  };
}

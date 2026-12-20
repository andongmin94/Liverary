import type { ProviderUploadFeedbackInput } from "@liverary/contracts";
import type { EnvironmentThreadShell } from "@liverary/client-runtime/state/shell";
import {
  codexFeedbackMessage,
  submitCodexFeedback,
  codexFeedbackNotice,
  type CodexFeedbackSubmission,
} from "@liverary/client-runtime/state/threads";
import { msg } from "gt-react";
import { m as koreanMessages } from "~/i18n/messages";
import { MessageSquareIcon } from "lucide-react";
import { useRef, useState } from "react";
import { newMessageId } from "~/lib/utils";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function feedbackBannerItem(
  submission: CodexFeedbackSubmission,
  onDismiss: () => void,
  resolve: MessageResolver = koreanMessages,
): ComposerBannerStackItem | null {
  const notice = codexFeedbackNotice(submission, resolve);
  if (!notice) return null;
  return {
    id: `feedback:${submission.id}`,
    variant:
      submission.status === "failed" ? "error" : submission.status === "sent" ? "success" : "info",
    icon: <MessageSquareIcon />,
    ...notice,
    actions:
      submission.status === "sent" ? (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => {
            void writeTextToClipboard(submission.feedbackId, {
              target: "Codex feedback thread ID",
              unavailableMessage: msg(
                "Clipboard API is unavailable while copying Codex feedback thread ID.",
              ),
              failureMessage: msg("Failed to copy Codex feedback thread ID to the clipboard."),
            }).catch((error: unknown) => {
              toastManager.add({
                type: "error",
                title: resolve(msg("Could not copy thread ID")),
                description:
                  error instanceof Error ? error.message : resolve(msg("An error occurred.")),
              });
            });
          }}
        >
          {resolve(msg("Copy ID"))}
        </Button>
      ) : undefined,
    ...(submission.status !== "uploading"
      ? { dismissLabel: resolve(msg("Dismiss feedback notice")), onDismiss }
      : {}),
  };
}

export function useComposerFeedback(
  threadKey: string,
  thread: EnvironmentThreadShell | null,
  resolve: MessageResolver,
) {
  const [byThread, setByThread] = useState<Record<string, ReadonlyArray<CodexFeedbackSubmission>>>(
    {},
  );
  const submissions = byThread[threadKey] ?? [];
  const inFlight = useRef(new Set<string>());
  const isFeedbackInFlight = () => inFlight.current.has(threadKey);
  const upload = useOrchestrationCommand(threadEnvironment.uploadFeedback, {
    reportFailure: false,
  });

  function updateSubmissions(
    change: (
      items: ReadonlyArray<CodexFeedbackSubmission>,
    ) => ReadonlyArray<CodexFeedbackSubmission>,
  ) {
    setByThread((current) => ({ ...current, [threadKey]: change(current[threadKey] ?? []) }));
  }

  async function submitFeedback(
    command: string,
    feedback: Pick<ProviderUploadFeedbackInput, "reason">,
    clearDraft: () => void,
  ) {
    if (thread?.activeProviderThreadId == null) {
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title: resolve(msg("Start a Codex thread first")),
          description: resolve(msg("Send a message before you submit feedback.")),
        }),
      );
      return;
    }
    // The RPC can finish after navigation. Its notice and busy state belong to the original thread.
    const submission = { id: newMessageId(), command, createdAt: new Date().toISOString() };
    inFlight.current.add(threadKey);
    await submitCodexFeedback(
      {
        submission,
        clearDraft,
        onUpdate: (submission) =>
          updateSubmissions((items) => {
            const index = items.findIndex((entry) => entry.id === submission.id);
            return index < 0 ? [...items, submission] : items.with(index, submission);
          }),
        upload: () =>
          upload({
            environmentId: thread.environmentId,
            input: { threadId: thread.id, ...feedback },
          }),
      },
      resolve,
    ).finally(() => inFlight.current.delete(threadKey));
  }

  const feedbackBannerItems = submissions.flatMap((submission) => {
    const item = feedbackBannerItem(
      submission,
      () => updateSubmissions((items) => items.filter((entry) => entry.id !== submission.id)),
      resolve,
    );
    return item ? [item] : [];
  });

  const anchoredTimelineMessages = submissions.flatMap((submission) =>
    submission.status === "interrupted"
      ? []
      : [
          { ...codexFeedbackMessage(submission, "user", resolve), runId: null },
          { ...codexFeedbackMessage(submission, "assistant", resolve), runId: null },
        ],
  );

  return {
    feedbackUploading: submissions.some((submission) => submission.status === "uploading"),
    anchoredTimelineMessages,
    feedbackBannerItems,
    isFeedbackInFlight,
    submitFeedback,
  };
}

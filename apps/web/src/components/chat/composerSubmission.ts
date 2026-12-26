import type { ComposerSubmissionIntent } from "../../composer-logic";
import type { ComposerDispatchMode } from "@liverary/client-runtime/state/composer-dispatch";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@liverary/contracts/chatAttachment";
import { expandAssistantCitationsForProvider } from "@liverary/shared/assistantCitations";
import { getLocale, msg, plural, part } from "gt-react";
import { m as koreanMessages } from "~/i18n/messages";

import type { MessageResolver } from "../../i18n/messages";

type ComposerSubmitEvent = { preventDefault: () => void };

type ComposerSubmissionInput = {
  prompt: string;
  providerInput?: string;
  submissionTarget: "provider-turn" | "pending-user-input";
};

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = koreanMessages,
  locale: string = getLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

export function getComposerSubmissionValidationMessage(
  options: ComposerSubmissionInput,
  resolve: MessageResolver = koreanMessages,
): string | null {
  return options.submissionTarget === "provider-turn"
    ? getComposerPromptLengthValidationMessage(options.providerInput ?? options.prompt, resolve)
    : null;
}

export interface QueuedEditSubmission {
  readonly dispatchMode: ComposerDispatchMode;
  readonly submissionIntent: ComposerSubmissionIntent;
}

// Enter saves in place even when new follow-ups steer by default.
export function shouldSteerQueuedEdit(submission: QueuedEditSubmission | undefined): boolean {
  return submission?.submissionIntent === "alternate" && submission.dispatchMode === "steer";
}

// Answering a question responds to the open request instead of starting a provider turn, so
// provider and turn-send state must not block it. Its own attachments and connection still do.
export function resolveComposerSubmissionState(input: {
  submissionTarget: ComposerSubmissionInput["submissionTarget"];
  noProviderAvailable: boolean;
  sendDisabledReason: string | null;
  attachmentBlockReason: string | null;
  environmentUnavailable: boolean;
  projectSelectionRequired: boolean;
}) {
  const answering = input.submissionTarget === "pending-user-input";
  const reason = answering ? input.attachmentBlockReason : input.sendDisabledReason;
  return {
    blocked:
      reason !== null || (answering ? input.environmentUnavailable : input.noProviderAvailable),
    primaryActionReason: reason,
    primaryActionUnavailable:
      input.environmentUnavailable ||
      (!answering && (input.noProviderAvailable || input.projectSelectionRequired)),
  };
}

// With a modifier-based send binding, send-and-next can share the queue shortcut.
// Older non-Mac bindings also keep Ctrl+Enter as an alternate.
export function isQueuedMessageSteerShortcut(input: {
  intent: ComposerSubmissionIntent | undefined;
  dispatchMode: ComposerDispatchMode;
  requiresModifier: boolean;
  ctrlEnter: boolean;
  isMac: boolean;
}): boolean {
  const legacyCtrlEnter = input.ctrlEnter && !input.isMac;
  return (
    (input.intent === "next" && (input.requiresModifier || legacyCtrlEnter)) ||
    (input.intent === "alternate" && (input.dispatchMode === "steer" || legacyCtrlEnter))
  );
}

export function submitComposerDraft(
  options: ComposerSubmissionInput & {
    resolve?: MessageResolver;
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent) => boolean | void;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  const validationMessage = getComposerSubmissionValidationMessage(options, options.resolve);
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  if (options.onSend(options.event) === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}

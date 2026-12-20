import {
  isClearComposerCommand,
  isForkComposerCommand,
  parseSideChatCommand,
} from "@liverary/shared/composerTrigger";
import { isUsageLimitsCommand } from "@liverary/shared/usageLimits";
import { msg } from "gt-i18n";

import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export const FORK_UNAVAILABLE = msg("Cannot fork from the last response.");

/** History can load after navigation or another edit. Only consume the original command. */
export type ForkLatest = (consumeCommand: () => boolean) => Promise<void>;

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input, such as an explicit /compact. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// Automatic compaction takes steers only where the provider says a steer leaves it running.
export function compactionBlocksSteering(input: {
  readonly compactCommandIsActive: boolean;
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
  readonly run: { readonly userMessageId: string } | undefined;
  readonly messages:
    | ReadonlyArray<{
        readonly id: string;
        readonly text: string;
        readonly attachments?: ReadonlyArray<unknown>;
      }>
    | undefined;
}): boolean {
  if (input.compactCommandIsActive) return true;
  if (!input.compactionRunning) return false;
  if (!input.steersDuringCompaction) return true;
  if (input.run === undefined) return false;
  const message = input.messages?.find((message) => message.id === input.run?.userMessageId);
  return (
    (message?.attachments?.length ?? 0) === 0 &&
    /^\/compact(?:\s|$)/i.test(message?.text.trim() ?? "")
  );
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

interface ComposerTextCommandInput {
  readonly text: string;
  readonly hasAttachedContext: boolean;
  readonly hasReply: boolean;
  readonly codexFeedback: boolean;
  readonly freshSession: boolean;
}

/** A pending reply stays in the composer after feedback, but keeps /clear literal. */
export function resolveComposerTextCommand(input: ComposerTextCommandInput) {
  if (input.hasAttachedContext) return null;
  const feedback = input.codexFeedback ? parseCodexFeedbackCommand(input.text) : null;
  if (feedback) return { type: "feedback" as const, feedback };
  if (input.freshSession && !input.hasReply && isClearComposerCommand(input.text)) {
    return { type: "clear" as const };
  }
  return null;
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(
  input: ComposerTextCommandInput & {
    /** The text after stripping inline context references. */
    readonly fork: boolean;
    readonly commandText?: string;
    readonly sideChat: boolean;
    readonly usageLimits: boolean;
  },
): boolean {
  if (input.sideChat && parseSideChatCommand(input.text) !== null) return true;
  const commandText = input.commandText ?? input.text;
  return (
    resolveComposerTextCommand({ ...input, text: commandText }) !== null ||
    (!input.hasAttachedContext &&
      !input.hasReply &&
      ((input.usageLimits && isUsageLimitsCommand(input.text)) ||
        (input.fork && isForkComposerCommand(commandText))))
  );
}

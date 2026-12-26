import type { SDKAPIRetryMessage, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderTurn,
} from "@liverary/contracts";
import { makeProviderFailure } from "@liverary/provider-core/server/failure";
import { compareSemverVersions } from "@liverary/shared/semver";
import * as DateTime from "effect/DateTime";
import { withoutTrailingHighSurrogate } from "./claudeToolCalls.ts";

export interface ClaudeTurnResultState {
  authenticationFailureMessage: string | undefined;
  readonly rateLimitResetTimes: Map<string, string | null>;
  latestAssistantRateLimit: {
    readonly type: string | null;
    readonly resetAt: string | null;
  } | null;
  // Set while this turn's latest compaction status reports a failure, with
  // Claude's error text when it sent one.
  compactionFailure: { readonly message: string | undefined } | null;
}

// SDK diagnostics describe internal work, including aborted retries. They are not turn errors.
function reportedResultErrors(result: SDKResultMessage): ReadonlyArray<string> {
  if (
    (result.subtype === "success" && !result.is_error) ||
    !("errors" in result) ||
    !Array.isArray(result.errors)
  )
    return [];
  return result.errors.filter(
    (error): error is string =>
      typeof error === "string" && !error.trimStart().startsWith("[ede_diagnostic]"),
  );
}

const CONTEXT_WINDOW_FULL_ERROR =
  "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.";

function terminalResultError(
  reason: SDKResultMessage["terminal_reason"],
  failureHint?: string,
): string | undefined {
  switch (reason) {
    case "api_error":
      return failureHint ?? "Claude gave up after repeated API errors.";
    case "malformed_tool_use_exhausted":
      return "Claude gave up after repeated malformed tool calls.";
    case "budget_exhausted":
      return "Claude stopped: the turn's token budget was exhausted.";
    case "structured_output_retry_exhausted":
      return "Claude could not produce the requested structured output.";
    case "tool_deferred_unavailable":
      return "Claude could not resume a deferred tool call: the tool is no longer available.";
    case "turn_setup_failed":
      return "Claude could not start the turn.";
    case "blocking_limit":
      // blocking_limit also means context exhaustion; only rate-limit evidence sets the hint.
      return failureHint ?? CONTEXT_WINDOW_FULL_ERROR;
    case "rapid_refill_breaker":
      return "Claude stopped: the context refilled too quickly after compaction.";
    case "prompt_too_long":
      return CONTEXT_WINDOW_FULL_ERROR;
    case "image_error":
      return "Claude stopped: an image in the conversation could not be processed.";
    case "model_error":
      return "Claude stopped: the model returned an error.";
    default:
      return undefined;
  }
}

// A zero-turn HTTP failure can carry a status without a terminal reason.
function resultReason(message: SDKResultMessage): SDKResultMessage["terminal_reason"] {
  if (
    message.terminal_reason == null &&
    message.subtype === "success" &&
    message.is_error &&
    message.api_error_status != null
  )
    return "api_error";
  return message.terminal_reason;
}

function isOverloadedResult(result: SDKResultMessage): boolean {
  return result.subtype === "success" && result.api_error_status === 529;
}

export function isClaudeAbortResult(message: SDKResultMessage): boolean {
  return (
    message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools"
  );
}

export function terminalStatusFromResult(
  message: SDKResultMessage,
): Extract<
  OrchestrationV2ProviderTurn["status"],
  "completed" | "interrupted" | "failed" | "cancelled"
> {
  // Explicit abort reasons override success envelopes with is_error=false.
  if (isClaudeAbortResult(message)) return "interrupted";
  if (message.subtype === "success") {
    return message.is_error ||
      isOverloadedResult(message) ||
      message.api_error_status === 429 ||
      terminalResultError(resultReason(message)) !== undefined
      ? "failed"
      : "completed";
  }
  const errorText = reportedResultErrors(message).join("\n").toLowerCase();
  if (errorText.includes("interrupt")) {
    return "interrupted";
  }
  if (errorText.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

function gatewayCooldownResetAt(
  cooldown: RegExpExecArray | null,
  completedAt: DateTime.Utc,
): string | undefined {
  if (cooldown === null) return undefined;
  const seconds =
    Number(cooldown[1] ?? 0) * 3_600 + Number(cooldown[2] ?? 0) * 60 + Number(cooldown[3] ?? 0);
  const resetMs = DateTime.toEpochMillis(completedAt) + seconds * 1_000;
  return seconds > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : undefined;
}

const CLAUDE_UNSUPPORTED_VERSION_ERROR =
  /^API Error: 400 Claude Code (\d+\.\d+\.\d+) does not support this model; version (\d+\.\d+\.\d+) or newer is required\./;

/** The version a gateway sent in place of the session's own, when the session itself meets the requirement. */
export function claudeRewrittenVersion(
  message: SDKResultMessage,
  sessionVersion: string | undefined,
): string | undefined {
  if (message.subtype !== "success" || resultReason(message) !== "api_error") return undefined;
  const [, reported, required] = CLAUDE_UNSUPPORTED_VERSION_ERROR.exec(message.result.trim()) ?? [];
  if (reported === undefined || required === undefined || sessionVersion === undefined) {
    return undefined;
  }
  return compareSemverVersions(reported, sessionVersion) < 0 &&
    compareSemverVersions(sessionVersion, required) >= 0
    ? reported
    : undefined;
}

/** Liverary's own wording names Claude already, and so does some of Claude Code's. */
const claudeQuoteSource = (text: string) => (/^\s*Claude\b/.test(text) ? undefined : "Claude Code");

function providerFailureFromResult(
  message: SDKResultMessage,
  receivedAt: DateTime.Utc,
  failureHint?: string,
  usageLimited = false,
): OrchestrationV2ProviderFailure | null {
  const gatewayResetAt =
    failureHint === undefined &&
    message.subtype === "success" &&
    message.is_error &&
    message.terminal_reason === "api_error" &&
    message.api_error_status === 503
      ? gatewayCooldownResetAt(
          /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
            message.result,
          ),
          receivedAt,
        )
      : undefined;
  if (gatewayResetAt !== undefined) {
    return makeProviderFailure({
      class: "usage_limit",
      message: "Claude API rate limit reached. Try again later.",
      code: "api_error_429",
      retryable: true,
      resetAt: gatewayResetAt,
    });
  }
  const failureClass =
    (message.subtype === "success" && message.api_error_status === 429) || usageLimited
      ? "usage_limit"
      : "provider_error";
  const listedError = reportedResultErrors(message)[0];
  const apiErrorMessage =
    message.subtype === "success" &&
    message.terminal_reason === "api_error" &&
    (message.is_error
      ? message.result.trim().length > 0
      : message.result.trim().startsWith("API Error:"))
      ? withoutTrailingHighSurrogate(
          makeProviderFailure({
            message: message.result,
            quotedFrom: claudeQuoteSource(message.result),
          }).message.slice(0, 500),
        )
      : undefined;
  const structuredError = isOverloadedResult(message)
    ? "Claude API is overloaded (529). Try again shortly."
    : message.subtype === "success" && message.api_error_status === 429
      ? "Claude API rate limit reached. Try again later."
      : terminalResultError(message.terminal_reason, failureHint ?? apiErrorMessage);
  if (message.subtype !== "success") {
    const text = listedError ?? structuredError ?? message.errors.join("\n");
    return makeProviderFailure({
      message: text,
      quotedFrom: text === structuredError ? undefined : claudeQuoteSource(text),
      code: message.subtype,
      class: failureClass,
    });
  }
  if (!message.is_error && structuredError === undefined) {
    return null;
  }
  const apiErrorStatus = message.api_error_status ?? null;
  // API-key sessions get no rate_limit_info, so a gateway's 429 carries its reset only as text.
  const resetAt =
    apiErrorStatus === 429 && message.result.startsWith("API Error:")
      ? gatewayCooldownResetAt(
          // CLIProxyAPI nests upstream errors in its message; only its own cooldown counts.
          message.result.startsWith(
            "API Error: Request rejected (429) · All credentials for model ",
          )
            ? (/^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
                message.result,
              ) ??
                /^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(last error: [\s\S]*\) \((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)$/.exec(
                  message.result,
                ))
            : /\((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
                message.result,
              ),
          receivedAt,
        )
      : undefined;
  const text = listedError ?? structuredError ?? failureHint ?? message.result;
  return makeProviderFailure({
    message: text,
    quotedFrom:
      text === listedError || text === message.result ? claudeQuoteSource(text) : undefined,
    code:
      apiErrorStatus === null
        ? (message.terminal_reason ?? "sdk_result_error")
        : `api_error_${apiErrorStatus}`,
    class: failureClass,
    retryable: apiErrorStatus === 429 || apiErrorStatus === 529 ? true : null,
    resetAt: resetAt ?? null,
  });
}

export function providerFailureFromApiRetry(
  message: SDKAPIRetryMessage,
): OrchestrationV2ProviderFailure {
  const errorName = message.error.replaceAll("_", " ");
  const detail =
    message.error_status === null ? errorName : errorName + " (" + message.error_status + ")";
  return makeProviderFailure({
    message: `Claude API ${detail}.`,
    code:
      message.error_status === null
        ? message.error
        : `api_error_${Math.trunc(message.error_status)}`,
    class:
      message.error_status === 429
        ? "usage_limit"
        : message.error_status === null
          ? "transport_error"
          : "provider_error",
    retryable: true,
  });
}

export function resolveClaudeTurnResult(input: {
  readonly context: ClaudeTurnResultState;
  readonly message: SDKResultMessage;
  readonly receivedAt: DateTime.Utc;
  readonly interrupted: boolean;
  readonly rewrittenVersionError: string | undefined;
}): {
  readonly status: ReturnType<typeof terminalStatusFromResult>;
  readonly terminalFailure: OrchestrationV2ProviderFailure | null;
  readonly modelCooldown?: {
    readonly resetAt: string | null;
    readonly windowId: string | undefined;
    readonly accountResetAt: string | null | undefined;
  };
} {
  if (input.interrupted) return { status: "interrupted", terminalFailure: null };
  const { context, message, rewrittenVersionError } = input;
  const usageLimited =
    context.authenticationFailureMessage === undefined &&
    (context.rateLimitResetTimes.size > 0 || context.latestAssistantRateLimit !== null) &&
    (message.subtype !== "success" ||
      message.api_error_status == null ||
      message.api_error_status === 429) &&
    (message.terminal_reason == null ||
      message.terminal_reason === "api_error" ||
      message.terminal_reason === "blocking_limit");
  // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
  const permissionDenied = message.subtype === "success" && message.api_error_status === 403;
  const failureHint = permissionDenied
    ? message.result
    : (context.authenticationFailureMessage ??
      (usageLimited
        ? "Claude usage limit reached. Send the message again once the limit resets."
        : rewrittenVersionError));
  // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
  const limitedCompaction =
    usageLimited && message.subtype === "success" && message.local_command === "compact"
      ? context.compactionFailure
      : null;
  const resultFailure =
    limitedCompaction !== null
      ? makeProviderFailure({
          class: "usage_limit",
          message: limitedCompaction.message ?? failureHint,
          code: "compaction_failed",
        })
      : providerFailureFromResult(message, input.receivedAt, failureHint, usageLimited);
  const resultResetAt = resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
  // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
  const limits = Array.from(context.rateLimitResetTimes).filter(
    ([type, time]) => !(type === "unknown" && time === null && resultResetAt != null),
  );
  const assistantLimit = context.latestAssistantRateLimit;
  if (assistantLimit?.type != null && !context.rateLimitResetTimes.has(assistantLimit.type)) {
    limits.push([assistantLimit.type, assistantLimit.resetAt]);
  }
  if (resultResetAt != null) {
    const scoped =
      message.subtype === "success" &&
      message.result.startsWith("API Error: Request rejected (429) · All credentials for model ");
    limits.push([scoped ? "model" : "unknown", resultResetAt]);
  }
  // Keep the turn's latest reset for resumption, but don't park other
  // models behind a gateway or model-specific weekly cooldown.
  let modelResetAt: string | null = null;
  let windowId: string | undefined;
  let accountResetAt: string | null | undefined;
  for (const [type, time] of limits) {
    if (type === "model" || type.startsWith("seven_day_")) {
      if (time && (!modelResetAt || time > modelResetAt)) {
        modelResetAt = time;
        windowId = type === "seven_day_opus" || type === "seven_day_sonnet" ? type : undefined;
      }
    } else if (!accountResetAt || (time && time > accountResetAt)) accountResetAt = time;
  }
  const resetAt = limits.some(([, time]) => time === null)
    ? null
    : modelResetAt && (!accountResetAt || modelResetAt > accountResetAt)
      ? modelResetAt
      : (accountResetAt ?? null);
  const terminalFailure =
    resultFailure?.class === "usage_limit" ? { ...resultFailure, resetAt } : resultFailure;
  return {
    status: limitedCompaction !== null ? "failed" : terminalStatusFromResult(message),
    terminalFailure,
    ...((modelResetAt || (accountResetAt && !resetAt)) && {
      modelCooldown: { resetAt: modelResetAt, windowId, accountResetAt },
    }),
  };
}

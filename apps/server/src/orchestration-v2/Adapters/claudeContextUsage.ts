import type {
  SDKAssistantMessage,
  SDKCompactBoundaryMessage,
  SDKConversationResetMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";

export type ClaudeContextUsageEvent =
  | Extract<SDKPartialAssistantMessage["event"], { type: "message_start" | "message_delta" }>
  | SDKAssistantMessage
  | SDKConversationResetMessage
  | SDKCompactBoundaryMessage
  | SDKResultMessage;

type TokenField =
  | "input_tokens"
  | "output_tokens"
  | "cache_creation_input_tokens"
  | "cache_read_input_tokens";
type MessageUsage = Readonly<Partial<Record<TokenField, number | null | undefined>>> & {
  readonly iterations?: SDKAssistantMessage["message"]["usage"]["iterations"] | undefined;
  readonly cache_creation?:
    | {
        readonly ephemeral_1h_input_tokens: number;
        readonly ephemeral_5m_input_tokens: number;
      }
    | null
    | undefined;
};

// A boundary discards the counts, but keeps the message ID to reject late snapshots.
type Measurement =
  | { readonly messageId: string; readonly requestedAt?: DateTime.Utc; usage: MessageUsage }
  | { readonly messageId: string | undefined; readonly compactedTokens: number | undefined };

function promptCacheTtlMs(cacheCreation: MessageUsage["cache_creation"]) {
  if (!cacheCreation) return undefined;
  if (cacheCreation.ephemeral_1h_input_tokens > 0) return 60 * 60_000;
  if (cacheCreation.ephemeral_5m_input_tokens > 0) return 5 * 60_000;
  return undefined;
}

// Claude Code 2.1.305 caps the configured window at model capacity and reserves
// 33,000 tokens below that cap (a 150,000 window reports a 117,000 threshold).
const CLAUDE_AUTO_COMPACT_RESERVE_TOKENS = 33_000;

function tokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function messageInputTokens(usage: MessageUsage) {
  return (
    (tokenCount(usage.input_tokens) ?? 0) +
    (tokenCount(usage.cache_creation_input_tokens) ?? 0) +
    (tokenCount(usage.cache_read_input_tokens) ?? 0)
  );
}

// Deltas are cumulative. Missing or null fields retain previous counts, while zeros replace them.
function mergeStreamUsage(current: MessageUsage, delta: MessageUsage): MessageUsage {
  const count = (key: TokenField) => tokenCount(delta[key]) ?? tokenCount(current[key]);
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens: count("input_tokens") ?? 0,
    cache_creation_input_tokens: count("cache_creation_input_tokens") ?? null,
    cache_read_input_tokens: count("cache_read_input_tokens") ?? null,
    output_tokens: count("output_tokens") ?? 0,
  };
}

export function makeClaudeContextUsage(autoCompactWindow: string) {
  const windowTokens = Number(autoCompactWindow);
  let current: Measurement | undefined;
  return (event: ClaudeContextUsageEvent, maxTokens: number | null, now: DateTime.Utc) => {
    switch (event.type) {
      case "message_start":
        current = {
          messageId: event.message.id,
          usage: event.message.usage ?? {},
          requestedAt: now,
        };
        break;
      case "message_delta":
        if (!current || !("usage" in current) || event.usage == null) return;
        current.usage = mergeStreamUsage(current.usage, event.usage);
        break;
      case "assistant": {
        const { id, usage } = event.message;
        if (usage == null) return;
        if (!current || current.messageId !== id) {
          current = { messageId: id, usage };
        } else {
          // Snapshots repeat message_start input, sometimes as zeros, so only fill gaps.
          if (
            !("usage" in current) ||
            messageInputTokens(current.usage) > 0 ||
            messageInputTokens(usage) <= 0
          )
            return;
          current.usage = {
            ...usage,
            output_tokens: Math.max(
              tokenCount(usage.output_tokens) ?? 0,
              tokenCount(current.usage.output_tokens) ?? 0,
            ),
          };
        }
        break;
      }
      case "conversation_reset":
        current = { messageId: current?.messageId, compactedTokens: 0 };
        break;
      case "system": {
        const postTokens = event.compact_metadata.post_tokens;
        current = {
          messageId: current?.messageId,
          compactedTokens:
            typeof postTokens === "number" && postTokens > 0 ? tokenCount(postTokens) : undefined,
        };
        break;
      }
      case "result":
        // A newly reported context window reuses the last measurement, never the billed totals.
        if (!current) return;
        break;
    }

    const limits = {
      maxTokens,
      ...(windowTokens > 0 && (maxTokens === null || windowTokens < maxTokens)
        ? { autoCompactThreshold: windowTokens - CLAUDE_AUTO_COMPACT_RESERVE_TOKENS }
        : {}),
      updatedAt: DateTime.formatIso(now),
    };
    if ("compactedTokens" in current) {
      return current.compactedTokens === undefined
        ? undefined
        : { ...limits, usedTokens: current.compactedTokens };
    }
    // After an advisor call, the response totals can count the same context twice.
    const sample =
      current.usage.iterations?.findLast((iteration) => iteration.type === "message") ??
      current.usage;
    const inputTokens = messageInputTokens(sample);
    if (inputTokens <= 0) return;
    const outputTokens = tokenCount(sample.output_tokens) ?? 0;
    const ttl = promptCacheTtlMs(current.usage.cache_creation);
    // Only message_start dates the cache. A snapshot alone arrives after generation.
    return {
      ...limits,
      usedTokens: inputTokens + outputTokens,
      inputTokens,
      cachedInputTokens: tokenCount(sample.cache_read_input_tokens) ?? 0,
      outputTokens,
      reasoningOutputTokens: 0,
      ...(ttl === undefined ? {} : { promptCacheTtlMs: ttl }),
      ...(ttl === undefined || current.requestedAt === undefined
        ? {}
        : {
            promptCacheExpiresAt: DateTime.formatIso(
              DateTime.add(current.requestedAt, { milliseconds: ttl }),
            ),
          }),
    };
  };
}

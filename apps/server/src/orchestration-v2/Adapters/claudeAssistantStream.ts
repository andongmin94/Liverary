import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import { CLAUDE_PROVIDER } from "./ClaudeAdapterSupport.ts";
import type {
  SDKAssistantMessage,
  SDKPartialAssistantMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { ProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";

// Claude 5.1+ emits pre-tool text as thinking; treat a second thinking block as text (the first may be empty in default display).
function claudeWritesUpdatesAsThinking(model: string): boolean {
  const match = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/u.exec(model);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 5 || (major === 5 && Number(match[2] ?? 0) >= 1);
}

type StreamItem = {
  readonly startedAt: DateTime.Utc;
  status: "completed" | "interrupted";
  text: string | null;
};
type Reply = {
  readonly nativeItemId: string;
  readonly text: string;
  readonly startedAt: DateTime.Utc;
};
type Kind = "text" | "thinking";

// SDK stream indices include tools. Snapshots only contain completed blocks, so the two
// sources count text and thinking independently to produce the same native item IDs.
function makeBlockIds() {
  const counts = new Map<string, number>();
  return (messageId: string, kind: Kind) => {
    const prefix = `${messageId}:${kind}`;
    const index = counts.get(prefix) ?? 0;
    counts.set(prefix, index + 1);
    return `${prefix}:${index}`;
  };
}

export function buildAssistantArtifacts(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeItemId: string;
  readonly text: string;
  readonly ordinal: number;
  readonly status?: "running" | "completed" | "interrupted" | "cancelled";
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
  // A streamed message keeps its first timestamp across updates.
  readonly createdAt?: DateTime.Utc;
  readonly finalAnswer?: boolean;
}): {
  readonly node: OrchestrationV2ExecutionNode;
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const nodeId = input.idAllocator.derive.nodeFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const messageId = input.idAllocator.derive.messageFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const turnItemId = input.idAllocator.derive.turnItemFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const nativeItemRef = {
    driver: CLAUDE_PROVIDER,
    nativeId: input.nativeItemId,
    strength: "strong" as const,
  };
  const status = input.status ?? "completed";
  const streaming = status === "running";
  const completedAt = streaming ? null : input.completedAt;

  return {
    node: {
      id: nodeId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      parentNodeId: input.turnInput.rootNodeId,
      rootNodeId: input.turnInput.rootNodeId,
      kind: "assistant_message",
      status,
      countsForRun: false,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: input.startedAt,
      completedAt,
    },
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      role: "assistant",
      text: input.text,
      attachments: [],
      streaming,
      createdAt: input.createdAt ?? input.completedAt,
      updatedAt: input.completedAt,
    },
    turnItem: {
      id: turnItemId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal: input.ordinal,
      status,
      title: null,
      startedAt: input.startedAt,
      completedAt,
      updatedAt: input.completedAt,
      type: "assistant_message",
      ...(input.finalAnswer === true ? { phase: "final_answer" as const } : {}),
      messageId,
      text: input.text,
      streaming,
    },
  };
}

export function makeClaudeAssistantStream(input: {
  readonly turnId: string;
  readonly fallbackNativeItemId: string;
  readonly text: ProviderTextDeltaCoalescer;
  readonly thinking: ProviderTextDeltaCoalescer;
  readonly resolveOrdinal: (itemId: string) => Effect.Effect<number>;
  readonly emitUpdate: (
    nativeItemId: string,
    text: string,
  ) => Effect.Effect<DateTime.Utc | undefined>;
}) {
  const { turnId } = input;
  const nextStreamId = makeBlockIds();
  const nextSnapshotId = makeBlockIds();
  const active = { text: new Map<number, string>(), thinking: new Map<number, string>() };
  const snapshots = new Set<string>();
  let messageId: string | null = null;
  let lastThinking: {
    readonly messageId: string;
    readonly itemId: string;
    readonly text: string;
    readonly followsThinking: boolean;
  } | null = null;

  const state = {
    get messageId() {
      return messageId;
    },
    abandonedMessageIds: new Set<string>(),
    snapshotBlockIndex: new Map<string, number>(),
    fallbackText: "",
    // Result-only replies of steered segments before the current one.
    earlierFallbackText: "",
    fallbackNativeItemId: input.fallbackNativeItemId,
    emittedNativeItemIds: new Set<string>(),
    lastReply: null as Reply | null,
    noticeTexts: new Set<string>(),
    streamItems: new Map<string, StreamItem>(),
    reasoning: new Map<
      string,
      { readonly startedAt: DateTime.Utc; readonly ordinal: number; text: string }
    >(),
    cutOff: false,
  };

  // These operations run for each message block inside the SDK frame span.
  const ensureThinking = Effect.fnUntraced(function* (itemId: string) {
    if (!state.reasoning.has(itemId))
      state.reasoning.set(itemId, {
        startedAt: yield* DateTime.now,
        ordinal: yield* input.resolveOrdinal(itemId),
        text: "",
      });
  });

  const receive = Effect.fnUntraced(function* (event: SDKPartialAssistantMessage["event"]) {
    switch (event.type) {
      case "message_stop":
        if (messageId !== null) state.abandonedMessageIds.add(messageId);
        messageId = null;
        return;
      case "message_start":
        messageId = event.message.id;
        active.text.clear();
        active.thinking.clear();
        return;
      case "content_block_start": {
        const block = event.content_block;
        if (messageId === null || (block.type !== "text" && block.type !== "thinking")) return;
        const itemId = nextStreamId(messageId, block.type);
        active[block.type].set(event.index, itemId);
        if (block.type === "thinking") {
          yield* ensureThinking(itemId);
        } else {
          state.lastReply = null;
          state.streamItems.set(itemId, {
            startedAt: yield* DateTime.now,
            status: "completed",
            text: null,
          });
          yield* input.resolveOrdinal(itemId);
        }
        yield* input[block.type].append({
          turnId,
          itemId,
          delta: block.type === "text" ? block.text : block.thinking,
        });
        return;
      }
      case "content_block_delta": {
        const delta = event.delta;
        if (delta.type !== "thinking_delta" && delta.type !== "text_delta") return;
        const kind = delta.type === "thinking_delta" ? "thinking" : "text";
        const itemId = active[kind].get(event.index);
        if (itemId !== undefined)
          yield* input[kind].append({
            turnId,
            itemId,
            delta: delta.type === "thinking_delta" ? delta.thinking : delta.text,
          });
        return;
      }
      case "content_block_stop": {
        for (const kind of ["thinking", "text"] as const) {
          const itemId = active[kind].get(event.index);
          if (itemId === undefined) continue;
          const text = yield* input[kind].complete({ turnId, itemId, emitEmpty: false });
          if (kind === "text") {
            const item = state.streamItems.get(itemId);
            if (item !== undefined) item.text = text;
          }
          active[kind].delete(event.index);
        }
      }
    }
  });

  const snapshot = Effect.fnUntraced(function* (message: SDKAssistantMessage) {
    const unstreamed: Array<string> = [];
    let reply: Reply | null = null;
    if (snapshots.has(message.uuid)) return { reply, unstreamed: "" };
    snapshots.add(message.uuid);
    const { id, model, content } = message.message;
    for (const block of content) {
      if (block.type === "thinking") {
        const itemId = nextSnapshotId(id, "thinking");
        yield* ensureThinking(itemId);
        const finalText = block.thinking || state.reasoning.get(itemId)?.text;
        const text = yield* input.thinking.complete({
          turnId,
          itemId,
          ...(finalText ? { finalText } : {}),
          emitEmpty: false,
        });
        // Empty thinking in default display still precedes a pre-tool update.
        lastThinking = {
          messageId: id,
          itemId,
          text,
          followsThinking: lastThinking !== null && lastThinking.messageId === id,
        };
        continue;
      }
      if (block.type === "text") {
        state.snapshotBlockIndex.set(id, (state.snapshotBlockIndex.get(id) ?? 0) + 1);
        const itemId = nextSnapshotId(id, "text");
        const streamed = state.streamItems.get(itemId);
        if (streamed === undefined) {
          unstreamed.push(block.text);
        } else {
          if (streamed.text === null || (block.text && block.text !== streamed.text)) {
            streamed.text = yield* input.text.complete({
              turnId,
              itemId,
              ...(block.text ? { finalText: block.text } : {}),
              emitEmpty: false,
            });
          }
          if (streamed.text.length > 0)
            reply = { nativeItemId: itemId, text: streamed.text, startedAt: streamed.startedAt };
        }
      }
      const update = lastThinking;
      lastThinking = null;
      if (
        block.type === "tool_use" &&
        update !== null &&
        update.text.trim() !== "" &&
        update.messageId === id &&
        update.followsThinking &&
        claudeWritesUpdatesAsThinking(model)
      ) {
        yield* input.emitUpdate(update.itemId, update.text);
      }
    }
    const remainder = unstreamed.join("");
    // A repeated snapshot frame must not re-emit streamed text under its uuid.
    if (reply !== null && remainder.length === 0) state.emittedNativeItemIds.add(message.uuid);
    return { reply, unstreamed: remainder };
  });

  const flush = Effect.fnUntraced(function* (interrupted: boolean) {
    state.cutOff = interrupted;
    yield* input.thinking.flushTurn(turnId);
    state.cutOff = false;
    if (interrupted) for (const item of state.streamItems.values()) item.status = "interrupted";
    yield* input.text.flushTurn(turnId);
  });

  return Object.assign(state, { receive, snapshot, flush });
}

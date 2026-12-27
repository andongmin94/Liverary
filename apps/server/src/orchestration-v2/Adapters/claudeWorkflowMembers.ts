import { field } from "../unknownField.ts";
import { type WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import { type WorkflowAgentTranscriptCursor } from "../workflowAgentTranscript.ts";
import { type SDKAssistantMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type OrchestrationV2Subagent,
  type OrchestrationV2SubagentWorkflow,
} from "@liverary/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Equal from "effect/Equal";
import { type ActiveClaudeToolCall } from "./claudeToolCalls.ts";
import { textFromClaudeContent } from "./claudeSdkMessages.ts";

/** Claude writes blocks separately with stop_reason null until the last.
 * Missing stop_reason keeps the turn open; pre-tool text is not the reply. */
export function isClaudeTranscriptTurnEnd(entry: unknown): boolean {
  if (field(entry, "type") !== "assistant") return false;
  const stopReason = field(field(entry, "message"), "stop_reason");
  return typeof stopReason === "string" && stopReason !== "tool_use";
}

export function isClaudeTranscriptConversationLine(
  entry: unknown,
): entry is SDKAssistantMessage | SDKUserMessage {
  const type = field(entry, "type");
  const content = field(field(entry, "message"), "content");
  return (
    typeof field(entry, "uuid") === "string" &&
    ((type === "assistant" && Array.isArray(content)) ||
      (type === "user" && (Array.isArray(content) || typeof content === "string")))
  );
}

/** Folds transcript lines into the closing reply: the text of the last message, unless other work follows it. */
export function claudeTranscriptReply(
  reply: { readonly messageId: unknown; readonly text: string } | undefined,
  line: unknown,
) {
  if (!isClaudeTranscriptConversationLine(line)) return reply;
  const text = line.type === "assistant" ? textFromClaudeContent(line.message.content) : "";
  if (line.type !== "assistant" || text.length === 0) return undefined;
  const messageId: unknown = line.message.id;
  // Claude writes the blocks of one message as separate lines.
  return {
    messageId,
    text:
      typeof messageId === "string" && messageId === reply?.messageId
        ? `${reply.text}\n${text}`
        : text,
  };
}

export interface ClaudeWorkflowMemberState {
  readonly status: OrchestrationV2Subagent["status"];
  readonly attempt: number;
  readonly transcriptReadAttempts: number;
  readonly finalTranscriptRead: boolean;
  readonly agentId: string | undefined;
  readonly transcriptCursor: WorkflowAgentTranscriptCursor;
  readonly transcriptMetadata: WorkflowAgentMetadata;
  // Kept only while more of the transcript can still be read.
  readonly reusedReply: ReturnType<typeof claudeTranscriptReply>;
  readonly nextItemOrdinal: number;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly textShown: boolean;
  readonly turnEnded: boolean;
  readonly resultShown: boolean;
  readonly result: string | undefined;
  readonly label: string;
  readonly prompt: string;
  readonly model: string;
  readonly createdAt: DateTime.Utc;
  readonly startedAt: DateTime.Utc | null;
  readonly completedAt: DateTime.Utc | null;
}

export function projectMemberChange(
  member: OrchestrationV2SubagentWorkflow["agents"][number],
  previous: ClaudeWorkflowMemberState | undefined,
  parent: {
    readonly status: OrchestrationV2Subagent["status"];
    readonly model: string;
    readonly runningMembersOnly: boolean;
    readonly transcriptDir: string | undefined;
  },
  now: DateTime.Utc,
) {
  const { transcriptDir } = parent;
  const status =
    (member.state === "queued" || member.state === "running") && parent.status !== "running"
      ? parent.status
      : member.state === "queued"
        ? "pending"
        : member.stopped === true
          ? "cancelled"
          : member.state;
  const settled = status !== "pending" && status !== "running";
  if (parent.runningMembersOnly === true && status !== "running") return null;
  const prompt = member.prompt ?? member.label;
  const model = member.model ?? parent.model;
  const attempt = member.attempt ?? previous?.attempt ?? 1;
  const restarted = previous !== undefined && attempt > previous.attempt;
  const createdAt = previous?.createdAt ?? now;
  const startedAt =
    status === "pending"
      ? null
      : member.startedAt !== undefined
        ? DateTime.makeUnsafe(member.startedAt)
        : ((restarted ? null : previous?.startedAt) ?? (status === "running" ? now : null));
  const completedAt = settled
    ? member.completedAt !== undefined
      ? DateTime.makeUnsafe(member.completedAt)
      : ((restarted ? null : previous?.completedAt) ?? now)
    : null;
  const changed =
    restarted ||
    previous?.status !== status ||
    !Equal.equals(previous?.startedAt, startedAt) ||
    !Equal.equals(previous?.completedAt, completedAt) ||
    previous?.result !== member.result ||
    previous?.label !== member.label ||
    previous?.prompt !== prompt ||
    previous?.model !== model;
  const agentId = member.agentId;
  // A reused answer's transcript is the earlier run's: its lines derive that run's item ids, so only the closing reply is taken.
  const ownsTranscript = member.cached !== true;
  const readTranscript =
    settled &&
    transcriptDir !== undefined &&
    agentId !== undefined &&
    (parent.status === "running"
      ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
      : restarted || previous?.finalTranscriptRead !== true);
  const readLiveTranscript =
    ownsTranscript && status === "running" && transcriptDir !== undefined && agentId !== undefined;
  if (!changed && !readTranscript && !readLiveTranscript) return null;
  return {
    status,
    settled,
    prompt,
    model,
    attempt,
    restarted,
    createdAt,
    startedAt,
    completedAt,
    changed,
    agentId,
    ownsTranscript,
    readTranscript,
    readLiveTranscript,
  };
}

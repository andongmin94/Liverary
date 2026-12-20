import type { ProviderApprovalOption } from "@liverary/contracts";
import { msg, type Msg } from "gt-react";
import { m } from "../../i18n/messages";

const providerOptionLabels: Record<string, string | Msg> = {
  Thinking: msg({ context: "chatCopy.ts" })`Thinking`,
  Speed: msg("Speed"),
  "Service Tier": msg("Service Tier"),
  "Cyber Access": msg("Cyber Access"),
  "Context Window": msg("Context Window"),
  "Fast Mode": msg("Fast mode"),
  Code: msg("Code"),
  Agent: msg("Agent"),
  Mode: msg("Mode"),
  Effort: msg({ context: "chatCopy.ts" })`Effort`,
  Reasoning: msg("Reasoning"),
  "Reasoning effort": msg("Reasoning effort"),
  Default: msg("Default"),
  Automatic: msg("Automatic"),
  Custom: msg("Custom"),
  Plan: msg("Plan"),
  Build: msg({ context: "chatCopy.ts" })`Build`,
  "Read only": msg("Read only"),
  "Full access": msg({ context: "chatCopy.ts" })`Full access`,
};
export function localizeChatOptionLabel(text: string): string {
  return Object.hasOwn(providerOptionLabels, text) ? m(providerOptionLabels[text]!) : text;
}

export function localizeChatOptionDescription(text: string): string {
  switch (text) {
    case "Even faster, more expensive":
      return m(msg("Even faster, more expensive"));
    case "Session mode advertised by the ACP agent.":
      return m(msg("Session mode advertised by the ACP agent."));
    default:
      return text;
  }
}

const modelOptionStateMessages = {
  on: msg("On"),
  off: msg("Off"),
  default: msg("Default"),
  unknown: msg("Unknown"),
};

export function getModelOptionStateLabels(): Record<keyof typeof modelOptionStateMessages, string> {
  return {
    on: m(modelOptionStateMessages.on),
    off: m(modelOptionStateMessages.off),
    default: m(modelOptionStateMessages.default),
    unknown: m(modelOptionStateMessages.unknown),
  };
}

const chatStatusLabels: Record<string, string | Msg> = {
  idle: msg("Waiting"),
  pending: msg("Waiting"),
  queued: msg("Waiting"),
  preparing: msg("Preparing"),
  starting: msg("Starting"),
  running: msg("Running"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  interrupted: msg("Interrupted"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Reverted"),
  stopped: msg("Stopped"),
  done: msg("Completed"),
  "not started": msg("not started"),
};

export function localizeChatStatus(status: string): string {
  return Object.hasOwn(chatStatusLabels, status) ? m(chatStatusLabels[status]!) : status;
}

export function localizeChatCompactionLabel(text: string): string {
  const counts = /^Context compacted (.+) → (.+) tokens$/.exec(text);
  if (counts) {
    return m(
      msg`Context compacted ${{ value0: String(counts[1]) }} → ${{ value1: String(counts[2]) }} tokens`,
    );
  }
  switch (text) {
    case "Compacting context":
      return m(msg("Compacting context"));
    case "Context compaction":
      return m(msg("Context compaction"));
    case "Context compacted":
      return m(msg("Context compacted"));
    case "Compacting…":
      return m(msg("Compacting…"));
    case "Compacting before the cache expires…":
      return m(msg("Compacting before the cache expires…"));
    case "Context automatically compacted before cache expiry":
      return m(msg("Auto-compacted before cache expiry"));
    case "Context compacted before sending":
      return m(msg("Context compacted before sending"));
    default:
      return text;
  }
}

export function localizeApprovalOptionLabel({
  label,
  labelSource,
  labelParameters,
}: ProviderApprovalOption): string {
  if (labelSource !== "app") return label;
  if (labelParameters) {
    return "action" in labelParameters
      ? m(msg`Allow every ${{ action: labelParameters.action }} request this session`)
      : m(msg`Allow ${{ patterns: labelParameters.patterns }} this session`);
  }
  switch (label) {
    case "Always allow":
      return m(msg("Always allow"));
    case "Allow all edits this session":
      return m(msg("Allow all edits this session"));
    case "Allow for this thread":
      return m(msg("Allow for this thread"));
    case "Always allow this session":
      return m(msg("Always allow this session"));
    case "Approve":
      return m(msg("Approve"));
    case "Cancel":
      return m(msg("Cancel"));
    case "Decline":
      return m(msg("Decline"));
    case "Allow retry":
      return m(msg("Allow retry"));
    case "Allow once":
      return m(msg("Allow once"));
    case "Deny":
      return m(msg("Deny"));
    default:
      return label;
  }
}

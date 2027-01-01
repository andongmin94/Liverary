import { compactDynamicToolOutput } from "@liverary/shared/toolOutput";
import { type McpServerStatus as ClaudeMcpServerStatus } from "@anthropic-ai/claude-agent-sdk";
import {
  claudeMcpToolName,
  claudeMcpToolNamePart,
  claudeMcpToolPrefix,
  MCP_APP_OUTPUT_KEY,
} from "@liverary/shared/mcpApp";
import * as Predicate from "effect/Predicate";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import { type ClaudePermissionRule } from "./ClaudeAdapterSupport.ts";
import { type ClaudeNativeToolOutput, claudeNativeToolOutputValue } from "./claudeToolResults.ts";

// Without these, tools carry no `_meta.ui` and a model-shaped result would reach the app.
const CLAUDE_MCP_APP_CAPABILITIES = [
  "mcp_tool_ui_meta_v1",
  "mcp_read_resource_v1",
  "mcp_call_result_not_for_model_v1",
] as const;
// Captured inline, unlike Codex's shared app-server: a slow read delays only this session's stream, and only this long.
export const CLAUDE_MCP_APP_CAPTURE_TIMEOUT = "20 seconds";

export function claudeSupportsMcpApps(capabilities: ReadonlySet<string>): boolean {
  return CLAUDE_MCP_APP_CAPABILITIES.every((capability) => capabilities.has(capability));
}

// Claude Code routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so either prefix is ambiguous.
export function claudeMcpServerPrefixOverlaps(
  statuses: ReadonlyArray<ClaudeMcpServerStatus>,
  server: string,
): boolean {
  const prefix = claudeMcpToolPrefix(server);
  return statuses.some((status) => {
    if (status.name === server) return false;
    const other = claudeMcpToolPrefix(status.name);
    return other.startsWith(prefix) || prefix.startsWith(other);
  });
}

export function findClaudeMcpTool(
  statuses: ReadonlyArray<ClaudeMcpServerStatus>,
  toolName: string,
):
  | { readonly server: string; readonly tool: NonNullable<ClaudeMcpServerStatus["tools"]>[number] }
  | undefined {
  const matches = statuses.flatMap((status) => {
    if (status.status !== "connected") return [];
    const prefix = claudeMcpToolPrefix(status.name);
    if (!toolName.startsWith(prefix)) return [];
    return (status.tools ?? [])
      .filter((tool) => `${prefix}${claudeMcpToolNamePart(tool.name)}` === toolName)
      .map((tool) => ({ server: status.name, tool }));
  });
  const [match, ...others] = matches;
  return match === undefined ||
    others.length > 0 ||
    claudeMcpServerPrefixOverlaps(statuses, match.server)
    ? undefined
    : match;
}

// Only this adapter writes app references. Claude's normalised tool names cannot tie one in raw MCP output to its server.
export function withoutForgedMcpApp(output: ClaudeNativeToolOutput): ClaudeNativeToolOutput {
  const value = claudeNativeToolOutputValue(output);
  return compactDynamicToolOutput(value)?.[MCP_APP_OUTPUT_KEY] === undefined
    ? output
    : { type: "structured_tool_use_result", value: { result: value } };
}

/**
 * Ignores case, as Claude does for `mcp__plugin_*_` rules. Not a regex: a `.*` per `*` backtracks
 * exponentially on a near miss.
 */
function matchesClaudeWildcard(rulePattern: string, name: string): boolean {
  const value = name.toLowerCase();
  const pattern = rulePattern.toLowerCase();
  const [first = "", ...rest] = pattern.split("*");
  const last = rest.pop();
  if (last === undefined) return pattern === value;
  if (!value.startsWith(first)) return false;
  let from = first.length;
  for (const segment of rest) {
    const at = value.indexOf(segment, from);
    if (at === -1) return false;
    from = at + segment.length;
  }
  return value.length - last.length >= from && value.endsWith(last);
}

/**
 * The patterns a tool's `__<tool>` part must match for this rule to cover it on a server whose name is
 * unknown but holds no `__`. A `*` in the rule's server part may also reach into the tool part.
 */
function claudeRuleToolPatterns(
  rule: string,
  otherServers: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (!rule.startsWith("mcp__")) {
    const wildcardAt = rule.indexOf("*");
    return wildcardAt !== -1 && "mcp__".startsWith(rule.slice(0, wildcardAt)) ? ["*"] : [];
  }
  const name = rule.slice("mcp__".length);
  const toolAt = name.indexOf("__");
  const server = toolAt === -1 ? name : name.slice(0, toolAt);
  const wildcardAt = server.lastIndexOf("*");
  if (wildcardAt === -1) {
    if (otherServers.has(server)) return [];
    // Under an alias, Claude also reads `mcp__alias__a` as covering the tool `a__b`.
    return toolAt === -1 ? ["*"] : [name.slice(toolAt), `${name.slice(toolAt)}__*`];
  }
  return [name.slice(wildcardAt), ...(toolAt === -1 ? [] : [name.slice(toolAt)])];
}

/**
 * Whether the rules may cover a tool of this server. Claude matches a tool's full name, then again under
 * server aliases Liverary can't list. An alias has no `__` and keeps the tool part, so a rule is ruled out only
 * by its tool part or by naming another listed server. A false match only refuses a card's call, or asks first.
 */
export function claudeRulesMayCoverMcpTool(input: {
  readonly rules: ReadonlyArray<ClaudePermissionRule>;
  readonly behaviors: ReadonlyArray<ClaudePermissionRule["behavior"]>;
  readonly statuses: ReadonlyArray<ClaudeMcpServerStatus>;
  readonly server: string;
}): (tool: string) => boolean {
  const prefix = claudeMcpToolPrefix(input.server);
  const config = input.statuses.find((status) => status.name === input.server)?.config;
  // Another server's name can equal an alias: this server's URL host (`mcp_example_com`), or one ending in a hash.
  const hostAlias =
    config !== undefined && "url" in config && URL.canParse(config.url)
      ? claudeMcpToolNamePart(new URL(config.url).hostname.replace(/\.$/, ""))
      : undefined;
  const otherServers = new Set(
    (config === undefined ? [] : input.statuses)
      .filter((status) => status.name !== input.server)
      .map((status) => claudeMcpToolPrefix(status.name).slice("mcp__".length, -"__".length))
      .filter((name) => name !== hostAlias && !/-[0-9a-f]{8,}$/.test(name)),
  );
  const rules = input.rules
    .filter((entry) => input.behaviors.includes(entry.behavior) && entry.notInEffect !== true)
    .map((entry) => entry.rule.split("(", 1)[0] ?? entry.rule)
    .map((name) => ({ name, toolPatterns: claudeRuleToolPatterns(name, otherServers) }));
  return (tool) => {
    const toolPart = `__${claudeMcpToolNamePart(tool)}`;
    const fullName = claudeMcpToolName(input.server, tool);
    return rules.some(
      ({ name, toolPatterns }) =>
        `${name}__` === prefix ||
        matchesClaudeWildcard(name, fullName) ||
        toolPatterns.some((pattern) => matchesClaudeWildcard(pattern, toolPart)),
    );
  };
}

/**
 * Claude reports `annotations` as `readOnly`/`destructive`/`openWorld`; apps expect MCP's `*Hint` names.
 * Card calls skip Claude's permission check, so `readOnlyHint`, which skips Liverary's prompt, needs readable
 * rules with no ask or deny rule that may cover the tool.
 */
export function claudeMcpToolForApps(
  tool: NonNullable<ClaudeMcpServerStatus["tools"]>[number],
  rulesMayCover: (tool: string) => boolean,
) {
  const annotations = tool.annotations ?? {};
  const readOnlyHint =
    annotations.readOnly !== true || !rulesMayCover(tool.name) ? annotations.readOnly : undefined;
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    // The CLI reports no input schemas; apps require one in `hostContext.toolInfo.tool`.
    inputSchema: { type: "object" },
    ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
    annotations: {
      ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
      ...(annotations.destructive === undefined
        ? {}
        : { destructiveHint: annotations.destructive }),
      ...(annotations.openWorld === undefined ? {} : { openWorldHint: annotations.openWorld }),
    },
  };
}

/** A model-turn MCP `tool_use_result` flattens text `content` to a string; app calls return MCP's raw `CallToolResult`. */
export function claudeMcpCallToolResult(
  value: unknown,
): ProviderAdapter.ProviderAdapterMcpCallToolResult {
  const record = Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
  const content = record === undefined ? value : record.content;
  return {
    content:
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
          ? content
          : [],
    ...(record?.structuredContent === undefined
      ? {}
      : { structuredContent: record.structuredContent }),
    ...(record?.isError === true ? { isError: true } : {}),
    ...(record?._meta === undefined ? {} : { _meta: record._meta }),
  };
}

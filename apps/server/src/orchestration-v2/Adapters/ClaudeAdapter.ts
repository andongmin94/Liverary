import { compactDynamicToolOutput } from "@liverary/shared/toolOutput";
import { makeProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
} from "@liverary/provider-core/server/promptSuggestion";
import { claudeTaskOutputRoot } from "./ClaudeTaskOutputTail.ts";
import { field, text } from "../unknownField.ts";
import { shouldPrepareBackgroundCompaction } from "../BackgroundCompaction.ts";
import { mergeWorkflowAgentMetadata, type WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
  type WorkflowAgentTranscriptCursor,
} from "../workflowAgentTranscript.ts";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  failedClaudeWorkflowAttempts,
  hasClaudeWorkflowSnapshot,
  mergeClaudeWorkflowProgress,
  parseClaudeWorkflowRunHandles,
} from "./claudeWorkflowProgress.ts";
import {
  createClaudeAutoMemoryRestoreCollector,
  isUnchangedSinceRemovedWrite,
} from "./claudeAutoMemoryRollback.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  claudeCompactionCutPoint,
  claudeCopyOf,
  claudeCursorInTranscript,
  claudeTranscriptLines,
  claudeTranscriptReader,
  type ClaudeTranscriptReadOptions,
  claudePreparedCompactionTail,
  detachClaudeCompactionTask,
  isUnusedClaudeCompaction,
} from "./claudePreparedCompaction.ts";
import { pastedUrl } from "@liverary/shared/oauthCallback";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  claudeReportedContextWindow,
  claudeReportedContextWindows,
  normalizeClaudeTurnTokenUsage,
  type ClaudeLedgerUsage,
  type ClaudeModelLedger,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import {
  mcpElicitationOffersSessionApproval,
  toMcpElicitationResponse,
} from "../../provider/CodexMcpElicitation.ts";
import {
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type ForkSessionOptions,
  type HookCallback,
  type McpServerStatus as ClaudeMcpServerStatus,
  resolveSettings as resolveClaudeSettings,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Settings as ClaudeSdkSettings,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKUserMessage,
  type SessionCronSummary,
} from "@anthropic-ai/claude-agent-sdk";
import type { AskUserQuestionInput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import * as NodeUtil from "node:util";
import { parseCliArgs } from "@liverary/shared/cliArgs";
import {
  claudeMcpToolName,
  claudeMcpToolNamePart,
  claudeMcpToolPrefix,
  MCP_APP_OUTPUT_KEY,
  mcpAppToolResourceUri,
} from "@liverary/shared/mcpApp";
import * as HostProcess from "@liverary/shared/HostProcess";
import { applyClaudePromptEffortPrefix } from "@liverary/shared/model";
import { compareSemverVersions, parseSemver } from "@liverary/shared/semver";
import {
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@liverary/shared/claudeCompaction";
import type { MessageId, ProviderThreadId, RunId, ThreadId } from "@liverary/contracts/baseSchemas";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import {
  isCompactionCommandMessage,
  OrchestrationV2ProviderGoal,
  isDelegatedAppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2Subagent,
  type OrchestrationV2AppThread,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2WorkflowRunHandles,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@liverary/contracts/provider";
import type { ProviderInstanceId } from "@liverary/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderUserInputAnswers,
} from "@liverary/contracts/providerPolicy";
import { ClaudeSettings, resolveIdleCompaction } from "@liverary/contracts/settings";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- This synchronous Node callback uses the native crypto API.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import { directoryCandidateNames } from "@liverary/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { snapshotMcpApp } from "../../mcpApps/McpAppSnapshot.ts";
import {
  claudeProgramReader,
  claudeProgramWasReplaced,
  resolveClaudeSdkExecutablePath,
} from "../../provider/Drivers/ClaudeExecutable.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import {
  hasClaudeInChromeExtension,
  readClaudeInChromeDefaultEnabled,
} from "../../provider/Drivers/ClaudeChrome.ts";
import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "../../provider/Drivers/ClaudeSkillDispatch.ts";
import {
  claudeLaunchArgParseOptions,
  customClaudeApiEndpointHost,
  discoverClaudeSkills,
  readClaudeLaunchArgSettings,
  readClaudeSettingsEnv,
} from "../../provider/Drivers/ClaudeSkills.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { expandHomePath } from "@liverary/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@liverary/provider-core/server/snapshotProbe";
import {
  claudeSignedOutMessage,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
} from "../../provider/Drivers/ClaudeHome.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogContextWindowTokens,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  resolveClaudeModelSlug,
  resolveClaudeReportedModelSlug,
  scopeClaudeModelCatalog,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  claudeRateLimitEventToUpdate,
  type ClaudeScopedLimitNames,
} from "../../provider/claudeUsageLimits.ts";
import type { ManagedServerProvider } from "@liverary/provider-core/server/snapshot";
import {
  mcpToolPresentation,
  STREAMED_TOOL_JSON_SCAN_LIMIT,
  extractStreamedToolField,
  normalizeMcpText,
} from "@liverary/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@liverary/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
} from "@liverary/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@liverary/provider-core/server/selectionTransition";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@liverary/provider-core/server/adapterDriver";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@liverary/provider-core/server/notification";
import * as ProviderContinuationRequests from "@liverary/provider-core/server/ProviderContinuationRequests";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@liverary/provider-core/server/subagentProjection";
import {
  CLAUDE_DEFAULT_INSTANCE_ID,
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerError,
  ClaudeProviderCapabilities,
  type ClaudeAgentSdkQueryOptions,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
  type ClaudePermissionRule,
  CLAUDE_LIVERARY_MCP_SERVER,
} from "./ClaudeAdapterSupport.ts";
import {
  resolveClaudeModeAvailability,
  type ClaudeBypassAvailability,
} from "./ClaudeModeAvailability.ts";
import { makeClaudeAssistantStream } from "./claudeAssistantStream.ts";
import { makeClaudeRuntimeRequests } from "./claudeRuntimeRequests.ts";
import {
  makeClaudeToolCalls,
  type ActiveClaudeToolCall,
  type ClaudeToolCallStart,
  type ClaudeToolPresentation,
  type ClaudeNativeToolInput,
  EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
  claudeNativeToolInputFromUnknown,
  claudeNativeToolInputFromRecord,
  firstStringInputField,
  inputRecordValue,
  providerRequestKindFromClaudeTool,
  summarizeClaudeToolRequest,
  claudeMcpPresentationName,
} from "./claudeToolCalls.ts";
import {
  type ClaudeTurnResultState,
  claudeRewrittenVersion,
  isClaudeAbortResult,
  providerFailureFromApiRetry,
  resolveClaudeTurnResult,
  terminalStatusFromResult,
} from "./claudeTurnResult.ts";
import {
  type ClaudeNativeToolOutput,
  claudeNativeToolOutputValue,
  claudeSubagentResultText,
  claudeToolResultSettlesSubagent,
  isClaudeToolResultError,
  toolNameFromClaudeToolResult,
  claudeToolResultBlocksFromUserMessage,
  claudeToolResultEntriesFromMessage,
  claudeToolNonExecutionKind,
} from "./claudeToolResults.ts";
import * as PtyAdapter from "@liverary/shared/PtyAdapter";
import { isListedThreadLineage } from "@liverary/contracts";
import {
  canAdoptClaudeDesktopSession,
  isClaudeDesktopSessionRunning,
  processStartedAtMs,
  hasClaudeDesktopHandoffTrust,
} from "../../project/ClaudeDesktopHistory.ts";
import { runClaudeDesktopCommand } from "../../provider/ClaudeDesktopExecutable.ts";
import { isProcessAlive } from "../../serverRuntimeState.ts";
import {
  exhaustedClaudeAttachmentBudget,
  type ClaudeAttachmentReservation,
  reserveClaudeAttachmentBudget,
} from "./claudeAttachmentBudget.ts";
import {
  isClaudePromptUuid,
  makeClaudeUserMessage,
  makeClaudeUserMessageWithAttachments,
  withClaudeAppContext,
  claudeRetainedBudget,
} from "./claudeUserMessage.ts";
import { makeClaudeContextUsage, type ClaudeContextUsageEvent } from "./claudeContextUsage.ts";
import {
  adoptProviderThread,
  makeClaudeSessionEvents,
  normalizeClaudeSessionTitle,
} from "./claudeSessionEvents.ts";
import { isClaudeScript } from "./claudeProcess.ts";
import {
  isClaudeConversationNotFound,
  claudeProcessExitFailure,
  type ClaudeHistoryMessage,
  claudeMessagesBeforeTrailingAborts,
  isClaudeConversationNotFoundResult,
} from "./ClaudeAgentSdkQueryRunner.ts";
import {
  CLAUDE_CODE_PRESET_TOOLS,
  canApplyClaudeSelectionLive,
  claudeLiveSelectionFlagSettings,
  claudeQueryEnvironment,
  makeClaudeQueryOptions,
  readClaudeAppendSystemPromptFile,
  claudeMcpQueryOverrides,
  sandboxPolicyKindForClaudeRuntimePolicy,
  permissionModeForClaudeRuntimePolicy,
  type ClaudeRuntimeQueryPolicy,
  claudeRuntimeQueryPolicyForRuntimePolicy,
  claudeSdkLaunchArgSettings,
  withThreadSkillSettings,
  claudeAutoModeUnavailableNotice,
  claudeEffectiveQueryPolicyKey,
} from "./claudeQueryOptions.ts";
import { decodeClaudeCompactSettings, makeClaudeTurnSettings } from "./claudeTurnSettings.ts";
import {
  claudeNotificationResult,
  decodeClaudeForkedSkillResult,
  type ClaudeTaskList,
  CLAUDE_TASK_TOOL_NAMES,
  adoptClaudeSessionTaskList,
  claudeTaskSteps,
  claudeTodoSteps,
  updateClaudeTaskList,
} from "./claudeTasks.ts";
import { claudeToolResultBlocksFromAssistantMessage } from "./claudeToolResults.ts";

export { CLAUDE_PROVIDER, CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL, CLAUDE_DEFAULT_INSTANCE_ID };

const encodeClaudeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const NEWLINE = new Uint8Array([0x0a]);

// Claude Code's notice when the organization restricts the picked model; the SDK types omit it.
const decodeClaudeModelRestriction = Schema.decodeUnknownOption(
  Schema.Struct({
    model_restriction: Schema.Struct({
      requested_model: Schema.String,
      effective_model: Schema.String,
    }),
  }),
);

// A message from another session that Claude Code parked or let expire; the SDK types omit it.
const ClaudePeerMessageHold = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("peer_message_hold"),
  hold_id: Schema.String,
  state: Schema.String,
  cause: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  from_name: Schema.optional(Schema.String),
});

const decodeClaudePeerMessageHold = Schema.decodeUnknownOption(ClaudePeerMessageHold);

function claudePeerMessageHoldNotice(hold: typeof ClaudePeerMessageHold.Type): string | undefined {
  const sender = hold.from_name?.trim() || hold.from?.trim() || "an unnamed sender";
  if (hold.state === "dropped" && hold.outcome === "expired") {
    return `Cross-session message from ${sender} expired before it was delivered.`;
  }
  // Without a cause the message only waits for room in the queue.
  if (hold.state !== "held" || hold.cause === undefined) return undefined;
  const held = `Cross-session message from ${sender} is held and has not been delivered`;
  switch (hold.cause) {
    case "mode-mismatch":
      return `${held}: the sender runs in a different permission mode.`;
    case "no-mode-asserted":
      return `${held}: the sender did not report its permission mode.`;
    case "explicit-setting":
    case "invalid-setting":
      return `${held}: Claude Code's crossSessionInbound setting holds these messages.`;
    default:
      return `${held}.`;
  }
}

const decodeDesktopAuth = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      loggedIn: Schema.Literal(true),
      authMethod: Schema.Literal("claude.ai"),
      apiProvider: Schema.Literal("firstParty"),
      subscriptionType: Schema.NonEmptyString,
    }),
  ),
);
const isSignedInClaudeDesktopAccount = (json: string) => Option.isSome(decodeDesktopAuth(json));
/** The query exited before the turn attached, so the prompt was never offered. */
// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";
// Claude Code flushes transcript writes every 100 ms, so a workflow member's
// reply can land after the progress frame that settles it. Its transcript
// stays the source of its answer this long after it settles.
const WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS = 500;
// A running subagent's transcript is read this often until its first reply;
// one that never appears is given up after the attempts.
const CLAUDE_SUBAGENT_TRANSCRIPT_POLL = "1 second";
const CLAUDE_SUBAGENT_TRANSCRIPT_LOCATE_ATTEMPTS = 10;
// Claude Code can take about three seconds to register a shell as a movable task.
const STEER_TOOL_GRACE_MS = 3_000;
const STEER_MOVE_RETRY_WINDOW = "15 seconds";
// How long a Stop waits for the CLI to exit before the user is offered Force stop.
const CLAUDE_STOP_CONFIRM_TIMEOUT_MS = 10_000;
// A wake turn waits at most this long for the CLI to apply a changed model selection.
const CLAUDE_LIVE_SELECTION_TIMEOUT_MS = 10_000;
const CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL = "1 second";

type ClaudeQueryStreamExit = Exit.Exit<void, ClaudeAgentSdkQueryRunnerError>;

export class ClaudeBackgroundWorkBlocksQueryReplacementError extends Schema.TaggedError<
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  { readonly brand: unique symbol }
>()("ClaudeBackgroundWorkBlocksQueryReplacementError", {}) {
  override get message(): string {
    return "Claude has background or scheduled work that this model or setting change would cancel. Wait for it to finish, or press Stop, then send the message again.";
  }
}

export class ClaudeDesktopSessionRunningError extends Schema.TaggedError<
  ClaudeDesktopSessionRunningError,
  { readonly brand: unique symbol }
>()("ClaudeDesktopSessionRunningError", {}) {
  override get message(): string {
    return "이 대화가 Claude 데스크톱에서 열려 있어 보내지 않았습니다. 여기서 보내면 Claude 데스크톱에 표시되지 않고, 그곳에서 이어 보내는 순간 대화가 두 갈래로 나뉩니다. Claude 데스크톱에서 이 대화를 보관하거나 앱을 종료한 뒤 다시 보내세요.";
  }
}

const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);

// Without these, tools carry no `_meta.ui` and a model-shaped result would reach the app.
const CLAUDE_MCP_APP_CAPABILITIES = [
  "mcp_tool_ui_meta_v1",
  "mcp_read_resource_v1",
  "mcp_call_result_not_for_model_v1",
] as const;
// Captured inline, unlike Codex's shared app-server: a slow read delays only this session's stream, and only this long.
const CLAUDE_MCP_APP_CAPTURE_TIMEOUT = "20 seconds";

function claudeSupportsMcpApps(capabilities: ReadonlySet<string>): boolean {
  return CLAUDE_MCP_APP_CAPABILITIES.every((capability) => capabilities.has(capability));
}

// Claude Code routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so either prefix is ambiguous.
function claudeMcpServerPrefixOverlaps(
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

function findClaudeMcpTool(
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
function withoutForgedMcpApp(output: ClaudeNativeToolOutput): ClaudeNativeToolOutput {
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
function claudeRulesMayCoverMcpTool(input: {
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
function claudeMcpToolForApps(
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
function claudeMcpCallToolResult(value: unknown): ProviderAdapter.ProviderAdapterMcpCallToolResult {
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

// Each folder checked alone costs an event loop turn, and there is one folder per checkout. A hung
// check holds a libuv worker, but these are all in the home Claude has to read to start at all.
const CLAUDE_PROJECT_SCAN_CONCURRENCY = 64;

// Claude usually names a project's folder after its cwd, but hashes long paths and resolves links,
// and a thread that moved left its files elsewhere. So the other folders still need a look.
function claudeProjectsOwnFirst(projects: ReadonlyArray<string>, cwd: string) {
  const ownProject = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return [
    projects.filter((project) => project === ownProject),
    projects.filter((project) => project !== ownProject),
  ];
}

// A complete emitted message resets the scan, so earlier lines cannot change the answer.
const CLAUDE_TRANSCRIPT_SMALL_TAIL_BYTES = 16 * 1024;
// A single transcript line can exceed 100 KB.
const CLAUDE_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
// A long terminal exchange pushes that message out of the tail; one wider read looks for it.
const CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES = 32 * 1024 * 1024;

/** Whether a live process missed messages a terminal `claude --resume` appended to its session.
 * Anchors on the last message the process emitted; Claude flushes the file after streaming, so
 * an emitted message can be missing from it. Lines with no anchor before them prove nothing:
 * they can all predate the process, so the answer is undefined. */
function claudeTranscriptHasUnseenMessages(
  lines: ReadonlyArray<string>,
  emittedUuids: ReadonlySet<string>,
): boolean | undefined {
  let anchored = false;
  let unseen: Array<ClaudeHistoryMessage> = [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const uuid = field(entry, "uuid");
    if (typeof uuid !== "string" || !isClaudeTranscriptConversationLine(entry)) continue;
    if (emittedUuids.has(uuid)) {
      anchored = true;
      unseen = [];
      continue;
    }
    if (
      field(entry, "isSidechain") === true ||
      field(entry, "isMeta") === true ||
      field(entry, "isCompactSummary") === true
    ) {
      continue;
    }
    unseen.push({ type: entry.type, uuid, message: { content: entry.message.content } });
  }
  return anchored ? claudeMessagesBeforeTrailingAborts(unseen) > 0 : undefined;
}

const CLAUDE_SLEEP_LITERAL = String.raw`\.?\d[\w.]*`;
const CLAUDE_SLEEP_DURATION = String.raw`(?:${CLAUDE_SLEEP_LITERAL}|\$\(\([\d\s+*/%-]+\)\)|\$\{\w+(?::?[-=]\d[\w.]*)?\}|\$\w+)`;
const CLAUDE_SLEEP_OPERAND = String.raw`(?:${CLAUDE_SLEEP_DURATION}|"${CLAUDE_SLEEP_DURATION}"|'${CLAUDE_SLEEP_LITERAL}')`;
// GNU sleep sums several durations (`sleep 1m 30s`).
const CLAUDE_SLEEP_TIMER_START = new RegExp(
  String.raw`^[ \t\n]*sleep(?:[ \t]+${CLAUDE_SLEEP_OPERAND})+[ \t]*(?:$|;|&&|\n)`,
);
// Bash separates words only with spaces and tabs, so `\s` would read `true\rnpm` as `true`.
const CLAUDE_SLEEP_TIMER_REPORT = /^[ \t]*(?:$|(?:date|echo|printf|true|:)(?:[ \t]|$))/;

// A background command that only sleeps for a finite time, then at most prints the time or a
// note, is a timer the agent set to check back, which Claude wakes it for when it ends. Any other
// step (`sleep 5 && npm run dev`) may never end, so that command is not a timer.
function isClaudeSleepTimer(command: string | undefined): boolean {
  const start = command === undefined ? null : CLAUDE_SLEEP_TIMER_START.exec(command);
  if (command === undefined || start === null) return false;
  const steps = splitClaudeSleepTimerSteps(command.slice(start[0].length));
  return steps !== undefined && steps.every((step) => CLAUDE_SLEEP_TIMER_REPORT.test(step));
}

// Splits at unquoted `;`, `&&` and newlines. Gives up on anything a report never needs that could
// run or hide another command: pipes, `||`, a lone `&`, subshells, heredocs, substitutions, `${…}`,
// `$'…'`, comments, and unbalanced quotes or escapes.
function splitClaudeSleepTimerSteps(tail: string): string[] | undefined {
  const steps: string[] = [];
  let step = "";
  let quote: string | undefined;
  for (let index = 0; index < tail.length; index++) {
    const char = tail[index] ?? "";
    const next = tail[index + 1] ?? "";
    if (quote === "'") {
      if (char === "'") quote = undefined;
      step += char;
      continue;
    }
    if (char === "\\") {
      if (next === "") return undefined;
      step += char + next;
      index++;
      continue;
    }
    if (char === "`" || (char === "$" && "({'\"".includes(next) && next !== "")) return undefined;
    if (quote === '"') {
      if (char === '"') quote = undefined;
      step += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ";" || char === "\n" || (char === "&" && next === "&")) {
      steps.push(step);
      step = "";
      if (char === "&") index++;
      continue;
    } else if (char === "&" ? next !== ">" && tail[index - 1] !== ">" : "|()<#".includes(char)) {
      return undefined;
    }
    step += char;
  }
  if (quote !== undefined) return undefined;
  steps.push(step);
  return steps;
}

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: ClaudeProviderCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function textFromClaudeContent(content: SDKAssistantMessage["message"]["content"]): string {
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

// In SDK mode, /goal appears only in transcripts: command output names it and Stop hooks report unmet checks.
const CLAUDE_GOAL_SET_PREFIX = "Goal set: ";
const CLAUDE_GOAL_ACTIVE = /^Goal active: ([\s\S]+?) \((?:not yet evaluated|(\d+) turns?)\)/u;

function nextClaudeGoal(
  current: OrchestrationV2ProviderGoal | null,
  message: SDKMessage,
  now: DateTime.Utc,
): OrchestrationV2ProviderGoal | null | undefined {
  // The CLI drops a goal on a context-limit, auth, or billing failure and reports it only here.
  if (
    message.type === "system" &&
    message.subtype === "informational" &&
    message.content.startsWith("Goal cleared after an unrecoverable error (")
  ) {
    return null;
  }
  if (message.type === "assistant") {
    if (message.parent_tool_use_id !== null || message.message.model !== "<synthetic>") {
      return undefined;
    }
    const text = textFromClaudeContent(message.message.content).trim();
    if (text.startsWith(CLAUDE_GOAL_SET_PREFIX)) {
      const objective = text.slice(CLAUDE_GOAL_SET_PREFIX.length).trim();
      return objective.length === 0
        ? undefined
        : { objective, status: "active", startedAt: DateTime.formatIso(now), checks: 0 };
    }
    if (text.startsWith("Goal cleared: ") || text.startsWith("No goal set")) return null;
    const active = CLAUDE_GOAL_ACTIVE.exec(text);
    if (active?.[1] === undefined) return undefined;
    return {
      ...(current?.objective === active[1] ? current : {}),
      objective: active[1],
      status: "active",
      checks: Number(active[2] ?? 0),
    };
  }
  if (current === null) return undefined;
  const prefix = `[${current.objective}]: `;
  const feedback = claudeStopHookFeedback(message);
  if (feedback === undefined || !feedback.startsWith(prefix)) return undefined;
  return {
    ...current,
    status: "active",
    checks: (current.checks ?? 0) + 1,
    lastCheck: feedback.slice(prefix.length).trim(),
  };
}

/** What a blocking Stop hook told Claude when it continued the root turn, or undefined. */
function claudeStopHookFeedback(message: SDKMessage): string | undefined {
  if (
    message.type !== "user" ||
    message.parent_tool_use_id !== null ||
    message.isSynthetic !== true
  ) {
    return undefined;
  }
  const prefix = "Stop hook feedback:\n";
  const content = message.message.content;
  const text =
    typeof content === "string"
      ? content
      : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  return text.startsWith(prefix) ? text.slice(prefix.length) : undefined;
}

/** The CLI confirms a goal change as a synthetic reply; the goal row shows that change instead. */
function isClaudeGoalAcknowledgement(message: SDKMessage): boolean {
  if (
    message.type !== "assistant" ||
    message.parent_tool_use_id !== null ||
    message.message.model !== "<synthetic>"
  ) {
    return false;
  }
  const text = textFromClaudeContent(message.message.content).trim();
  return text.startsWith(CLAUDE_GOAL_SET_PREFIX) || text.startsWith("Goal cleared: ");
}

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

function normalizeClaudeResultText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function assistantTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "assistant") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: textFromClaudeContent(message.message.content),
  };
}

function resultTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "result" || message.subtype !== "success") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: message.result,
  };
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly forkedFrom?: NonNullable<OrchestrationV2ProviderThread["forkedFrom"]>;
  readonly nativeMetadata?: NonNullable<OrchestrationV2ProviderThread["nativeMetadata"]>;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CLAUDE_PROVIDER,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CLAUDE_PROVIDER,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    ...(input.nativeMetadata === undefined ? {} : { nativeMetadata: input.nativeMetadata }),
    createdAt: input.now,
    updatedAt: input.now,
  };
}

const decodeClaudeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

const isClaudeConversationLine = (line: string): boolean =>
  Option.match(decodeClaudeTranscriptLine(line), {
    onNone: () => false,
    onSome: (entry) => entry.type === "user" || entry.type === "assistant",
  });

const getNativeThreadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId === undefined || nativeThreadId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} is missing a native Claude session id.`,
    });
  }
  return nativeThreadId;
});

const isSyntheticClaudeTurnId = (nativeTurnId: string): boolean => nativeTurnId.startsWith("turn:");

const claudeTurnCursor = (turn: OrchestrationV2ProviderTurn): string | null => {
  const ref = turn.nativeTurnRef;
  return ref !== null &&
    ref.driver === CLAUDE_PROVIDER &&
    ref.nativeId !== null &&
    !isSyntheticClaudeTurnId(ref.nativeId)
    ? ref.nativeId
    : null;
};

const isTerminalProviderTurn = (turn: OrchestrationV2ProviderTurn): boolean =>
  turn.status === "completed" ||
  turn.status === "interrupted" ||
  turn.status === "failed" ||
  turn.status === "cancelled";

const getNativeConversationHeadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeHeadRef = providerThread.nativeConversationHeadRef;
  if (nativeHeadRef === null) {
    return undefined;
  }
  if (nativeHeadRef.driver !== CLAUDE_PROVIDER) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a non-Claude native conversation head reference.`,
    });
  }
  if (nativeHeadRef.nativeId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a Claude native conversation head reference without a native id.`,
    });
  }
  return nativeHeadRef.nativeId;
});

// A compaction command can be omitted without dropping a retained user prompt.
const claudeCursorBeforeCompaction = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  compactionTurn: OrchestrationV2ProviderTurn,
  message: ProviderAdapter.ProviderAdapterForkThreadInput["message"],
): string | null => {
  if (message === undefined || !isCompactionCommandMessage(message)) return null;
  const earlierTurn = turns
    .filter((turn) => turn.ordinal < compactionTurn.ordinal)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .at(-1);
  return earlierTurn === undefined ? null : claudeTurnCursor(earlierTurn);
};

const resolveClaudeForkUpToMessageId = Effect.fn("ClaudeAdapter.resolveForkUpToMessageId")(
  function* (input: ProviderAdapter.ProviderAdapterForkThreadInput) {
    if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
      return undefined;
    }

    const sourceTurns = input.sourceProviderTurns
      .filter((turn) => turn.providerThreadId === input.sourceProviderThread.id)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    const boundaryIndex = sourceTurns.findIndex((turn) => turn.id === input.providerTurnId);
    if (boundaryIndex < 0) {
      return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.sourceProviderThread.id,
        cause: `Cannot fork Claude thread from provider turn ${input.providerTurnId}: source turn was not found in provider thread ${input.sourceProviderThread.id}.`,
      });
    }

    const boundary = sourceTurns[boundaryIndex]!;
    const boundaryNativeId = boundary.nativeTurnRef?.nativeId;
    if (
      boundaryNativeId !== undefined &&
      boundaryNativeId !== null &&
      !isSyntheticClaudeTurnId(boundaryNativeId)
    ) {
      return boundaryNativeId;
    }

    // The head only marks this boundary when no later turn, finished or still running, wrote after it.
    if (sourceTurns.length === boundaryIndex + 1) {
      // Rollback pins the head but leaves the rolled-back turns in Claude's transcript.
      return yield* getNativeConversationHeadId(input.sourceProviderThread);
    }

    // Only buffered wakes use source "provider". Deliveries that send a prompt use "server".
    // If a restart prompt absorbs the wake, it settles without its own result or token counts.
    const usage = boundary.turnTokenUsage;
    const previous = sourceTurns[boundaryIndex - 1];
    if (
      previous !== undefined &&
      boundaryNativeId != null &&
      boundary.status === "completed" &&
      input.message?.createdBy === "agent" &&
      input.message.creationSource === "provider" &&
      usage !== undefined &&
      !usage.hasSubagents &&
      usage.models === undefined &&
      !usage.localCommand &&
      (usage.usageStatus === "unavailable" ||
        (usage.usageStatus === "complete" && usage.inputTokens === 0 && usage.outputTokens === 0))
    ) {
      const cursor = claudeTurnCursor(previous);
      // A result-only reply can have zero usage and no assistant snapshot.
      if (
        cursor !== null &&
        input.sourceRunHasAssistantMessage !== undefined &&
        !(yield* input.sourceRunHasAssistantMessage)
      ) {
        return cursor;
      }
    }

    const compactionCursor = claudeCursorBeforeCompaction(sourceTurns, boundary, input.message);
    if (compactionCursor !== null) {
      return compactionCursor;
    }

    return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
      driver: CLAUDE_PROVIDER,
      providerThreadId: input.sourceProviderThread.id,
      cause: `Cannot fork Claude thread from prior provider turn ${input.providerTurnId}: no SDK assistant message cursor was recorded for that turn.`,
    });
  },
);

const resolveClaudeRollbackResumeSessionAt = Effect.fn(
  "ClaudeAdapter.resolveRollbackResumeSessionAt",
)(function* (input: ProviderAdapter.ProviderAdapterRollbackThreadInput) {
  switch (input.target.type) {
    case "thread_start":
      return input.providerThread.nativeMetadata?.forkHeadMessageId ?? null;
    case "provider_turn": {
      const target = input.target;
      if (target.providerTurn.providerThreadId !== input.providerThread.id) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CLAUDE_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: target turn belongs to provider thread ${target.providerTurn.providerThreadId}.`,
        });
      }

      const cursor = claudeTurnCursor(target.providerTurn);
      if (cursor !== null) {
        return cursor;
      }

      const providerTurnsAfterTarget = input.providerThreadTurns.filter(
        (turn) => turn.ordinal > target.providerTurn.ordinal && isTerminalProviderTurn(turn),
      );
      if (providerTurnsAfterTarget.length === 0) {
        return null;
      }

      const compactionCursor = claudeCursorBeforeCompaction(
        input.providerThreadTurns,
        target.providerTurn,
        target.message,
      );
      if (compactionCursor !== null) {
        return compactionCursor;
      }

      return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.providerThread.id,
        cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: no SDK assistant message cursor was recorded for that turn.`,
      });
    }
  }
});

const joinFallbackText = (earlier: string, current: string) =>
  earlier.length === 0 ? current : current.length === 0 ? earlier : `${earlier}\n\n${current}`;

type ClaudeAssistantContentBlock = SDKAssistantMessage["message"]["content"][number];
type ClaudeToolUseContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
  }
>;

const CLAUDE_FAST_MODE_OFF_REASONS: Partial<Record<string, string>> = {
  free: "it needs a paid Claude plan",
  preference: "your organization turned it off",
  extra_usage_disabled: "it needs usage credits, which are off for this account",
  network_error: "Claude Code could not check whether it is available",
  not_first_party: "this API provider does not offer it",
  disabled_by_env: "CLAUDE_CODE_DISABLE_FAST_MODE is set",
  model_not_allowed: "this model cannot use it",
};

function requiresClaudeApproval(context: ActiveClaudeTurnContext): boolean {
  // CLI-forwarded requests need a person's decision even under bypass (ask rules,
  // safety checks, or settings fallback). Do not wait for queued init/status updates.
  const policy = context.queryPolicy;
  return policy.installPermissionCallback || policy.permissionMode === "bypassPermissions";
}

// background_tasks_changed can include subagents already counted by their lifecycle.
const CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS: ReadonlyMap<
  string,
  Exclude<OrchestrationV2PendingBackgroundTask["kind"], "subagent">
> = new Map([
  ["local_bash", "command"],
  ["mcp_task", "background_task"],
]);

// Claude Code 2.1.292 defers its goal Stop hook for these subagent types.
// local_bash tasks defer it through the opaque-task roster.
const CLAUDE_GOAL_DEFERRING_TASK_TYPES: ReadonlySet<string> = new Set([
  "local_agent",
  "remote_agent",
  "in_process_teammate",
  "local_workflow",
]);

// In the opaque-task roster only an mcp_task is a background_task, and Claude Code 2.1.355 runs its
// goal check while one is still going.
function defersClaudeGoalCheck(task: OrchestrationV2PendingBackgroundTask): boolean {
  return task.kind !== "background_task";
}

function isClaudeOpaqueBackgroundTaskType(taskType: string | null | undefined): boolean {
  return typeof taskType === "string" && CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.has(taskType);
}

function claudePendingBackgroundTask(input: {
  readonly taskId: string;
  readonly taskType: string | null;
  // Only the launching Monitor tool distinguishes a local_bash Monitor from background Bash.
  readonly startedByMonitor: boolean;
  readonly description: string | undefined;
  // Undeclared SDK field: the subagent whose own background work this is.
  readonly parentTaskId: unknown;
  readonly toolUseId: string | undefined;
}): OrchestrationV2PendingBackgroundTask {
  return {
    taskId: input.taskId,
    kind: input.startedByMonitor
      ? "monitor"
      : ((input.taskType === null
          ? undefined
          : CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.get(input.taskType)) ?? "background_task"),
    ...(input.description !== undefined && input.description.trim().length > 0
      ? { description: input.description }
      : {}),
    ...(typeof input.parentTaskId === "string" && input.parentTaskId.trim().length > 0
      ? { parentTaskId: input.parentTaskId }
      : {}),
    ...(input.toolUseId === undefined ? {} : { nativeItemId: input.toolUseId }),
  };
}

function claudeTaskTypeFromSdkMessage(message: SDKMessage): string | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const taskType = Reflect.get(message, "task_type");
  return typeof taskType === "string" ? taskType : null;
}

function isClaudeNonSubagentTask(message: SDKMessage): boolean {
  return isClaudeOpaqueBackgroundTaskType(claudeTaskTypeFromSdkMessage(message));
}

// A `context: fork` skill's task_started names no tool call; its frames use this parent id instead.
function claudeForkedSkillToolUseId(
  message: Extract<SDKMessage, { readonly type: "system"; readonly subtype: "task_started" }>,
): string | undefined {
  const skill = message.description.trim();
  return message.tool_use_id === undefined &&
    message.task_type === "local_agent" &&
    (message.spawn_depth ?? 1) <= 1 &&
    skill.length > 1 &&
    skill.startsWith("/")
    ? `forked-command-${skill.slice(1)}`
    : undefined;
}

function isClaudeBackgroundTasksChangedMessage(message: SDKMessage): boolean {
  return message.type === "system" && (message.subtype as string) === "background_tasks_changed";
}

function isClaudeTurnStartMessage(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

function isClaudeRootTurnFrame(message: SDKMessage): boolean {
  return (
    isClaudeTurnStartMessage(message) ||
    ((message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
      message.parent_tool_use_id == null)
  );
}

// One stable id per native thread: a new ScheduleWakeup replaces the pending one.
const CLAUDE_SCHEDULED_WAKEUP_TASK: OrchestrationV2PendingBackgroundTask = {
  taskId: "claude-scheduled-wakeup",
  kind: "background_task",
  description: "Scheduled wakeup",
};

// A command, not a background_task: the job is listed and stoppable without holding the thread
// Working between runs.
const claudeSessionCronTask = (cron: SessionCronSummary): OrchestrationV2PendingBackgroundTask => ({
  taskId: `claude-session-cron:${cron.id}`,
  kind: "command",
  description: `Scheduled job (${cron.schedule})`,
});

// Claude Code jitters one-shot wakeups early but never before the requested time, which is at
// most 60 s before the minute-rounded scheduledFor it reports; the rest is slack.
const CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS = 120_000;

// The CLI answers a control request such as setModel with a replayed local-command user frame.
// It belongs to no turn, so on an idle session it is not the start of a wake.
function isClaudeLocalCommandEcho(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || !message.isReplay) return false;
  const content = message.message.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

function claudePendingBackgroundTasksFromRoster(
  roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
  awaitedTaskIds: ReadonlySet<string>,
  userActionTaskIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return Array.from(roster.values(), (task) =>
    !awaitedTaskIds.has(task.taskId)
      ? task
      : {
          ...task,
          awaited: true as const,
          ...(userActionTaskIds.has(task.taskId) ? { needsUserAction: true as const } : {}),
        },
  );
}

function parseClaudeBackgroundTaskEntry(
  entry: unknown,
  monitorTasks: ReadonlyMap<string, unknown>,
  toolUseIds: ReadonlyMap<string, string>,
): OrchestrationV2PendingBackgroundTask | null {
  if (entry === null || typeof entry !== "object") {
    return null;
  }
  const taskId = Reflect.get(entry, "task_id");
  if (typeof taskId !== "string" || taskId.length === 0) {
    return null;
  }
  const rawTaskType = Reflect.get(entry, "task_type");
  const taskType = typeof rawTaskType === "string" ? rawTaskType : null;
  if (!isClaudeOpaqueBackgroundTaskType(taskType)) {
    return null;
  }
  const description = Reflect.get(entry, "description");
  return claudePendingBackgroundTask({
    taskId,
    taskType,
    startedByMonitor: monitorTasks.has(taskId),
    description: typeof description === "string" ? description : undefined,
    parentTaskId: Reflect.get(entry, "parent_task_id"),
    toolUseId: toolUseIds.get(taskId),
  });
}

function claudeSettledSubagentToolUseIds(messages: ReadonlyArray<SDKMessage>): ReadonlySet<string> {
  return new Set(
    messages.flatMap((entry) =>
      entry.type === "user" && entry.parent_tool_use_id == null
        ? claudeToolResultEntriesFromMessage(entry).flatMap(({ toolResult, output }) =>
            claudeToolResultSettlesSubagent(toolResult, output) ? [toolResult.tool_use_id] : [],
          )
        : [],
    ),
  );
}

function claudeWakeBufferDetail(messages: ReadonlyArray<SDKMessage>): string | null {
  return (
    messages
      .flatMap((entry) =>
        entry.type === "system" &&
        entry.subtype === "task_notification" &&
        typeof entry.summary === "string" &&
        entry.summary.length > 0
          ? [entry.summary]
          : [],
      )
      .at(-1) ?? null
  );
}

function isClaudeToolUseContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeToolUseContentBlock {
  return (
    "id" in part &&
    typeof part.id === "string" &&
    "name" in part &&
    typeof part.name === "string" &&
    "input" in part
  );
}

function claudeToolUseBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolUseContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeToolUseContentBlock);
}

function claudeToolPresentationsFromAssistantMessage(
  message: SDKMessage,
): ReadonlyMap<string, ClaudeToolPresentation> {
  const presentations = new Map<string, ClaudeToolPresentation>();
  const meta = message.type === "assistant" ? Reflect.get(message, "tool_use_meta") : undefined;
  if (!Array.isArray(meta)) return presentations;
  const toolNames = new Map(
    claudeToolUseBlocksFromAssistantMessage(message).map((tool) => [
      tool.id,
      claudeMcpPresentationName(tool.name),
    ]),
  );
  for (const entry of meta) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = normalizeMcpText(Reflect.get(entry, "id"), 512);
    if (id === undefined) continue;
    presentations.set(
      id,
      mcpToolPresentation({
        toolName: toolNames.get(id),
        title: Reflect.get(entry, "display_name"),
        serverDisplayName: Reflect.get(entry, "server_display_name"),
        iconUrl: Reflect.get(entry, "icon_url"),
      }),
    );
  }
  return presentations;
}

function parentToolUseIdFromSdkMessage(message: SDKMessage): string | null {
  return message.type === "assistant" || message.type === "user"
    ? message.parent_tool_use_id
    : null;
}

const CLAUDE_NO_STANDING_GRANT_OPTIONS = [
  { decision: "decline", label: "Decline", labelSource: "app" },
  { decision: "accept", label: "Approve", labelSource: "app" },
] satisfies ReadonlyArray<ProviderApprovalOption>;

export function claudeApprovalPresentation(input: {
  readonly permissionMode: PermissionMode;
  readonly prompt: string;
  readonly callbackOptions: Pick<
    Parameters<CanUseTool>[2],
    "decisionReason" | "matchedAskRule" | "suppressAlwaysAllowRule"
  >;
}): {
  readonly reason?: string;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
} {
  // The reason can carry terminal escapes from the CLI's own prompt renderer.
  const reason = NodeUtil.stripVTControlCharacters(
    input.callbackOptions.decisionReason ?? "",
  ).trim();
  // Bypass auto-allows everything it can, so any ask that still reaches the
  // callback is one bypass refused. The SDK drops the CLI's decision_reason_type,
  // leaving the matched ask rule as the only way to tell the two causes apart.
  const fullAccessOverride: ProviderApprovalFullAccessOverride | undefined =
    input.permissionMode !== "bypassPermissions"
      ? undefined
      : input.callbackOptions.matchedAskRule === undefined
        ? "provider_check"
        : "ask_rule";
  return {
    ...(reason === "" || reason === input.prompt ? {} : { reason }),
    ...(fullAccessOverride === undefined ? {} : { fullAccessOverride }),
    ...(input.callbackOptions.suppressAlwaysAllowRule === true
      ? { options: CLAUDE_NO_STANDING_GRANT_OPTIONS }
      : {}),
  };
}

export function permissionResultFromDecision(input: {
  readonly toolName: string;
  readonly decision: ProviderApprovalDecision;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly suggestions?: Parameters<CanUseTool>[2]["suggestions"];
  readonly feedback?: string;
  /** Under an administrator's ceiling, Liverary's mode is the only one; Claude cannot switch it. */
  readonly managedCeiling?: boolean;
}): PermissionResult {
  if (input.decision === "accept" || input.decision === "acceptForSession") {
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification:
        input.decision === "acceptForSession" ? "user_permanent" : "user_temporary",
      ...(input.decision === "acceptForSession"
        ? {
            updatedPermissions: toSessionPermissionUpdates(
              input.toolName,
              input.managedCeiling === true
                ? input.suggestions?.filter((suggestion) => suggestion.type !== "setMode")
                : input.suggestions,
            ),
          }
        : {}),
    };
  }

  const feedback = input.feedback?.trim();
  return {
    behavior: "deny",
    message: feedback
      ? `The user declined this tool call and said:\n${feedback}`
      : input.decision === "cancel"
        ? "User cancelled tool execution."
        : "User declined tool execution.",
    toolUseID: input.toolUseID,
    decisionClassification: "user_reject",
    ...(input.decision === "cancel" ? { interrupt: true } : {}),
  };
}

function toSessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> {
  const updates = (suggestions ?? []).map((suggestion): PermissionUpdate => ({
    ...suggestion,
    destination: "session",
  }));
  if (updates.length > 0) {
    return updates;
  }
  return [
    {
      type: "addRules",
      rules: [{ toolName }],
      behavior: "allow",
      destination: "session",
    },
  ];
}

const awaitAbort = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    const abort = () => resume(Effect.void);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });

// MCP servers such as Computer Use ask on every call and expect the client to
// remember a session grant, as Codex does. The CLI drops a reply's `_meta.persist`.
const CLAUDE_MCP_ELICITATION_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel", labelSource: "app" },
  { decision: "decline", label: "Decline", labelSource: "app" },
  { decision: "acceptForSession", label: "Always allow this session", labelSource: "app" },
  { decision: "accept", label: "Approve", labelSource: "app" },
];

type ClaudeMcpElicitationContent = NonNullable<ElicitationResult["content"]>;

const isClaudeMcpElicitationValue = (
  value: unknown,
): value is ClaudeMcpElicitationContent[string] =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean" ||
  (Array.isArray(value) && value.every((item) => typeof item === "string"));

const withoutSchemaDefaults = (schema: Record<string, unknown>): Record<string, unknown> => {
  const properties = schema.properties;
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    return schema;
  }
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, field]) => [
        key,
        typeof field === "object" && field !== null
          ? Object.fromEntries(Object.entries(field).filter(([name]) => name !== "default"))
          : field,
      ]),
    ),
  };
};

// The card collects consent only; schema defaults must never grant unseen permissions.
export function claudeMcpElicitationAcceptance(
  request: ElicitationRequest,
): ElicitationResult | undefined {
  if (request.mode === "url" || request.requestedSchema === undefined) return undefined;
  const response = toMcpElicitationResponse(
    { mode: "form", requestedSchema: withoutSchemaDefaults(request.requestedSchema) },
    "accept",
  );
  // The helper leaves content out when the schema is not a form it can read.
  const filled = response.content;
  if (
    response.action !== "accept" ||
    typeof filled !== "object" ||
    filled === null ||
    Array.isArray(filled)
  ) {
    return undefined;
  }
  const content: ClaudeMcpElicitationContent = {};
  for (const [key, value] of Object.entries(filled)) {
    if (!isClaudeMcpElicitationValue(value)) return undefined;
    content[key] = value;
  }
  return { action: "accept", content };
}

function isClaudeProviderContinuationTurn(
  input: ProviderAdapter.ProviderAdapterTurnInput,
): boolean {
  return input.message.createdBy === "agent" && input.message.creationSource === "provider";
}

function isClaudePromptEchoGatedFrame(message: SDKMessage): boolean {
  switch (message.type) {
    case "assistant":
    case "stream_event":
    case "user":
      return message.parent_tool_use_id === null;
    case "result":
      return true;
    default:
      return false;
  }
}

function claudeFrameToolUseIds(message: SDKMessage): ReadonlyArray<string> {
  const ids: Array<string> = [];
  const parent = Reflect.get(message, "parent_tool_use_id");
  if (typeof parent === "string") {
    ids.push(parent);
  }
  if (message.type === "system") {
    const toolUseId = Reflect.get(message, "tool_use_id");
    if (typeof toolUseId === "string") {
      ids.push(toolUseId);
    }
  }
  return ids;
}

function claudeEchoedPromptUuids(message: SDKMessage): ReadonlyArray<string> {
  const uuids = Reflect.get(message, "user_message_uuids");
  if (Array.isArray(uuids)) {
    return uuids.filter((uuid): uuid is string => typeof uuid === "string");
  }
  const uuid = Reflect.get(message, "user_message_uuid");
  return typeof uuid === "string" ? [uuid] : [];
}

function claudePromptLifecycle(
  message: SDKMessage,
): { readonly uuid: string; readonly state: string } | null {
  const type: unknown = Reflect.get(message, "type");
  if (type !== "command_lifecycle") return null;
  const uuid: unknown = Reflect.get(message, "command_uuid");
  const state: unknown = Reflect.get(message, "state");
  return typeof uuid === "string" && typeof state === "string" ? { uuid, state } : null;
}

// Without an echo, non-human origin proves a foreign turn only on CLIs known to echo prompts.
function isClaudeResultForOtherTurn(input: {
  readonly message: SDKResultMessage;
  readonly promptUuid: string;
  readonly steerUuids: ReadonlySet<string>;
  readonly promptEchoMode: ClaudeLiveQueryContext["promptEchoMode"];
}): boolean {
  const echoed = claudeEchoedPromptUuids(input.message);
  if (echoed.length > 0) {
    return !echoed.some((uuid) => uuid === input.promptUuid || input.steerUuids.has(uuid));
  }
  return (
    input.promptEchoMode !== "unknown" &&
    input.message.origin !== undefined &&
    input.message.origin.kind !== "human"
  );
}

function isClaudeTaskNotificationOriginResult(message: SDKMessage): message is SDKResultMessage & {
  readonly origin: Extract<
    NonNullable<SDKResultMessage["origin"]>,
    { readonly kind: "task-notification" }
  >;
} {
  return message.type === "result" && message.origin?.kind === "task-notification";
}

// A session-task lifecycle result: it can precede a wake's real turn and ends no turn.
function isClaudeEmptyTaskNotificationSuccess(message: SDKMessage): boolean {
  return (
    isClaudeTaskNotificationOriginResult(message) &&
    message.subtype === "success" &&
    !message.is_error &&
    message.num_turns === 0 &&
    message.result.length === 0 &&
    terminalStatusFromResult(message) === "completed"
  );
}

// The CLI throttles unchanged rate_limit_event frames, but repeats this
// undeclared payload on each blocked assistant response.
const isClaudeBlockedAssistantRateLimit = Schema.is(
  Schema.Struct({
    api_error_params: Schema.Struct({
      rate_limit_info: Schema.Struct({
        status: Schema.Literal("rejected"),
        rateLimitType: Schema.optionalKey(Schema.Unknown),
        resetsAt: Schema.optionalKey(Schema.Unknown),
        overageStatus: Schema.optionalKey(Schema.String),
        isUsingOverage: Schema.optionalKey(Schema.Boolean),
        overageInUse: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  }),
);

function claudeUsageLimitResetAt(resetsAt: unknown): string | null {
  const resetMs = typeof resetsAt === "number" ? resetsAt * 1000 : NaN;
  return Number.isFinite(resetMs) && resetMs > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : null;
}

function claudeOverageAllowed(info: {
  readonly overageStatus?: string | undefined;
  readonly isUsingOverage?: boolean | undefined;
  readonly overageInUse?: boolean | undefined;
}): boolean {
  return (
    info.overageStatus === "allowed" ||
    info.overageStatus === "allowed_warning" ||
    info.isUsingOverage === true ||
    info.overageInUse === true
  );
}

// Claude Code restores a resumed session's model ledger from this version on; earlier ones
// restart it at zero per process (the claude_idle_resume recording, 2.1.111).
const CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION = "2.1.280";

function claudeResumeRestoresModelLedger(version: string | undefined): boolean {
  return (
    version !== undefined &&
    compareSemverVersions(version, CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION) >= 0
  );
}

// Earlier versions drop a reply that holds only thinking when loading a session.
const CLAUDE_RESUMES_AT_THINKING_VERSION = "2.1.326";

function buildAssistantArtifacts(input: {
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

const CLAUDE_USAGE_LIMIT_WINDOWS = {
  five_hour: "5-hour",
  seven_day: "7-day",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model",
  overage: "overage",
} satisfies Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, string>;

const CLAUDE_USAGE_LIMIT_MAX_WAIT_MS = 30 * 24 * 60 * 60 * 1000;

function describeClaudeUsageLimit(
  info: SDKRateLimitInfo,
  nowMs: number,
  names: ClaudeScopedLimitNames,
): string {
  const label =
    info.rateLimitType === "seven_day_overage_included" && names.overageIncluded
      ? `7-day ${names.overageIncluded}`
      : info.rateLimitType
        ? CLAUDE_USAGE_LIMIT_WINDOWS[info.rateLimitType]
        : undefined;
  const resetsAtMs = info.resetsAt === undefined ? undefined : info.resetsAt * 1000;
  const waitMs =
    resetsAtMs === undefined || !Number.isFinite(nowMs) ? undefined : resetsAtMs - nowMs;
  const wait =
    waitMs !== undefined && waitMs > 0 && waitMs <= CLAUDE_USAGE_LIMIT_MAX_WAIT_MS
      ? formatClaudeUsageLimitWait(waitMs)
      : undefined;
  return `Claude usage limit reached. This turn is paused until the ${
    label ? `${label} ` : ""
  }limit resets${wait ? ` in ${wait}` : ""}.`;
}

function formatClaudeUsageLimitWait(waitMs: number): string {
  const totalMinutes = Math.ceil(waitMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${totalMinutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

interface ActiveClaudeTurnContext extends ClaudeTurnResultState {
  retryBudgetFailure?: OrchestrationV2ProviderFailure;
  // Set when the prompt starts or a request goes out; cleared by the turn's next frame.
  unansweredRequestSince?: DateTime.Utc | undefined;
  // Interrupted once the silence clears, so the session scope stops holding this context.
  unansweredRequestWatch?: Fiber.Fiber<unknown> | undefined;
  // A background subagent reported and no request has carried that yet. Claude wakes up for it.
  owesSubagentWake?: boolean;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  input: ProviderAdapter.ProviderAdapterTurnInput;
  // Loaded at turn start; a catalog refresh applies from the next turn.
  readonly modelCatalog: ClaudeModelCatalog;
  readonly contextUsage: ReturnType<typeof makeClaudeContextUsage>;
  readonly canPrepareCompaction: Deferred.Deferred<boolean>;
  nativeThreadId: string;
  readonly nativeTurnId: string;
  nativeMessageCursor: string | null;
  // The entry a thinking-only reply follows, for a CLI that cannot resume at such a reply. Null after
  // a result, when a steer may be the next prompt; undefined when unknown, as after a compaction.
  resumableEntryUuid: string | null | undefined;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerTurnOrdinal: number;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly planIds: Map<string, OrchestrationV2PlanArtifact["id"]>;
  readonly assistant: ReturnType<typeof makeClaudeAssistantStream>;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly streamToolBlocks: Map<
    number,
    {
      readonly nativeItemId: string;
      readonly toolName: string;
      partialJson: string;
    }
  >;
  // A successful status can precede the boundary that supplies its token counts.
  compaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | null;
  readonly ignoredTaskIds: Set<string>;
  readonly announcedUsageLimits: Set<string>;
  // The title a `session_title_changed` frame reported; a `/rename` result applies it to the thread.
  nativeSessionTitle: string | null;
  // Steers end segments whose usage is excluded from the final result; bill them too, oldest first.
  readonly steeredSegmentUsage: Array<SDKResultMessage["usage"]>;
  // Set as finalization starts: a steer admitted later would stay pending
  // forever, so it fails and the orchestrator follows up instead.
  steersClosed: boolean;
  // Ledger growth of the steered segments; undefined once any segment's growth is unknown.
  steeredLedgerUsage: ClaudeLedgerUsage | undefined;
  readonly rootModels: Set<string>;
  readonly subagentsByTaskId: Map<string, ActiveClaudeSubagent>;
  readonly subagentsByToolUseId: Map<string, ActiveClaudeSubagent>;
  readonly promptUuid: string | null;
  promptEcho: "pending" | "confirmed";
  // MCP app notes this turn's prompt carries, recorded as delivered only if the turn completes.
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  promptStarted: boolean;
  nativeWakeStarted: boolean;
  gatedFramesBeforeEcho: number;
  readonly heldRootFrames: Array<SDKMessage>;
  // Steers Claude has not started or echoed yet, by prompt uuid. Claude holds
  // a steer behind a running foreground tool call without saying so, and Stop
  // drops it unread.
  readonly pendingSteers: Map<
    string,
    {
      readonly messageId: MessageId;
      readonly text: string;
      /** The orchestrator requeues this steer if it stays unread, so nobody is asked to resend it. */
      readonly requeuedIfUnread: boolean;
      readonly direct: boolean;
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly attachmentReservation: ClaudeAttachmentReservation;
      readonly appContextOffered: ReadonlyMap<string, string> | undefined;
      readonly appContextBefore: ReadonlyMap<string, string> | undefined;
    }
  >;
  // Claude may settle a turn with a result that echoes only a steer's uuid.
  readonly steerUuids: Set<string>;
  readonly steerBackgroundMoves: Map<string, Deferred.Deferred<void>>;
  // Top-level tool uses without a result yet, in arrival order, keyed to their assistant message id.
  readonly unresolvedToolUseBatches: Map<string, string>;
  // A completed result whose turn stays open while Claude still holds a steer; it settles the
  // turn if Claude drops that steer instead of starting it.
  heldResult: SDKResultMessage | undefined;
  // Claude can run another model than requested, such as when an organization disallows it.
  executedModel: string | undefined;
  // Fast was on when the turn started and has stayed on; turning it on later does not count.
  fastRequested: boolean;
  // Speed of the last reply; null when it named none, undefined before the first one.
  fastModeReplySpeed: "standard" | "fast" | null | undefined;
  // Claude Code keeps reporting Fast as on when the API refuses it, so only this text tells.
  fastModeRefusal: string | undefined;
}

function adoptTurnNativeSession(turn: ActiveClaudeTurnContext, nativeThreadId: string) {
  turn.nativeThreadId = nativeThreadId;
  turn.input = {
    ...turn.input,
    providerThread: adoptProviderThread(turn.input.providerThread, nativeThreadId),
  };
}

interface ActiveClaudeProviderRetry {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly lastAttemptAt: DateTime.Utc;
  readonly expiryWatch: Fiber.Fiber<unknown>;
  readonly itemOrdinal: number;
}

interface ActiveClaudeSubagent {
  task: OrchestrationV2Subagent;
  readonly nativeTaskType: string | undefined;
  readonly confirmedOutcome: ProviderAdapter.ProviderAdapterSubagentOutcome | undefined;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  childThread: OrchestrationV2AppThread | null;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  // Clients group cards by launching turn; later updates can arrive during another turn.
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly runToolUseId: string | null;
  readonly effort: string | undefined;
  nextChildItemOrdinal: number;
  // Keyed on Claude's per-run id so a resumed run's result never replaces an earlier one.
  resultNativeItemId: string;
  resultItemOrdinal: number | null;
  lastAssistantText: string | null;
  lastAssistantMessageId: string | null;
}

// A fresh CLI writes its session only after init, so exiting before then leaves nothing to resume.
// Once Liverary stops the process or its output ends, it takes no further input.
const hasClaudeQueryEnded = (query: ClaudeLiveQueryContext): boolean =>
  query.stopping || query.streamEnded;

const claudeQueryLeftNoSession = (query: ClaudeLiveQueryContext) =>
  !query.resumed && !query.receivedInit;

interface ClaudeLiveQueryContext {
  // What the process was opened with; a background compaction runs its copy the same way.
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  nativeThreadId: string;
  readonly settingsCwd: string | null;
  readonly launchArgSettings: ClaudeSdkSettings | undefined;
  readonly query: ClaudeAgentSdkQuerySession;
  readonly queryPolicyKey: string;
  /** Leaves out what may change without ending background work: folders and renewed tokens. */
  readonly backgroundWorkPolicyKey: string;
  readonly mcpToolsFingerprint: string | undefined;
  selection: CompiledClaudeModelSelection;
  // A model change made during a turn; applied when the turn settles, before a wake can start.
  pendingSelection: CompiledClaudeModelSelection | undefined;
  readonly program: string | undefined;
  readonly startedWithApiModelId: string;
  readonly closed: Deferred.Deferred<void, never>;
  // The process is gone, but handling its exit can still wait for a replay to finish.
  streamEnded: boolean;
  lastTurn: ActiveClaudeTurnContext | null;
  // "early" echoes on the first frame; "acknowledged" confirms uuid acceptance, but resume turns can still precede the prompt.
  promptEchoMode: "unknown" | "acknowledged" | "early" | "result_only";
  // What the CLI was asked for; launch arguments can make it differ from the thread's mode.
  readonly requestedPermissionMode: PermissionMode;
  // The CLI may fall back from the requested mode on its first init frame.
  openedPermissionMode: PermissionMode;
  readonly resumed: boolean;
  receivedInit: boolean;
  // Until this process ends a turn, an init can belong to its report of work that ended before it.
  endedTurn: boolean;
  // Such an init, until a frame shows that Claude started a turn.
  unprovenInit: SDKMessage | undefined;
  readonly canRetryMcp: boolean;
  // Init listed a server still connecting or needing a sign-in; a result checks which it was.
  checkMcpStartup: boolean;
  // From system/init; feature-detects control requests such as MCP Apps.
  capabilities: ReadonlySet<string>;
  claudeCodeVersion: string | undefined;
  resumesAtThinking: boolean;
  permissionMode: PermissionMode;
  stopping: boolean;
  // A turn that had not attached when the CLI exited fails its start with this cause.
  exitCause: Cause.Cause<ClaudeAgentSdkQueryRunnerError> | undefined;
  readonly subagentsFromEarlierProcesses: ReadonlySet<ActiveClaudeSubagent>;
  // Subagents this process still ran when a replacement took over; only its exit can end them.
  handedOffSubagents: ReadonlySet<ActiveClaudeSubagent>;
  // The SDK's model ledger at the last result; only a fresh session starts at zero.
  modelLedger: ClaudeModelLedger | undefined;
  // Per process, not per session: a relative temp dir follows the cwd this CLI
  // was launched in, and a later turn's cwd can differ.
  readonly taskOutputRoot: string | undefined;
  // Root messages this process streamed; what it holds beyond the history it resumed.
  readonly emittedMessageUuids: Set<string>;
  transcriptPath: string | undefined;

  readonly streamed?: boolean;
  backgrounded?: boolean;
}

interface ClaudeSubagentProjectionTarget {
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly nextOrdinal: () => number;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly stopRequestedAt?: number | undefined;
}

/** Claude writes blocks separately with stop_reason null until the last.
 * Missing stop_reason keeps the turn open; pre-tool text is not the reply. */
function isClaudeTranscriptTurnEnd(entry: unknown): boolean {
  if (field(entry, "type") !== "assistant") return false;
  const stopReason = field(field(entry, "message"), "stop_reason");
  return typeof stopReason === "string" && stopReason !== "tool_use";
}

function isClaudeTranscriptConversationLine(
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
function claudeTranscriptReply(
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

interface PendingClaudeSubagentLaunch {
  readonly model?: string;
  readonly effort?: string;
  readonly ownerToolUseId?: string;
}

function canonicalClaudeSubagentModel(catalog: ClaudeModelCatalog, model: string): string {
  return resolveClaudeModelSlug(catalog, model);
}

function claudeSubagentModelSelection(
  catalog: ClaudeModelCatalog,
  instanceId: ModelSelection["instanceId"],
  model: string,
  effort: string | undefined,
): ModelSelection {
  const descriptor = getClaudeCatalogModelCapabilities(catalog, model).optionDescriptors?.find(
    (candidate) => candidate.id === "effort",
  );
  const offered =
    effort !== undefined &&
    descriptor?.type === "select" &&
    descriptor.options.some((option) => option.id === effort);
  return { instanceId, model, ...(offered ? { options: [{ id: "effort", value: effort }] } : {}) };
}

const PENDING_CLAUDE_SUBAGENT_CAP = 64;
const PENDING_CLAUDE_SUBAGENT_FRAME_CAP = 256;

function rememberPendingClaudeSubagentLaunch(
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  launch: PendingClaudeSubagentLaunch,
): void {
  pending.set(toolUseId, { ...pending.get(toolUseId), ...launch });
  if (pending.size <= PENDING_CLAUDE_SUBAGENT_CAP) {
    return;
  }
  const oldest = pending.keys().next();
  if (!oldest.done) {
    pending.delete(oldest.value);
  }
}

function rememberClaudeSubagentLaunch(
  catalog: ClaudeModelCatalog,
  context: ActiveClaudeTurnContext,
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  input: ClaudeNativeToolInput,
  ownerToolUseId: string | null,
): void {
  if (context.subagentsByToolUseId.has(toolUseId)) return;
  const requested = firstStringInputField(input, ["model"]);
  const model =
    requested !== "inherit"
      ? requested && canonicalClaudeSubagentModel(catalog, requested)
      : ownerToolUseId === null
        ? context.input.modelSelection.model
        : undefined;
  const effort = firstStringInputField(input, ["effort"]);
  const launch: PendingClaudeSubagentLaunch = {
    ...(model === undefined || pending.get(toolUseId)?.model !== undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(ownerToolUseId === null ? {} : { ownerToolUseId }),
  };
  if (
    launch.model !== undefined ||
    launch.effort !== undefined ||
    launch.ownerToolUseId !== undefined
  ) {
    rememberPendingClaudeSubagentLaunch(pending, toolUseId, launch);
  }
}

function claudeUserInputQuestions(input: unknown): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const questions =
    typeof value === "object" && value !== null ? Reflect.get(value, "questions") : undefined;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((value: unknown, index: number) => {
    if (typeof value !== "object" || value === null) return [];
    const record = value as Record<string, unknown>;
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (question.length === 0) return [];
    const header =
      typeof record.header === "string" && record.header.trim().length > 0
        ? record.header.trim()
        : `Question ${index + 1}`;
    const options = Array.isArray(record.options)
      ? record.options.flatMap((option) => {
          if (typeof option !== "object" || option === null) return [];
          const optionRecord = option as Record<string, unknown>;
          const label = typeof optionRecord.label === "string" ? optionRecord.label.trim() : "";
          if (label.length === 0) return [];
          const description =
            typeof optionRecord.description === "string" ? optionRecord.description.trim() : "";
          return [
            {
              label,
              description: description || label,
              ...(typeof optionRecord.preview === "string"
                ? { preview: optionRecord.preview }
                : {}),
            },
          ];
        })
      : [];
    return [
      {
        id: question,
        header,
        question,
        options,
        multiSelect: record.multiSelect === true,
      },
    ];
  });
}

function claudeSdkUserInputAnswers(
  answers: ProviderUserInputAnswers,
): NonNullable<AskUserQuestionInput["answers"]> {
  return Object.fromEntries(
    Object.entries(answers).map(([question, answer]) => [
      question,
      Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string").join(", ")
        : typeof answer === "string"
          ? answer
          : String(answer ?? ""),
    ]),
  );
}

// A Claude Code mod can hold a tool call until the user acts in its terminal
// pane. Liverary cannot provide the requested pane interaction.
// Passive panes never request focus and keep working.
function claudeFocusRequestedPanePlugin(message: SDKMessage): string | null {
  if (message.type !== "system" || field(message, "subtype") !== "ui_panes") return null;
  const paneId = text(field(message, "focus_requested_id"));
  if (paneId === undefined) return null;
  const panes = field(message, "panes");
  const pane = Array.isArray(panes)
    ? panes.find((entry) => field(entry, "id") === paneId)
    : undefined;
  return text(field(pane, "plugin")) ?? paneId;
}

export interface ClaudeAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly prepareDesktopHandoff?: (
    nativeId: string,
    cwd: string,
  ) => NonNullable<ProviderAdapter.ProviderAdapterSessionRuntime["desktopHandoff"]>["prepare"];
  readonly desktopSessionRunning?: (nativeId: string) => Effect.Effect<boolean>;
  readonly settings: ClaudeSettings;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly environment: NodeJS.ProcessEnv;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
  readonly taskOutputRoot?: string;
  readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>;
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  /**
   * Called with the requested cwd on a process's first init message, after its synchronous
   * SessionStart hooks have run, so cwd-keyed workspace scans can be refreshed.
   */
  readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
  /**
   * Applies Claude Code's reported model ids for a turn's cwd, so turns send ids its backend
   * accepts. Defaults to the catalog unchanged.
   */
  readonly routeModelCatalog?: (
    catalog: ClaudeModelCatalog,
    cwd: string | null,
    launchSettings?: ClaudeSdkSettings,
  ) => Effect.Effect<ClaudeModelCatalog>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly resolveSettings?: typeof resolveClaudeSettings;
}

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  adapterOptions: ClaudeAdapterOptions,
) {
  // Only keep a digest. Commands, URLs and environment values can contain credentials.
  const stalledMcpServers = new Map<string, number>();
  const startupKey = (
    options: ClaudeAgentSdkQueryOptions,
    program: string | undefined,
    name: string,
  ) =>
    NodeCrypto.hash(
      "sha256",
      encodeClaudeJson([program, options.cwd, name, options.mcpServers?.[name]]),
    );
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const gatewaySignInRequired = (threadId: ThreadId, server: string) =>
    mcpSessions
      .read(threadId)
      .pipe(
        Effect.flatMap((session) =>
          session?.gatewaySignInRequired === undefined
            ? Effect.succeed(false)
            : session.gatewaySignInRequired(server),
        ),
      );
  // `onElicitation` shows Liverary's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const { attachmentsDir, fileSystem, path, random, idAllocator, queryRunner } = adapterOptions;
  const loadModelCatalog = (
    adapterOptions.modelCatalog ?? Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG)
  ).pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, adapterOptions.settings.customModels)),
  );
  // Reloaded at each turn and steer so downloaded manifest updates apply without a release.
  let modelCatalog = yield* loadModelCatalog;
  // Results report the window Claude Code compacts against; outside the catalog it is the only source.
  const reportedContextWindows = new Map<string, number>();
  // A resumed session's result totals include its earlier turns; this anchor outlives idle release.
  const modelLedgers = new Map<string, ClaudeModelLedger>();
  // A /compact of a large session takes minutes; one still running after this is stuck.
  const CLAUDE_BACKGROUND_COMPACTION_TIMEOUT = "20 minutes";

  const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
  // Claude Code's own resume prompt. An empty one leaves the request ending on the cut reply, which
  // models without prefill reject; Claude Code then turns tool search off for the session.
  const CLAUDE_RESUME_PROMPT = "Continue from where you left off.";

  const LISTED_BACKGROUND_TASK_IDS_MAX = 256;

  // Idle release closes the runtime, but the resumed Claude session retains the same context.
  const adoptedCompactions = new Map<string, { inputTokens?: number }>();
  const claudeContextWindow = (
    modelSelection: ModelSelection,
    catalog = modelCatalog,
  ): number | null =>
    resolveClaudeCatalogContextWindowTokens(catalog, modelSelection) ??
    claudeReportedContextWindow(
      reportedContextWindows,
      compileClaudeModelSelection(modelSelection, catalog).apiModelId,
    ) ??
    null;
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };
  const homePath = yield* resolveClaudeHomePath(
    adapterOptions.settings,
    adapterOptions.environment,
  ).pipe(Effect.provideService(Path.Path, path));
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostHome = yield* HostProcess.HomeDirectory;
  const customHome =
    adapterOptions.settings.homePath.trim().length > 0 ||
    adapterOptions.environment.CLAUDE_CONFIG_DIR !== hostEnvironment.CLAUDE_CONFIG_DIR;
  const announcedBypassDowngrades = new Set<ThreadId>();
  // Native session ids, so a resumed session does not repeat its notice.
  const announcedAutoFallbacks = new Set<string>();
  const announcedFastModeNotices = new Set<string>();
  // Sessions Claude Code reported gone on resume; resumeThread fails them into a fresh session.
  // Adapter-wide because an idle provider session closes before the user resends.
  const missingNativeThreads = new Set<string>();
  const resolveSettings = adapterOptions.resolveSettings ?? resolveClaudeSettings;
  const resolveBypassAvailability = (cwd: string | null) =>
    resolveClaudeModeAvailability({
      settings: adapterOptions.settings,
      homePath,
      customHome,
      cwd,
      fileSystem,
      path,
      resolveSettings,
    });
  const routeModelCatalog = adapterOptions.routeModelCatalog ?? Effect.succeed;

  // Claude Code connects Chrome in SDK sessions only when asked at startup. With browser access on
  // and no explicit choice, offer CLAUDE_CODE_ENABLE_CFC=1 as a process default when the machine
  // running Claude has the extension. User and managed settings env still win over it in Claude.
  const resolveClaudeInChrome = Effect.fn("ClaudeAdapter.resolveClaudeInChrome")(
    function* (browserToolsAvailable: boolean, cwd: string | null) {
      // Windows env names ignore case, so an existing Claude_Code_Enable_Cfc is still a choice.
      // Node's Windows spawn keeps the first case-insensitive match in sorted key order.
      const instanceEnv = (name: string) => {
        const environment = adapterOptions.environment;
        if (hostPlatform !== "win32") return environment[name];
        const key = Object.keys(environment)
          .sort()
          .find((key) => key.toUpperCase() === name);
        return key === undefined ? undefined : environment[key];
      };
      if (!browserToolsAvailable || instanceEnv("CLAUDE_CODE_ENABLE_CFC") !== undefined)
        return false;
      const launchArgs = parseCliArgs(
        adapterOptions.settings.launchArgs,
        claudeLaunchArgParseOptions,
      ).flags;
      if (launchArgs.chrome !== undefined || launchArgs["no-chrome"] !== undefined) return false;
      const host = { platform: hostPlatform, home: hostHome, environment: hostEnvironment };
      if (!(yield* hasClaudeInChromeExtension(host))) return false;
      // Claude resolves a relative CLAUDE_CONFIG_DIR against its own cwd, the server cwd when null.
      const configDir = instanceEnv("CLAUDE_CONFIG_DIR")?.trim();
      const accountConfigPath = configDir
        ? path.resolve(cwd ?? ".", configDir, ".claude.json")
        : path.join(hostHome, ".claude.json");
      return (yield* readClaudeInChromeDefaultEnabled(accountConfigPath)) !== false;
    },
    Effect.timeoutOrElse({ duration: "250 millis", orElse: () => Effect.succeed(false) }),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );
  const {
    readSettingsSnapshot,
    resolveSubagentPromptCacheTtl,
    resolveStartupSettings,
    hasMcpWait,
    resolveAutoCompactWindow,
  } = makeClaudeTurnSettings({
    platform: hostPlatform,
    resolveSettings,
    settings: adapterOptions.settings,
    environment: adapterOptions.environment,
    homePath,
    customHome,
    fileSystem,
    path,
  });

  const userInvocableSkills = (cwd: string | null) =>
    discoverClaudeSkills(
      adapterOptions.settings,
      cwd ?? undefined,
      adapterOptions.environment,
    ).pipe(
      Effect.map(
        (skills) =>
          new Map(
            skills
              .filter((skill) => skill.enabled && skill.userInvocable !== false)
              .map((skill) => [skill.name, skill]),
          ),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // The skills each running turn loaded at its start, so promotion can check a message without disk I/O.
  const runningTurnSkills = new Map<
    string,
    { readonly providerTurnId: string; readonly skills: ReadonlyMap<string, ClaudeSkillTarget> }
  >();

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    getCapabilities: Effect.fn("ClaudeAdapter.getCapabilities")(function () {
      return Effect.succeed(ClaudeProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("ClaudeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    // A skill expands only from a `/name` block, which Claude Code holds for a turn of its own,
    // so a steer naming one would sit unread until the running turn ends.
    needsOwnTurn: Effect.fn("ClaudeAdapter.needsOwnTurn")(function ({
      text,
      providerThreadId,
    }: {
      readonly text: string;
      readonly providerThreadId: string;
    }) {
      const skills = runningTurnSkills.get(providerThreadId)?.skills;
      return Effect.succeed(
        skills !== undefined && planClaudeSkillDispatch(text, skills) !== undefined,
      );
    }),
    openSession: Effect.fn("ClaudeAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        const sessionScope = yield* Effect.scope;
        const now = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now,
        });
        const readProgram = yield* claudeProgramReader(
          adapterOptions.settings.binaryPath,
          adapterOptions.environment,
        );
        const activeTurn = yield* Ref.make<ActiveClaudeTurnContext | null>(null);
        const sdkMessageLock = yield* Semaphore.make(1);
        // A settled turn's model change applies in the background; a reader of the live selection
        // waits for it, since `setModel` lands before the selection records it.
        const selectionApplyLock = yield* Semaphore.make(1);
        const awaitSelectionApply = selectionApplyLock.withPermits(1)(Effect.void);
        // Members can finish after the launching turn; retain state to emit each transition once.
        const workflowMemberStates = yield* Ref.make(
          new Map<
            string,
            {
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
          >(),
        );
        const interruptedTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
        const steeredTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
        const queryContext = yield* Ref.make<ClaudeLiveQueryContext | null>(null);
        // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
        const nextTurnLaunches = () => {
          const live = Ref.getUnsafe(queryContext);
          return Ref.getUnsafe(activeTurn) === null && (live === null || live.stopping);
        };
        const sessionEvents = yield* makeClaudeSessionEvents(session, nextTurnLaunches);
        const {
          emitProviderEvent,
          reportStartupPhase,
          reportCliGone,
          nativeSession,
          rememberProviderThread,
          resolveAdoptedNativeThreadId,
        } = sessionEvents;
        const toolExecution = makeClaudeToolCalls(idAllocator, emitProviderEvent, sessionScope);
        let desktopHandoff: ProviderAdapter.ProviderAdapterSessionRuntime["desktopHandoff"];
        let desktopHandoffSession: { readonly nativeId: string; readonly cwd: string } | undefined;
        const setDesktopHandoff = Effect.fnUntraced(function* (
          owner: { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId },
          session: { readonly nativeId: string; readonly cwd: string },
        ) {
          if (!adapterOptions.prepareDesktopHandoff) return;
          const prepare = adapterOptions.prepareDesktopHandoff(session.nativeId, session.cwd);
          desktopHandoffSession = session;
          desktopHandoff = {
            threadId: owner.threadId,
            providerThreadId: owner.providerThreadId,
            prepare: yield* Effect.cached(
              claudeTranscriptState(session.nativeId).pipe(
                Effect.flatMap((state) => (state === "conversation" ? prepare : Effect.undefined)),
                Effect.orElseSucceed(() => undefined),
              ),
            ),
          };
        });
        // Wake buffers replay result frames, so ledger growth is measured once on arrival.
        const resultLedgerUsage = new WeakMap<SDKMessage, ClaudeLedgerUsage>();
        const resultsReportingNewContextWindow = new WeakSet<SDKMessage>();
        // A worktree handoff changes the project settings even within one session.
        let bypassCache: { cwd: string | null; availability: ClaudeBypassAvailability } | null =
          null;
        const queryPolicyForTurn = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          if (
            permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions"
          ) {
            return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
          }
          const cwd = turnInput.runtimePolicy.cwd;
          if (bypassCache === null || bypassCache.cwd !== cwd) {
            const resolved = yield* resolveBypassAvailability(cwd).pipe(Effect.option);
            if (Option.isNone(resolved)) {
              return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy, {
                bypassDisabled: true,
                autoDisabled: false,
              });
            }
            bypassCache = { cwd, availability: resolved.value };
          }
          return claudeRuntimeQueryPolicyForRuntimePolicy(
            turnInput.runtimePolicy,
            bypassCache.availability,
          );
        });
        // Claude says at init whether it runs in auto mode; settings are only one of its reasons.
        const announceAutoFallback = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          const nativeSessionId = live.nativeThreadId;
          if (
            !live.receivedInit ||
            live.requestedPermissionMode !== "auto" ||
            live.openedPermissionMode === "auto" ||
            turn.nativeThreadId !== live.nativeThreadId ||
            isClaudeProviderContinuationTurn(turn.input) ||
            permissionModeForClaudeRuntimePolicy(turn.input.runtimePolicy) !== "auto" ||
            announcedAutoFallbacks.has(nativeSessionId)
          ) {
            return;
          }
          announcedAutoFallbacks.add(nativeSessionId);
          if (announcedAutoFallbacks.size > 1000) {
            const oldest = announcedAutoFallbacks.values().next().value;
            if (oldest !== undefined) announcedAutoFallbacks.delete(oldest);
          }
          const availability = yield* resolveBypassAvailability(turn.input.runtimePolicy.cwd).pipe(
            Effect.option,
          );
          const notice = claudeAutoModeUnavailableNotice(
            Option.getOrUndefined(availability)?.autoDisabledBy,
          );
          const nativeItemId = `auto-mode-unavailable:${turn.providerTurnId}`;
          yield* emitSystemNotice(turn, nativeItemId, notice);
        });
        const emitSystemNotice = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          nativeItemId: string,
          notice: string,
        ) {
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: turn.input.rootNodeId,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(turn, nativeItemId),
              type: "system_notice",
              status: "completed",
              title: notice,
              message: notice,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });
        const announceFastMode = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          result: SDKResultMessage,
        ) {
          const live = yield* Ref.get(queryContext);
          const speed = turn.fastModeReplySpeed;
          if (
            !turn.fastRequested ||
            live?.selection.settings.fastMode !== true ||
            speed === undefined ||
            speed === "fast" ||
            result.is_error ||
            // A wake may have run before Fast was turned on.
            isClaudeProviderContinuationTurn(turn.input) ||
            isClaudeTaskNotificationOriginResult(result) ||
            announcedFastModeNotices.has(live.nativeThreadId)
          ) {
            return;
          }
          const state = result.fast_mode_state;
          const offReason = result.fast_mode_disabled_reason ?? "";
          const detail = state === "off" ? CLAUDE_FAST_MODE_OFF_REASONS[offReason] : undefined;
          const cause =
            state === "cooldown"
              ? "Fast mode is cooling down after a rate limit."
              : detail && `Fast mode is off: ${detail}.`;
          const refused = cause === undefined ? turn.fastModeRefusal : undefined;
          const turnedOff = state === "off" && offReason !== "pending";
          if (!cause && !refused && !turnedOff && speed === null) return;
          announcedFastModeNotices.add(live.nativeThreadId);
          if (announcedFastModeNotices.size > 1000) {
            const oldest = announcedFastModeNotices.values().next().value;
            if (oldest !== undefined) announcedFastModeNotices.delete(oldest);
          }
          yield* emitSystemNotice(
            turn,
            `fast-mode:${turn.providerTurnId}`,
            refused ??
              `${cause ?? "Fast mode was not applied."} Claude is answering at standard speed.`,
          );
        });
        const openedNativeThreads = yield* Ref.make(new Set<string>());
        const markOpenedNativeThread = (nativeThreadId: string) =>
          Ref.update(openedNativeThreads, (current) =>
            current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
          );
        const latestPlanByKind = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact>());
        // Claude 5 task tools edit one list per native session, across turns.
        const taskListsByNativeThread = new Map<string, ClaudeTaskList | undefined>();
        const providerRetries = yield* Ref.make(
          new Map<OrchestrationV2ProviderTurn["id"], ActiveClaudeProviderRetry>(),
        );
        const mcpElicitationSessionGrants = yield* Ref.make(new Set<string>());
        // Background local_bash tasks can trigger wake turns on the query stream with no active provider turn.
        const lastTurnRouteByNativeThread = yield* Ref.make(
          new Map<
            string,
            { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId }
          >(),
        );
        const pendingBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>(),
        );
        // Survives roster REPLACE levels, which rebuild every entry without the agent's mark.
        const awaitedBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Awaited tasks only a person can finish; a subset of the awaited set, cleared with it.
        const userActionBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Wake eligibility is separate from the Waiting roster. It survives empty
        // background_tasks_changed levels (SDK: empty level can precede task_notification) and
        // is consumed when the first idle notification is buffered/offered so duplicates cannot
        // re-buffer.
        const wakeEligibleBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Claude folds a notice into the running turn only between tool rounds; one that arrives
        // after the last round reaches the model in a wake turn Claude starts after `result`.
        // When that turn ends its tasks become wake-eligible again until a later turn carries them.
        const heldTurnNotificationsByNativeThread = new Map<
          string,
          Map<
            string,
            {
              readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
              readonly task: OrchestrationV2PendingBackgroundTask;
              // The notice's run id, which the wake turn answering it names as its origin.runId.
              readonly runId?: string;
            }
          >
        >();
        const opaqueBackgroundTaskReplayTombstonesByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
        // Claude's compaction point for sessions with no window configured, read from the live
        // session once per turn. Only background compaction uses it: token usage leaves it out.
        const autoCompactThresholds = new Map<string, number>();
        const autoCompactThresholdReads = new WeakSet<ActiveClaudeTurnContext>();
        const goalCheckedTurns = new Set<string>();
        // Background subagents can finish after root settlement; retain their registry for wake evidence and hydration.
        const sessionSubagentsByTaskId = yield* Ref.make(new Map<string, ActiveClaudeSubagent>());
        // Ended by the exit handler, so a new process's own report of the loss is skipped.
        const crashedSubagentIds = new Set<string>();
        const sessionSubagentTaskIdsByToolUseId = yield* Ref.make(new Map<string, string>());
        const subagentToolCalls = new Map<string, ActiveClaudeToolCall>();
        const pendingSubagentLaunchesByToolUseId = new Map<string, PendingClaudeSubagentLaunch>();
        const settledTurnByNativeThread = new Map<string, ActiveClaudeTurnContext>();
        // Runs Liverary stopped reading at their turn's end, though Claude can keep working on their agents.
        const runsClosedToAgents = new Set<RunId>();
        const subagentStopOutcomes = new Map<
          string,
          Deferred.Deferred<ProviderAdapter.ProviderAdapterSubagentOutcome>
        >();
        // Older Claude versions report a stopped workflow's members as plain failures; a local Stop is then the only evidence.
        const workflowStops = new Map<
          string,
          {
            readonly requestedAt: number;
            readonly failedBefore: ReadonlySet<string>;
            accepted: boolean;
          }
        >();
        // A rejected Stop ends nothing, so it counts only once Claude took it or the run ended stopped.
        const failedBeforeWorkflowStop = (taskId: string, endedStopped = false) => {
          const stop = workflowStops.get(taskId);
          return stop !== undefined && (stop.accepted || endedStopped)
            ? stop.failedBefore
            : undefined;
        };
        // Buffered idle outcomes must not settle a resumed child again.
        const appliedSubagentOutcomes = new WeakSet<SDKMessage>();
        // A forked skill's frames arrive only after its task_notification; hold that until they are in.
        const forkedSkillToolUseIdsByTaskId = new Map<string, string>();
        const heldForkedSkillNotifications = new Map<string, SDKMessage>();
        // The stream withholds a fork's frames until it ends, so its transcript is shown while it runs.
        // Frames whose uuid the transcript already showed are skipped when they arrive.
        const forkedSkillTranscripts = new Map<
          string,
          {
            readonly fiber: Fiber.Fiber<void>;
            readonly shownUuids: Set<string>;
            readonly finish: Deferred.Deferred<void>;
          }
        >();
        // Subagent frames can precede the task_started that registers their owner.
        const pendingSubagentFramesByToolUseId = yield* Ref.make(
          new Map<string, ReadonlyArray<SDKMessage>>(),
        );
        // A gateway's relative reset counts from the result's arrival, not its replay.
        const bufferedResultArrivals = new WeakMap<SDKMessage, DateTime.Utc>();
        // A continuation can replay a wake on a later query; only the query that wrote it can finish it.
        const bufferedWakeSources = new WeakMap<SDKMessage, ClaudeAgentSdkQuerySession>();
        const wakeBuffers = yield* Ref.make(
          new Map<
            string,
            { readonly messages: ReadonlyArray<SDKMessage>; readonly detail: string | null }
          >(),
        );
        // Wake results lack task ids and can follow queued prompts; retain reports for one user turn.
        // Keep report stamps atomic with turn changes.
        const wakeReportsByNativeThread = yield* Ref.make<{
          readonly userTurns: ReadonlyMap<string, number>;
          readonly reports: ReadonlyMap<
            string,
            ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
          >;
        }>({ userTurns: new Map(), reports: new Map() });
        const backgroundedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // By launch: Claude Code stops these subagents' tasks when they end, even after a later move
        // to the background.
        const foregroundLaunchedSubagentTaskIds = new Set<string>();
        // Nested subagent completions notify their owner and never wake the root.
        const nestedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const isNestedSubagentTask = (taskId: string) =>
          Ref.get(nestedSubagentTaskIds).pipe(Effect.map((ids) => ids.has(taskId)));
        const recordWakeReport = (
          nativeThreadId: string,
          taskId: string,
          report: BackgroundWorkReport,
        ) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => ({
            userTurns,
            reports: new Map(reports).set(
              nativeThreadId,
              new Map(reports.get(nativeThreadId)).set(taskId, {
                report,
                turn: userTurns.get(nativeThreadId) ?? 0,
              }),
            ),
          }));
        const startUserTurnForWakeReports = (nativeThreadId: string) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = (userTurns.get(nativeThreadId) ?? 0) + 1;
            const updatedTurns = new Map(userTurns).set(nativeThreadId, turn);
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns: updatedTurns, reports };
            const kept = new Map([...threadReports].filter(([, entry]) => entry.turn >= turn - 1));
            const updatedReports = new Map(reports);
            if (kept.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, kept);
            return { userTurns: updatedTurns, reports: updatedReports };
          });
        const takeWakeReports = (nativeThreadId: string) =>
          Ref.modify(wakeReportsByNativeThread, (current) => {
            const taken = current.reports.get(nativeThreadId);
            if (taken === undefined) return [taken, current] as const;
            const reports = new Map(current.reports);
            reports.delete(nativeThreadId);
            return [taken, { userTurns: current.userTurns, reports }] as const;
          });
        const clearWakeReports = (nativeThreadId: string) =>
          takeWakeReports(nativeThreadId).pipe(Effect.asVoid);
        // Empty roster levels can precede notifications; retain tasks for wake attribution.
        const lastKnownOpaqueTasks = yield* Ref.make(
          new Map<string, OrchestrationV2PendingBackgroundTask>(),
        );
        // Outlives the roster entry, so an unmatched wait can tell a late call from a made-up id.
        const listedBackgroundTaskIds = yield* Ref.make(new Set<string>());
        // Roster entries carry only Claude's task id; the timeline item is keyed by the tool call.
        const toolUseIdsByTaskId = yield* Ref.make(new Map<string, string>());
        const claudeMonitors = yield* Ref.make<{
          readonly calls: ReadonlySet<string>;
          readonly tasks: ReadonlyMap<
            string,
            { readonly toolUseId: string; readonly nativeThreadId: string }
          >;
        }>({ calls: new Set(), tasks: new Map() });
        const trackClaudeMonitorCalls = (message: SDKMessage) => {
          const started = claudeToolUseBlocksFromAssistantMessage(message).flatMap((toolUse) =>
            toolUse.name === "Monitor" ? [toolUse.id] : [],
          );
          const returned = [
            ...claudeToolResultBlocksFromAssistantMessage(message),
            ...claudeToolResultBlocksFromUserMessage(message),
          ].map((toolResult) => toolResult.tool_use_id);
          if (started.length === 0 && returned.length === 0) return Effect.void;
          return Ref.update(claudeMonitors, (current) => {
            const linked = new Set([...current.tasks.values()].map((task) => task.toolUseId));
            const opened = started.filter((id) => !linked.has(id) && !current.calls.has(id));
            const closed = returned.filter((id) => current.calls.has(id));
            if (opened.length === 0 && closed.length === 0) return current;
            const calls = new Set([...current.calls, ...opened]);
            for (const id of closed) calls.delete(id);
            return { ...current, calls };
          });
        };
        // ScheduleWakeup reports no background task: its tool result is the only sign that Claude
        // will start a turn by itself, and Claude keeps one pending wakeup per session. It stays
        // out of pendingBackgroundTasksByNativeThread because a wakeup must not refuse a model or
        // mode change; replacing the process cancels it, and that clears this record too.
        const scheduleWakeupCalls = new Set<string>();
        const scheduledWakeupsByNativeThread = new Map<string, number>();
        // CronCreate and /loop jobs live only in the Claude process; each turn's Stop hook reports
        // the full list, so the latest one replaces this record.
        const sessionCronsByNativeThread = new Map<string, ReadonlyArray<SessionCronSummary>>();
        // Native threads whose current turn Claude started by itself inside the early-fire margin.
        const possibleEarlyWakeNativeThreads = new Set<string>();
        // Turn starts a due or nearly due ScheduleWakeup may have caused.
        const possibleScheduledWakeStarts = new WeakSet<SDKMessage>();
        // A Monitor event wakes Claude with a bare turn and no task_notification frame, so the
        // only evidence is a turn start while a Monitor runs that no ScheduleWakeup explains.
        const monitorEventWakeStarts = new WeakSet<SDKMessage>();
        const trackClaudeScheduledWakeup = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          if (isClaudeTurnStartMessage(message)) {
            const scheduledFor = scheduledWakeupsByNativeThread.get(nativeThreadId);
            if (scheduledFor === undefined) return;
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            if (now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS) {
              possibleScheduledWakeStarts.add(message);
            }
            if (now >= scheduledFor) {
              scheduledWakeupsByNativeThread.delete(nativeThreadId);
            } else if (
              (yield* Ref.get(activeTurn)) === null &&
              now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS
            ) {
              possibleEarlyWakeNativeThreads.add(nativeThreadId);
            }
            return;
          }
          // A task notification also starts a turn by itself, so an early turn is the wake only
          // when its result is not a task notification's.
          if (message.type === "result") {
            if (
              possibleEarlyWakeNativeThreads.delete(nativeThreadId) &&
              !isClaudeTaskNotificationOriginResult(message)
            ) {
              scheduledWakeupsByNativeThread.delete(nativeThreadId);
            }
            return;
          }
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
            if (toolUse.name === "ScheduleWakeup") scheduleWakeupCalls.add(toolUse.id);
          }
          if (message.type !== "user") return;
          const returned = claudeToolResultBlocksFromUserMessage(message).filter((toolResult) =>
            scheduleWakeupCalls.delete(toolResult.tool_use_id),
          );
          if (returned.length === 0) return;
          const result = message.tool_use_result;
          const scheduledFor =
            returned.length === 1 && typeof result === "object" && result !== null
              ? Reflect.get(result, "scheduledFor")
              : undefined;
          // stop:true reports scheduledFor 0. A failed call also clears: losing the hold early
          // is recoverable, a hold that outlives its wakeup is not.
          possibleEarlyWakeNativeThreads.delete(nativeThreadId);
          if (typeof scheduledFor === "number" && scheduledFor > 0) {
            scheduledWakeupsByNativeThread.set(nativeThreadId, scheduledFor);
          } else {
            scheduledWakeupsByNativeThread.delete(nativeThreadId);
          }
        });
        const publishedPendingBackgroundTasks = (
          nativeThreadId: string | null,
          roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
          awaitedTaskIds: ReadonlySet<string>,
          userActionTaskIds: ReadonlySet<string>,
        ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> => {
          const tasks = claudePendingBackgroundTasksFromRoster(
            roster,
            awaitedTaskIds,
            userActionTaskIds,
          );
          if (nativeThreadId === null) return tasks;
          return [
            ...tasks,
            ...(scheduledWakeupsByNativeThread.has(nativeThreadId)
              ? [CLAUDE_SCHEDULED_WAKEUP_TASK]
              : []),
            ...(sessionCronsByNativeThread.get(nativeThreadId) ?? []).map(claudeSessionCronTask),
          ];
        };
        const isClaudeMonitorTask = (input: {
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
        }) =>
          Ref.modify(claudeMonitors, (current) => {
            if (current.tasks.has(input.taskId)) return [true, current] as const;
            if (input.toolUseId === undefined || !current.calls.has(input.toolUseId)) {
              return [false, current] as const;
            }
            const calls = new Set(current.calls);
            calls.delete(input.toolUseId);
            const tasks = new Map(current.tasks).set(input.taskId, {
              toolUseId: input.toolUseId,
              nativeThreadId: input.nativeThreadId,
            });
            return [true, { calls, tasks }] as const;
          });
        const endClaudeMonitorTasks = (
          ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
        ) =>
          Ref.modify(claudeMonitors, (current) => {
            const endedIds = [...current.tasks].filter(([taskId, task]) => ended(taskId, task));
            if (endedIds.length === 0) return [current.tasks, current] as const;
            const tasks = new Map(current.tasks);
            for (const [taskId] of endedIds) tasks.delete(taskId);
            return [tasks, { ...current, tasks }] as const;
          });
        const hasRunningClaudeMonitor = (nativeThreadId: string) =>
          Ref.get(claudeMonitors).pipe(
            Effect.map((current) =>
              [...current.tasks.values()].some((task) => task.nativeThreadId === nativeThreadId),
            ),
          );
        // The buffer's first wake is a Monitor event: its result, once known, is a task notification's.
        const isClaudeMonitorEventWake = (messages: ReadonlyArray<SDKMessage>) => {
          const startIndex = messages.findIndex(isClaudeTurnStartMessage);
          const start = messages[startIndex];
          if (start === undefined || !monitorEventWakeStarts.has(start)) return false;
          const result = messages
            .slice(startIndex + 1)
            .find(
              (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
            );
          return result === undefined || isClaudeTaskNotificationOriginResult(result);
        };
        const claudeTaskOutcome = (status: "completed" | "failed" | "stopped") =>
          status === "completed" ? "completed" : status === "stopped" ? "cancelled" : "failed";
        // Reads the roster, so call it before the notification clears the task from it.
        const opaqueTaskWakeReport = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: Extract<SDKMessage, { readonly subtype: "task_notification" }>,
        ): Effect.fn.Return<BackgroundWorkReport> {
          const task =
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).get(message.task_id) ?? (yield* Ref.get(lastKnownOpaqueTasks)).get(message.task_id);
          yield* Ref.update(lastKnownOpaqueTasks, (current) => {
            if (!current.has(message.task_id)) return current;
            const updated = new Map(current);
            updated.delete(message.task_id);
            return updated;
          });
          const outcome = claudeTaskOutcome(message.status);
          const label = task?.description;
          switch (task?.kind) {
            case "subagent":
              return { kind: "subagent", label, outcome, childThreadId: task.childThreadId };
            case "monitor":
            case "background_task":
              return { kind: task.kind, label, outcome };
            case "command":
            case undefined:
              return { kind: "command", label, outcome };
          }
        });
        // `end` is the offered wake's last frame once known: its result, or the last frame a user turn absorbed.
        // A retired latch belongs to a cancelled wake that has not ended; its root frames are dropped until it does.
        // Claude may never open an "unopened" one, so a later task's notification releases it instead.
        const requestedContinuations = yield* Ref.make(
          new Map<
            string,
            {
              readonly token: symbol;
              readonly end: SDKMessage | undefined;
              readonly retired: "unopened" | "opened" | null;
              // Offered as Monitor progress, which starts no delegated follow-up.
              readonly monitorEvent: boolean;
            }
          >(),
        );
        // The last turn whose first event is out. Liverary drops a request that comes before that event.
        let announcedTurn: ActiveClaudeTurnContext | null = null;
        // Completes when a turn is announced or a wake is retired; replaced each time.
        let turnChange = Deferred.makeUnsafe<void>();
        const announceTurnChange = Effect.suspend(() => {
          const changed = turnChange;
          turnChange = Deferred.makeUnsafe<void>();
          return Deferred.succeed(changed, undefined);
        });
        const absorbedWakes = yield* Ref.make(new Set<string>());
        const heldProposedPlansByToolUseId = new Map<string, string>();
        const moveMapKey = <V>(map: Map<string, V>, fromId: string, toId: string) => {
          if (!map.has(fromId)) return;
          const value = map.get(fromId)!;
          map.delete(fromId);
          map.set(toId, value);
        };
        const moveRefMapKey = <V>(ref: Ref.Ref<Map<string, V>>, fromId: string, toId: string) =>
          Ref.update(ref, (current) => {
            if (!current.has(fromId)) return current;
            const updated = new Map(current);
            const value = updated.get(fromId)!;
            updated.delete(fromId);
            updated.set(toId, value);
            return updated;
          });
        // Re-keys live query and per-session state in place under sdkMessageLock when init adopts a new id.
        const adoptNativeSessionId = Effect.fnUntraced(function* (
          context: ClaudeLiveQueryContext,
          toId: string,
        ) {
          if ((yield* Ref.get(queryContext))?.query !== context.query) return;
          const fromId = context.nativeThreadId;
          context.nativeThreadId = toId;
          context.transcriptPath = undefined;
          if (desktopHandoff && desktopHandoffSession?.nativeId === fromId) {
            yield* setDesktopHandoff(desktopHandoff, { ...desktopHandoffSession, nativeId: toId });
          }
          const active = yield* Ref.get(activeTurn);
          if (active?.nativeThreadId === fromId) adoptTurnNativeSession(active, toId);
          const settled = settledTurnByNativeThread.get(fromId);
          if (settled !== undefined) adoptTurnNativeSession(settled, toId);
          yield* markOpenedNativeThread(toId);
          sessionEvents.adoptNativeMetadata(fromId, toId);
          moveMapKey(heldTurnNotificationsByNativeThread, fromId, toId);
          moveMapKey(goalsByNativeThread, fromId, toId);
          moveMapKey(settledTurnByNativeThread, fromId, toId);
          moveMapKey(scheduledWakeupsByNativeThread, fromId, toId);
          moveMapKey(modelLedgers, fromId, toId);
          moveMapKey(sessionCronsByNativeThread, fromId, toId);
          if (possibleEarlyWakeNativeThreads.delete(fromId)) {
            possibleEarlyWakeNativeThreads.add(toId);
          }
          moveMapKey(taskListsByNativeThread, fromId, toId);
          yield* moveRefMapKey(lastTurnRouteByNativeThread, fromId, toId);
          yield* moveRefMapKey(pendingBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(awaitedBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(userActionBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(wakeEligibleBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(opaqueBackgroundTaskReplayTombstonesByNativeThread, fromId, toId);
          yield* moveRefMapKey(wakeBuffers, fromId, toId);
          yield* moveRefMapKey(requestedContinuations, fromId, toId);
          yield* Ref.update(absorbedWakes, (current) => {
            if (!current.has(fromId)) return current;
            const updated = new Set(current);
            updated.delete(fromId);
            updated.add(toId);
            return updated;
          });
          const adoptedThread = yield* sessionEvents.adoptRememberedThread(fromId, toId);
          yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = userTurns.get(fromId);
            const threadReports = reports.get(fromId);
            if (turn === undefined && threadReports === undefined) return { userTurns, reports };
            const nextTurns = new Map(userTurns);
            if (turn !== undefined) {
              nextTurns.delete(fromId);
              nextTurns.set(toId, turn);
            }
            const nextReports = new Map(reports);
            if (threadReports !== undefined) {
              nextReports.delete(fromId);
              nextReports.set(toId, threadReports);
            }
            return { userTurns: nextTurns, reports: nextReports };
          });
          yield* Ref.update(claudeMonitors, (current) => {
            let changed = false;
            const tasks = new Map(current.tasks);
            for (const [taskId, task] of tasks) {
              if (task.nativeThreadId !== fromId) continue;
              tasks.set(taskId, { ...task, nativeThreadId: toId });
              changed = true;
            }
            return changed ? { ...current, tasks } : current;
          });
          if (adoptedThread !== undefined) {
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CLAUDE_PROVIDER,
              providerThread: {
                ...adoptedThread,
                updatedAt: yield* DateTime.now,
              },
            });
          }
        });
        const runtimeContext = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(runtimeContext);

        const persistAttachmentBudget = Effect.fnUntraced(function* (nativeThreadId: string) {
          const resolvedNativeThreadId = resolveAdoptedNativeThreadId(nativeThreadId);
          const providerThread = yield* sessionEvents.lastProviderThread(resolvedNativeThreadId);
          if (providerThread === undefined) return;
          const active = yield* Ref.get(activeTurn);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: {
              ...providerThread,
              status:
                active?.nativeThreadId === resolvedNativeThreadId
                  ? "active"
                  : providerThread.status,
              updatedAt: yield* DateTime.now,
            },
          });
        });

        // This runs for individual stream updates within the turn span.
        const emitContextUsage = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          event: ClaudeContextUsageEvent,
        ) {
          const tokenUsage = context.contextUsage(
            event,
            claudeContextWindow(context.input.modelSelection),
            yield* DateTime.now,
          );
          if (tokenUsage === undefined) return;
          if ("inputTokens" in tokenUsage) {
            // The adopted summary and its replayed tail can already exceed the trigger.
            // Count growth against the remaining space, starting at Claude's first measurement.
            const adoptedCompaction = adoptedCompactions.get(context.nativeThreadId);
            if (adoptedCompaction !== undefined) {
              adoptedCompaction.inputTokens ??= tokenUsage.inputTokens;
              if (
                shouldPrepareBackgroundCompaction(
                  tokenUsage,
                  autoCompactThresholds.get(context.nativeThreadId),
                  adoptedCompaction.inputTokens,
                )
              )
                adoptedCompactions.delete(context.nativeThreadId);
            }
          }
          // Marked before any await, so concurrent usage updates start one read.
          if (!("autoCompactThreshold" in tokenUsage) && !autoCompactThresholdReads.has(context)) {
            autoCompactThresholdReads.add(context);
            const live = yield* Ref.get(queryContext);
            const nativeThreadId = context.nativeThreadId;
            if (
              !(yield* backgroundCompactionEnabled) ||
              live?.nativeThreadId !== nativeThreadId ||
              live.query.autoCompactThreshold === undefined
            ) {
              autoCompactThresholdReads.delete(context);
            } else {
              const queryIdentity = live.selection.queryIdentity;
              yield* live.query.autoCompactThreshold.pipe(
                Effect.timeout("15 seconds"),
                Effect.flatMap((threshold) =>
                  Effect.gen(function* () {
                    // Another process or a selection applied meanwhile makes the answer stale.
                    const current = yield* Ref.get(queryContext);
                    if (
                      current?.query !== live.query ||
                      live.selection.queryIdentity !== queryIdentity
                    ) {
                      return yield* Effect.fail("stale");
                    }
                    if (threshold === undefined) autoCompactThresholds.delete(nativeThreadId);
                    else autoCompactThresholds.set(nativeThreadId, threshold);
                  }),
                ),
                // Tried again on the turn's next usage.
                Effect.tapCause(() => Effect.sync(() => autoCompactThresholdReads.delete(context))),
                Effect.ignore,
                Effect.forkIn(sessionScope),
              );
            }
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            // A worktree handoff settles this snapshot, so it carries the message cursor.
            providerTurn: {
              ...providerTurnPayload({ context, status: "running", completedAt: null }),
              tokenUsage,
            },
          });
          return tokenUsage.usedTokens;
        });

        // Claude has no recovered frame; the next assistant message proves recovery.
        // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
        const completeProviderRetry = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          updatedAt: DateTime.Utc,
        ) {
          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry === undefined) {
            return;
          }
          yield* Fiber.interrupt(providerRetry.expiryWatch);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: makeProviderRetryTurnItem({
              driver: CLAUDE_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              itemOrdinal: providerRetry.itemOrdinal,
              failure: providerRetry.failure,
              retry: providerRetry.retry,
              status: "completed",
              startedAt: providerRetry.startedAt,
              updatedAt,
            }),
          }).pipe(Effect.withSpan("ClaudeAdapter.completeProviderRetry"));
        });

        // A hung request can take many minutes per attempt, so the budget is silence since
        // the latest attempt. The CLI's own max_retries bounds a run of quick failed attempts.
        const failExpiredProviderRetry = Effect.fn("ClaudeAdapter.failExpiredProviderRetry")(
          function* (context: ActiveClaudeTurnContext, attemptAt: DateTime.Utc) {
            const currentRetry = Effect.gen(function* () {
              const retry = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
              return (yield* Ref.get(activeTurn)) === context ? retry : undefined;
            });
            const retry = yield* currentRetry;
            if (retry?.lastAttemptAt !== attemptAt) return;
            // Once the stop is sent, a later attempt in the same window must not skip forced settlement.
            yield* failStalledTurn(
              context,
              { ...retry.failure, retryable: false },
              Effect.map(currentRetry, (current) => current?.startedAt === retry.startedAt),
            );
          },
        );

        // Partial messages are on, so a started prompt or a sent request streams within seconds.
        // A gateway can hold the request open without ever letting the CLI time out and retry.
        const failUnansweredRequest = Effect.fn("ClaudeAdapter.failUnansweredRequest")(function* (
          context: ActiveClaudeTurnContext,
          since: DateTime.Utc,
        ) {
          const isUnanswered = Effect.map(
            Ref.get(activeTurn),
            (active) => active === context && context.unansweredRequestSince === since,
          );
          if (!(yield* isUnanswered)) return;
          yield* failStalledTurn(
            context,
            makeProviderFailure({
              class: "transport_error",
              code: "claude_request_unanswered",
              message: `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`,
              retryable: false,
            }),
            // Once the stop is sent, a frame clearing the silence must not skip forced settlement.
            Effect.map(Ref.get(activeTurn), (active) => active === context),
          );
        });

        const clearUnansweredRequestWatch = (context: ActiveClaudeTurnContext) => {
          const watch = context.unansweredRequestWatch;
          context.unansweredRequestWatch = undefined;
          return watch === undefined ? Effect.void : Fiber.interrupt(watch);
        };

        const failStalledTurn = Effect.fn("ClaudeAdapter.failStalledTurn")(function* (
          context: ActiveClaudeTurnContext,
          failure: OrchestrationV2ProviderFailure,
          stillStalled: Effect.Effect<boolean>,
        ) {
          // A user Stop already in flight keeps its interrupted outcome.
          if ((yield* Ref.get(interruptedTurns)).has(context.providerTurnId)) return;
          context.retryBudgetFailure = failure;
          const liveQuery = yield* Ref.get(queryContext);
          yield* interruptTurn({
            providerThread: context.input.providerThread,
            providerTurnId: context.providerTurnId,
          }).pipe(
            Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.claude-retry-budget-stop-failed", { cause }),
            ),
          );
          if (liveQuery === null || !(yield* stillStalled)) return;
          // The CLI did not confirm the stop; settle the turn without it.
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === liveQuery.query ? [true, null] : [false, current],
          );
          if (!ownedLiveQuery) return;
          liveQuery.stopping = true;
          yield* liveQuery.query.close.pipe(
            Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            Effect.ignore,
          );
          yield* finalizeActiveTurnAfterQueryExit(liveQuery);
          yield* endSubagentCallsOfClosedQuery(liveQuery.nativeThreadId, "interrupted");
          yield* Deferred.succeed(liveQuery.closed, undefined);
        });

        // `claude --resume` shows the native title. A failed or timed-out rename forgets the
        // applied title so the next turn, even after a restart, sends it again.
        const applySessionTitle = Effect.fn("ClaudeAdapter.applySessionTitle")(function* (
          query: ClaudeAgentSdkQuerySession,
          nativeThreadId: string,
          title: string,
        ) {
          if (nativeSession(nativeThreadId).appliedTitle === title) return;
          const renamed = yield* query
            .renameSession(title)
            .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
          const resolvedNativeThreadId = resolveAdoptedNativeThreadId(nativeThreadId);
          const state = nativeSession(resolvedNativeThreadId);
          if (renamed) state.appliedTitle = title;
          else delete state.appliedTitle;
          const remembered = yield* sessionEvents.lastProviderThread(resolvedNativeThreadId);
          if (remembered !== undefined) {
            yield* rememberProviderThread(remembered);
          }
        });

        const rosterForNativeThread = (
          all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
          nativeThreadId: string,
        ): Map<string, OrchestrationV2PendingBackgroundTask> =>
          all.get(nativeThreadId) ?? new Map<string, OrchestrationV2PendingBackgroundTask>();

        const hasPendingBackgroundTaskOnNativeThread = (nativeThreadId: string, taskId: string) =>
          Ref.get(pendingBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => rosterForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const taskIdSetForNativeThread = (
          all: ReadonlyMap<string, Set<string>>,
          nativeThreadId: string,
        ): Set<string> => all.get(nativeThreadId) ?? new Set<string>();

        const addTaskIdsToNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          Ref.update(ref, (current) => {
            if (taskIds.length === 0) {
              return current;
            }
            const next = new Set(taskIdSetForNativeThread(current, nativeThreadId));
            let changed = false;
            for (const taskId of taskIds) {
              if (!next.has(taskId)) {
                next.add(taskId);
                changed = true;
              }
            }
            return changed ? new Map(current).set(nativeThreadId, next) : current;
          });

        const clearTaskIdFromNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.update(ref, (current) => {
            const existing = taskIdSetForNativeThread(current, nativeThreadId);
            if (!existing.has(taskId)) {
              return current;
            }
            const next = new Set(existing);
            next.delete(taskId);
            const updated = new Map(current);
            if (next.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, next);
            }
            return updated;
          });

        const clearNativeThreadTaskIdSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
        ) =>
          Ref.update(ref, (current) => {
            if (!current.has(nativeThreadId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        const isWakeEligibleOpaqueBackgroundTaskOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(wakeEligibleBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const isKnownOpaqueBackgroundTaskOnNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
            if (yield* hasPendingBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            if (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            return yield* hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread(
              nativeThreadId,
              taskId,
            );
          });

        const markWakeEligibleOpaqueBackgroundTasks = (
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          addTaskIdsToNativeThreadSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
            taskIds,
          );

        const consumeWakeEligibilityForBufferedNotification =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              [taskId],
            );
          });

        const clearOpaqueBackgroundTaskReplayTombstone = (nativeThreadId: string, taskId: string) =>
          clearTaskIdFromNativeThreadSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
            taskId,
          );

        const releaseHeldTurnNotifications = Effect.fnUntraced(function* (
          nativeThreadId: string,
          answered?: SDKMessage,
          skipTurnId?: OrchestrationV2ProviderTurn["id"],
        ) {
          const held = heldTurnNotificationsByNativeThread.get(nativeThreadId);
          if (held === undefined) return;
          // A task-notification result answers only the held notice of its run; one naming no run
          // (a Monitor event) answers only notices from a CLI that reports no run ids.
          const wake =
            answered !== undefined && isClaudeTaskNotificationOriginResult(answered)
              ? answered.origin
              : undefined;
          const released = [...held.entries()].flatMap(([taskId, entry]) =>
            entry.providerTurnId !== skipTurnId &&
            (wake === undefined || entry.runId === wake.runId)
              ? [taskId]
              : [],
          );
          for (const taskId of released) held.delete(taskId);
          if (held.size === 0) heldTurnNotificationsByNativeThread.delete(nativeThreadId);
          for (const taskId of released) {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
          }
        });

        // Untraced with roster emission: this runs for each streamed roster update.
        const owedWakeTasksForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const previous = yield* sessionEvents.lastProviderThread(nativeThreadId);
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const tasks: OrchestrationV2PendingBackgroundTask[] = [];
          const held = Array.from(
            heldTurnNotificationsByNativeThread.get(nativeThreadId)?.values() ?? [],
            (entry) => entry.task,
          );
          for (const task of [...(previous?.pendingBackgroundTasks ?? []), ...held]) {
            if (
              !tasks.some((owed) => owed.taskId === task.taskId) &&
              !roster.has(task.taskId) &&
              (yield* isKnownOpaqueBackgroundTaskOnNativeThread(nativeThreadId, task.taskId))
            ) {
              // The work ended, so only its wake is owed; nobody has to act any more.
              const { needsUserAction: _ended, ...owed } = task;
              tasks.push(owed);
            }
          }
          // A background subagent's notice reaches the agent only through the continuation it
          // requested, so the thread still has work until that continuation starts.
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch !== undefined && latch.retired === null) {
            const subagents = yield* Ref.get(sessionSubagentsByTaskId);
            for (const entry of (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []) {
              if (entry.type !== "system" || entry.subtype !== "task_notification") continue;
              const registered = subagents.get(entry.task_id);
              if (registered === undefined || tasks.some((owed) => owed.taskId === entry.task_id))
                continue;
              // Not "subagent": the Agent has ended, so it must not count as running.
              tasks.push({
                taskId: entry.task_id,
                kind: "background_task",
                ...(registered.task.title ? { description: registered.task.title } : {}),
              });
            }
          }
          return tasks;
        });

        const emitProviderThreadRoster = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly status?: OrchestrationV2ProviderThread["status"];
        }) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const awaitedTaskIds = taskIdSetForNativeThread(
            yield* Ref.get(awaitedBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const userActionTaskIds = taskIdSetForNativeThread(
            yield* Ref.get(userActionBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const owedWakeTasks = yield* owedWakeTasksForNativeThread(input.nativeThreadId);
          const now = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: session.id,
            ...(input.status === undefined ? {} : { status: input.status }),
            pendingBackgroundTasks: [
              ...publishedPendingBackgroundTasks(
                input.nativeThreadId,
                roster,
                awaitedTaskIds,
                userActionTaskIds,
              ),
              ...owedWakeTasks,
            ],
            ...(goalsByNativeThread.has(input.nativeThreadId)
              ? { goal: goalsByNativeThread.get(input.nativeThreadId) ?? null }
              : {}),
            updatedAt: now,
          };
          yield* rememberProviderThread(providerThread);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread,
            pendingBackgroundWork: owedWakeTasks.length > 0,
          });
        });

        const trackClaudeGoal = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly context: ActiveClaudeTurnContext;
          readonly message: SDKMessage;
        }) {
          const current = goalsByNativeThread.get(input.nativeThreadId) ?? null;
          if (
            current?.status === "active" &&
            input.message.type === "assistant" &&
            input.message.parent_tool_use_id === null &&
            input.message.message.model !== "<synthetic>"
          ) {
            goalCheckedTurns.add(input.context.providerTurnId);
          }
          // Claude Code overrode a blocking Stop hook to end the turn; the goal was not judged met.
          if (
            input.message.type === "system" &&
            input.message.subtype === "notification" &&
            input.message.key === "stop-hook-block-cap"
          ) {
            goalCheckedTurns.delete(input.context.providerTurnId);
          }
          const next = nextClaudeGoal(current, input.message, yield* DateTime.now);
          if (next === undefined || providerGoalsEqual(current, next)) return;
          goalsByNativeThread.set(input.nativeThreadId, next);
          const providerThread = yield* sessionEvents.lastProviderThread(input.nativeThreadId);
          if (providerThread === undefined) return;
          const updated = { ...providerThread, goal: next, updatedAt: yield* DateTime.now };
          yield* rememberProviderThread(updated);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: updated,
          });
        });

        const rememberOpaqueTasks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
          tasks.length === 0
            ? Effect.void
            : Ref.update(lastKnownOpaqueTasks, (current) => {
                const updated = new Map(current);
                for (const task of tasks) updated.set(task.taskId, task);
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              }).pipe(
                Effect.andThen(
                  Ref.update(listedBackgroundTaskIds, (current) => {
                    if (tasks.every((task) => current.has(task.taskId))) return current;
                    const updated = new Set(current);
                    for (const task of tasks) updated.add(task.taskId);
                    for (const oldest of updated) {
                      if (updated.size <= LISTED_BACKGROUND_TASK_IDS_MAX) break;
                      updated.delete(oldest);
                    }
                    return updated;
                  }),
                ),
              );

        const replacePendingBackgroundTasks =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            nativeThreadId: string,
            tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
          ) {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              const updated = new Map(current);
              if (tasks.length === 0) {
                updated.delete(nativeThreadId);
              } else {
                updated.set(
                  nativeThreadId,
                  new Map(
                    tasks.map((task) => {
                      const previous = current.get(nativeThreadId)?.get(task.taskId);
                      return [task.taskId, { ...previous, ...task }] as const;
                    }),
                  ),
                );
              }
              return updated;
            });
            yield* rememberOpaqueTasks(tasks);
            if (tasks.length > 0) {
              yield* markWakeEligibleOpaqueBackgroundTasks(
                nativeThreadId,
                tasks.map((task) => task.taskId),
              );
            }
            const listed = new Set(tasks.map((task) => task.taskId));
            const keepListed = (current: Map<string, Set<string>>) => {
              const marked = current.get(nativeThreadId);
              if (marked === undefined) return current;
              const kept = new Set([...marked].filter((taskId) => listed.has(taskId)));
              if (kept.size === marked.size) return current;
              const updated = new Map(current);
              if (kept.size === 0) updated.delete(nativeThreadId);
              else updated.set(nativeThreadId, kept);
              return updated;
            };
            yield* Ref.update(awaitedBackgroundTasksByNativeThread, keepListed);
            yield* Ref.update(userActionBackgroundTasksByNativeThread, keepListed);
          });

        const upsertPendingBackgroundTask =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            nativeThreadId: string,
            task: OrchestrationV2PendingBackgroundTask,
          ) {
            const startedWait = yield* Ref.modify(
              pendingBackgroundTasksByNativeThread,
              (current) => {
                const roster = new Map(rosterForNativeThread(current, nativeThreadId));
                const previous = roster.get(task.taskId);
                const startedWait =
                  task.kind === "monitor"
                    ? previous?.kind !== "monitor"
                    : task.kind === "command" &&
                      previous?.command === undefined &&
                      isClaudeSleepTimer(task.command);
                roster.set(task.taskId, task);
                return [startedWait, new Map(current).set(nativeThreadId, roster)] as const;
              },
            );
            if (startedWait) {
              yield* addTaskIdsToNativeThreadSet(
                awaitedBackgroundTasksByNativeThread,
                nativeThreadId,
                [task.taskId],
              );
            }
            yield* rememberOpaqueTasks([task]);
            yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [task.taskId]);
          });

        const clearPendingBackgroundTask = (nativeThreadId: string, taskId: string) =>
          Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
            const roster = rosterForNativeThread(current, nativeThreadId);
            if (!roster.has(taskId)) {
              return [false, current] as const;
            }
            const nextRoster = new Map(roster);
            nextRoster.delete(taskId);
            const updated = new Map(current);
            if (nextRoster.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, nextRoster);
            }
            return [true, updated] as const;
          }).pipe(
            Effect.tap(() =>
              Effect.all([
                clearTaskIdFromNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  taskId,
                ),
                clearTaskIdFromNativeThreadSet(
                  userActionBackgroundTasksByNativeThread,
                  nativeThreadId,
                  taskId,
                ),
              ]),
            ),
          );

        const clearPendingBackgroundTasksForNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* clearNativeThreadTaskIdSet(awaitedBackgroundTasksByNativeThread, nativeThreadId);
            yield* clearNativeThreadTaskIdSet(
              userActionBackgroundTasksByNativeThread,
              nativeThreadId,
            );
            yield* endClaudeMonitorTasks((_taskId, task) => task.nativeThreadId === nativeThreadId);
          });

        const forgetAbsorbedWake = (nativeThreadId: string) =>
          Ref.update(absorbedWakes, (current) => {
            if (!current.has(nativeThreadId)) return current;
            const updated = new Set(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        const clearWakeStateForNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            yield* clearWakeReports(nativeThreadId);
            yield* Ref.update(wakeBuffers, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* Ref.update(requestedContinuations, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* forgetAbsorbedWake(nativeThreadId);
          });

        const releaseContinuationLatch = (nativeThreadId: string) =>
          Ref.update(requestedContinuations, (current) => {
            if (!current.has(nativeThreadId)) return current;
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        // Claude runs one root turn at a time, so a user turn's result also ends a wake turn it
        // folded in. The continuation replays that wake's buffered frames but gets no result of its own.
        const markAbsorbedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch !== undefined && latch.retired !== null) {
            yield* releaseContinuationLatch(nativeThreadId);
            return;
          }
          const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          const lastResult = messages.findLastIndex((entry) => entry.type === "result");
          if (!messages.slice(lastResult + 1).some(isClaudeRootTurnFrame)) return;
          yield* Ref.update(absorbedWakes, (current) => new Set(current).add(nativeThreadId));
          if (latch !== undefined && latch.end === undefined) {
            yield* Ref.update(requestedContinuations, (current) =>
              new Map(current).set(nativeThreadId, {
                ...latch,
                end: messages.findLast(isClaudeRootTurnFrame),
              }),
            );
          }
        });

        // The SDK emits no initial roster; reset roster and wake eligibility when opening a live query.
        const resetBackgroundTaskStateForNativeThreadProcess = Effect.fnUntraced(function* (
          nativeThreadId: string,
          options?: {
            readonly status?: OrchestrationV2ProviderThread["status"];
            /** The process exited on its own, taking work whose outcome had not reached the agent. */
            readonly exitedUnexpectedly?: boolean;
            /** Nothing will replay the buffered wakes, so they are reported as lost too. */
            readonly dropWakes?: boolean;
          },
        ) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const hadRoster = roster.size > 0;
          const remembered = yield* sessionEvents.lastProviderThread(nativeThreadId);
          const hadPersistedRoster = (remembered?.pendingBackgroundTasks?.length ?? 0) > 0;
          const priorOpaqueTombstones = taskIdSetForNativeThread(
            yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
            nativeThreadId,
          );
          const bufferedTaskNotificationIds = new Set<string>();
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          if (buffered !== undefined && options?.dropWakes !== true) {
            for (const message of buffered.messages) {
              if (message.type === "system" && message.subtype === "task_notification") {
                bufferedTaskNotificationIds.add(message.task_id);
              }
            }
          }
          const preservedOpaqueTombstones = [...priorOpaqueTombstones].filter((taskId) =>
            bufferedTaskNotificationIds.has(taskId),
          );
          // Idle outcomes reach Claude only through a wake; a requested one still delivers its buffer.
          const wakeRequested = (yield* Ref.get(requestedContinuations)).has(nativeThreadId);
          const lostBackgroundTasks =
            options?.exitedUnexpectedly === true
              ? [
                  ...claudePendingBackgroundTasksFromRoster(
                    roster,
                    taskIdSetForNativeThread(
                      yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                      nativeThreadId,
                    ),
                  ),
                  ...(yield* owedWakeTasksForNativeThread(nativeThreadId)),
                ].filter((task) => !(wakeRequested && bufferedTaskNotificationIds.has(task.taskId)))
              : [];
          if (options?.dropWakes) yield* clearWakeStateForNativeThread(nativeThreadId);
          scheduledWakeupsByNativeThread.delete(nativeThreadId);
          sessionCronsByNativeThread.delete(nativeThreadId);
          possibleEarlyWakeNativeThreads.delete(nativeThreadId);
          heldTurnNotificationsByNativeThread.delete(nativeThreadId);
          yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
          yield* clearNativeThreadTaskIdSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
          );
          yield* clearNativeThreadTaskIdSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
          );
          if (preservedOpaqueTombstones.length > 0) {
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              preservedOpaqueTombstones,
            );
          }
          if (remembered === undefined) {
            return;
          }
          if (lostBackgroundTasks.length > 0 && remembered.appThreadId !== null) {
            yield* emitProviderEvent({
              type: "background_work.lost",
              driver: CLAUDE_PROVIDER,
              threadId: remembered.appThreadId,
              providerThreadId: remembered.id,
              tasks: lostBackgroundTasks,
            });
          }
          if (!hadRoster && !hadPersistedRoster) {
            return;
          }
          const activeContext = yield* Ref.get(activeTurn);
          const status =
            options?.status ??
            (activeContext === null
              ? ("idle" as const)
              : remembered.status === "idle"
                ? ("active" as const)
                : remembered.status);
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: remembered,
            status,
          });
        });

        const claudeSubagentIds = (context: ActiveClaudeTurnContext, taskId: string) => ({
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}`,
          }),
          childRootNodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:thread-root`,
          }),
          childThreadId: idAllocator.derive.subagentThread({
            driver: CLAUDE_PROVIDER,
            nativeThreadId: `${context.input.providerThread.id}:${taskId}`,
          }),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:subagent`,
          }),
        });

        const resolveItemOrdinal = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });
        const runtimeRequests = makeClaudeRuntimeRequests(
          idAllocator,
          emitProviderEvent,
          resolveItemOrdinal,
        );

        const providerTurnPayload = (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc | null;
        }): OrchestrationV2ProviderTurn => ({
          id: input.context.providerTurnId,
          providerThreadId: input.context.input.providerThread.id,
          nodeId: input.context.input.rootNodeId,
          runAttemptId: input.context.input.attemptId,
          nativeTurnRef: {
            driver: CLAUDE_PROVIDER,
            nativeId: input.context.nativeMessageCursor ?? input.context.nativeTurnId,
            strength: "weak",
          },
          ordinal: input.context.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...(input.context.executedModel === undefined
            ? {}
            : { model: input.context.executedModel }),
        });

        // A `context: fork` skill, or a foreground subagent whose replies were never streamed,
        // leaves no model on any frame; only its transcript records it, written once it finishes.
        const transcriptModel = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nativeThreadId: string,
          taskId: string,
        ) {
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.model !== null ||
            registered.task.status === "running"
          ) {
            return undefined;
          }
          const model = yield* queryRunner
            .subagentModel({
              sessionId: nativeThreadId,
              agentId: taskId,
              dir: context.input.runtimePolicy.cwd,
              environment: adapterOptions.environment,
              threadId: context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-model-lookup-failed", {
                  taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          return model === null || model === "<synthetic>"
            ? undefined
            : canonicalClaudeSubagentModel(modelCatalog, model);
        });

        // Resume frames reference the launch call, but task_started names SendMessage; recover the mapping from CLI storage.
        const recoverResumedClaudeSubagent = Effect.fnUntraced(function* (resume: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
          readonly title: string;
        }) {
          if (
            resume.toolUseId === undefined ||
            findToolCall(resume.context, resume.toolUseId) === undefined ||
            resume.context.subagentsByTaskId.has(resume.taskId) ||
            (yield* Ref.get(sessionSubagentsByTaskId)).has(resume.taskId)
          ) {
            return;
          }
          const launchToolUseId = yield* queryRunner
            .subagentLaunchToolUseId({
              sessionId: resume.nativeThreadId,
              agentId: resume.taskId,
              dir: resume.context.input.runtimePolicy.cwd,
              environment: adapterOptions.environment,
              threadId: resume.context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-launch-lookup-failed", {
                  taskId: resume.taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          if (launchToolUseId === null || launchToolUseId === resume.toolUseId) {
            return;
          }
          const ids = claudeSubagentIds(resume.context, resume.taskId);
          const now = yield* DateTime.now;
          const subagent: ActiveClaudeSubagent = {
            nativeTaskType: undefined,
            confirmedOutcome: undefined,
            childThread: null,
            task: {
              id: ids.nodeId,
              threadId: resume.context.input.threadId,
              runId: resume.context.input.runId,
              parentNodeId: resume.context.input.rootNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: CLAUDE_PROVIDER,
              providerInstanceId: resume.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: ids.childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: resume.taskId,
                strength: "strong",
              },
              prompt: "",
              title: resume.title,
              model: null,
              result: null,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            rootNodeId: resume.context.input.rootNodeId,
            childThreadId: ids.childThreadId,
            childRootNodeId: ids.childRootNodeId,
            turnItemId: ids.turnItemId,
            turnItemOrdinal: yield* resolveItemOrdinal(
              resume.context,
              `task:${resume.taskId}:subagent`,
            ),
            providerTurnId: resume.context.providerTurnId,
            runToolUseId: launchToolUseId,
            effort: undefined,
            nextChildItemOrdinal: 100,
            resultNativeItemId: `task:${resume.taskId}:result`,
            resultItemOrdinal: null,
            lastAssistantText: null,
            lastAssistantMessageId: null,
          };
          yield* Ref.update(sessionSubagentsByTaskId, (current) =>
            new Map(current).set(resume.taskId, subagent),
          );
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            new Map(current).set(launchToolUseId, resume.taskId),
          );
        });

        const withWorkflowMemberThreadIds = (
          workflow: OrchestrationV2SubagentWorkflow,
          coordinatorChildThreadId: ThreadId,
        ): OrchestrationV2SubagentWorkflow => ({
          ...workflow,
          agents: workflow.agents.map((member) => ({
            ...member,
            childThreadId: idAllocator.derive.subagentThread({
              driver: CLAUDE_PROVIDER,
              nativeThreadId: `${coordinatorChildThreadId}:agent:${member.index}`,
            }),
          })),
        });

        const emitSubagentConversationMessage = Effect.fnUntraced(function* (input: {
          readonly nativeItemId: string;
          readonly threadId: ThreadId;
          readonly senderThreadId?: ThreadId;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly role: "user" | "assistant";
          readonly text: string;
          readonly workflowScript?: boolean;
          readonly ordinal: number;
          readonly now: DateTime.Utc;
        }) {
          const artifacts = makeSubagentConversationArtifacts({
            messageId: idAllocator.derive.messageFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            turnItemId: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            threadId: input.threadId,
            ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
            rootNodeId: input.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeItemId,
              strength: "strong",
            },
            role: input.role,
            text: input.text,
            ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
            ordinal: input.ordinal,
            now: input.now,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CLAUDE_PROVIDER,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        const projectClaudeWorkflowMembers = Effect.fnUntraced(function* (input: {
          readonly coordinator: ActiveClaudeSubagent;
          readonly workflow: OrchestrationV2SubagentWorkflow;
          readonly runningMembersOnly?: boolean;
        }) {
          const parentThread = input.coordinator.childThread;
          const taskId = input.coordinator.task.nativeTaskRef?.nativeId;
          if (parentThread === null || taskId === undefined || taskId === null) return;
          const now = yield* DateTime.now;
          const seen = yield* Ref.get(workflowMemberStates);
          const transcriptDir = input.workflow.runHandles?.transcriptDir;
          const membersWithMetadata = input.workflow.agents.slice();

          for (const [memberIndex, member] of input.workflow.agents.entries()) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            const memberKey = `${input.coordinator.childThreadId}:agent:${member.index}`;
            const previous = seen.get(memberKey);
            const stopRequestedAt = workflowStops.get(taskId)?.requestedAt;
            const status =
              (member.state === "queued" || member.state === "running") &&
              input.coordinator.task.status !== "running"
                ? input.coordinator.task.status
                : member.state === "queued"
                  ? "pending"
                  : member.stopped === true
                    ? "cancelled"
                    : member.state;
            const settled = status !== "pending" && status !== "running";
            if (input.runningMembersOnly === true && status !== "running") continue;
            const prompt = member.prompt ?? member.label;
            const model = member.model ?? parentThread.modelSelection.model;
            const attempt = member.attempt ?? previous?.attempt ?? 1;
            const restarted = previous !== undefined && attempt > previous.attempt;
            const createdAt = previous?.createdAt ?? now;
            const startedAt =
              status === "pending"
                ? null
                : member.startedAt !== undefined
                  ? DateTime.makeUnsafe(member.startedAt)
                  : ((restarted ? null : previous?.startedAt) ??
                    (status === "running" ? now : null));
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
              (input.coordinator.task.status === "running"
                ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
                : restarted || previous?.finalTranscriptRead !== true);
            const readLiveTranscript =
              ownsTranscript &&
              status === "running" &&
              transcriptDir !== undefined &&
              agentId !== undefined;
            if (!changed && !readTranscript && !readLiveTranscript) continue;

            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: memberKey,
            });
            const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: `${memberKey}:thread-root`,
            });
            const childThreadId = member.childThreadId;
            if (childThreadId === undefined) continue;

            if (
              previous === undefined ||
              previous.label !== member.label ||
              previous.model !== model
            ) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: makeSubagentChildThread({
                  parentThread,
                  childThreadId,
                  parentNodeId: nodeId,
                  activeProviderThreadId: null,
                  providerInstanceId: parentThread.providerInstanceId,
                  modelSelection: { instanceId: parentThread.providerInstanceId, model },
                  title: member.label,
                  now: createdAt,
                  createdBy: "agent",
                  creationSource: "provider",
                }),
              });
            }
            if (previous === undefined || previous.prompt !== prompt) {
              yield* emitSubagentConversationMessage({
                nativeItemId: `${memberKey}:prompt`,
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                role: "user",
                text: prompt,
                ordinal: 100,
                now,
              });
            }

            const task = {
              id: nodeId,
              threadId: parentThread.id,
              runId: null,
              parentNodeId: input.coordinator.childRootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: parentThread.providerInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: memberKey,
                strength: "strong" as const,
              },
              prompt,
              title: member.label,
              model,
              status,
              result: member.result ?? null,
              startedAt,
              completedAt,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;

            const nodeBase = {
              runId: null,
              status,
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            if (changed) {
              for (const node of [
                {
                  ...nodeBase,
                  id: nodeId,
                  threadId: parentThread.id,
                  parentNodeId: input.coordinator.childRootNodeId,
                  rootNodeId: input.coordinator.childRootNodeId,
                  kind: "subagent" as const,
                },
                {
                  ...nodeBase,
                  id: childRootNodeId,
                  threadId: childThreadId,
                  parentNodeId: null,
                  rootNodeId: childRootNodeId,
                  kind: "root_turn" as const,
                },
              ]) {
                yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
              }
              yield* emitProviderEvent({
                type: "subagent.updated",
                driver: CLAUDE_PROVIDER,
                subagent: task,
              });
            }

            const toolCalls = previous?.toolCalls ?? new Map<string, ActiveClaudeToolCall>();
            let nextItemOrdinal = previous?.nextItemOrdinal ?? 100;
            const target: ClaudeSubagentProjectionTarget = {
              childThreadId,
              childRootNodeId,
              nextOrdinal: () => ++nextItemOrdinal,
              toolCalls,
              stopRequestedAt,
            };
            const endOpenToolCalls = Effect.fnUntraced(function* () {
              if (toolCalls.size === 0) return;
              yield* toolExecution.end({
                toolCalls: [...toolCalls.values()],
                status: "interrupted",
                completedAt: now,
              });
              toolCalls.clear();
            });
            if (restarted) yield* endOpenToolCalls();
            // Retries can rewrite transcripts past the cursor; rereading from zero repeats only already shown items.
            let transcriptCursor =
              previous === undefined || restarted || previous.agentId !== agentId
                ? initialWorkflowAgentTranscriptCursor
                : previous.transcriptCursor;
            let transcriptMetadata =
              previous === undefined || restarted || previous.agentId !== agentId
                ? {}
                : previous.transcriptMetadata;
            let textShown = !restarted && previous?.textShown === true;
            let resultShown = !restarted && previous?.resultShown === true;
            let turnEnded = !restarted && previous?.turnEnded === true;
            let transcriptRead = false;
            let lastReadAt = now;
            // Pre-tool text is not the reply; wait for turn end.
            const awaitingReply = () => settled && transcriptRead && !turnEnded && !resultShown;
            const flushWindowLeft = (at: DateTime.Utc) =>
              completedAt === null
                ? 0
                : WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS -
                  (DateTime.toEpochMillis(at) - DateTime.toEpochMillis(completedAt));
            // Drain capped reads; settled replies can lie beyond the cap.
            let transcriptDrained = true;
            // The reply folds across reads: Claude can write a message's later blocks after the first was shown.
            const shownReply =
              previous === undefined || restarted || previous.agentId !== agentId
                ? undefined
                : previous.reusedReply;
            let reusedReply = shownReply;
            if (
              (readTranscript || readLiveTranscript) &&
              transcriptDir !== undefined &&
              agentId !== undefined
            ) {
              const readNext = (cursor: WorkflowAgentTranscriptCursor) =>
                readWorkflowAgentTranscript({
                  transcriptDir,
                  agentId,
                  cursor,
                  ...(adapterOptions.environment.CLAUDE_CONFIG_DIR === undefined
                    ? {}
                    : {
                        configDir: path.resolve(
                          session.cwd,
                          adapterOptions.environment.CLAUDE_CONFIG_DIR,
                        ),
                      }),
                }).pipe(Effect.option);
              const drain = Effect.fnUntraced(function* () {
                lastReadAt = yield* DateTime.now;
                transcriptDrained = false;
                while (!transcriptDrained) {
                  const read = yield* readNext(transcriptCursor);
                  if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
                    return false;
                  if (Option.isNone(read)) break;
                  transcriptRead = true;
                  // A replaced or shortened file is read again from zero, so its reply starts over.
                  if (read.value.startOffset < transcriptCursor.offset) reusedReply = undefined;
                  const advanced = read.value.cursor.offset !== transcriptCursor.offset;
                  transcriptCursor = read.value.cursor;
                  transcriptMetadata = mergeWorkflowAgentMetadata(
                    read.value.lines,
                    transcriptMetadata,
                  );
                  for (const line of read.value.lines) {
                    if (!ownsTranscript) reusedReply = claudeTranscriptReply(reusedReply, line);
                    else if (yield* projectSubagentTranscriptLine(target, line)) textShown = true;
                    turnEnded = isClaudeTranscriptTurnEnd(line);
                  }
                  // A line longer than the cap can't advance; stop rather than spin.
                  transcriptDrained = !read.value.truncated || !advanced;
                }
                return true;
              });
              if (!(yield* drain())) return;
              // The coordinator sends no more frames; wait out the transcript flush before using the excerpt.
              // A reused reply waits without an excerpt too: only its transcript carries the closing block.
              const waitLeft = flushWindowLeft(lastReadAt);
              if (
                input.coordinator.task.status !== "running" &&
                awaitingReply() &&
                (member.result !== undefined || !ownsTranscript) &&
                waitLeft > 0
              ) {
                yield* Effect.sleep(waitLeft);
                if (!(yield* drain())) return;
              }
            }
            if (
              transcriptRead &&
              (transcriptMetadata.effort !== member.effort ||
                transcriptMetadata.speed !== member.speed)
            ) {
              membersWithMetadata[memberIndex] = {
                ...member,
                effort: transcriptMetadata.effort,
                speed: transcriptMetadata.speed,
              };
            }
            if (settled) {
              // Open calls receive no results after their member settles.
              yield* endOpenToolCalls();
              // A read that adds nothing to the reply leaves the shown message alone.
              const reply = reusedReply?.text === shownReply?.text ? undefined : reusedReply?.text;
              if (
                reply !== undefined ||
                (!textShown &&
                  !resultShown &&
                  member.result !== undefined &&
                  (!transcriptRead || flushWindowLeft(lastReadAt) <= 0))
              ) {
                // This id is the member's own, so a reused reply never takes the earlier thread's message.
                yield* emitSubagentConversationMessage({
                  nativeItemId: `${memberKey}:result:${attempt}`,
                  threadId: childThreadId,
                  rootNodeId: childRootNodeId,
                  role: "assistant",
                  text: reply ?? `Partial answer from workflow progress:\n\n${member.result}`,
                  ordinal: target.nextOrdinal(),
                  now,
                });
                if (reply === undefined) resultShown = true;
                else textShown = true;
              }
            }

            // A reused reply is final only at its turn end, so a block written after this read is still taken.
            const finalTranscriptRead =
              (!restarted && previous?.finalTranscriptRead === true) ||
              (readTranscript &&
                transcriptRead &&
                transcriptDrained &&
                textShown &&
                (ownsTranscript || turnEnded) &&
                input.coordinator.task.status !== "running");
            yield* Ref.update(workflowMemberStates, (current) =>
              new Map(current).set(memberKey, {
                status,
                attempt,
                agentId,
                result: member.result,
                label: member.label,
                prompt,
                model,
                transcriptReadAttempts:
                  (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) +
                  (readTranscript ? 1 : 0),
                finalTranscriptRead,
                transcriptCursor,
                transcriptMetadata,
                reusedReply: finalTranscriptRead ? undefined : reusedReply,
                nextItemOrdinal,
                toolCalls,
                textShown,
                turnEnded,
                resultShown,
                createdAt,
                startedAt,
                completedAt,
              }),
            );
          }
          if (
            membersWithMetadata.some((member, index) => member !== input.workflow.agents[index])
          ) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            input.coordinator.task = {
              ...input.coordinator.task,
              workflow: { ...input.workflow, agents: membersWithMetadata },
            };
            yield* emitProviderEvent({
              type: "subagent.updated",
              driver: CLAUDE_PROVIDER,
              subagent: input.coordinator.task,
            });
          }
        });

        // Claude throttles full workflow snapshots, so follow running members' transcripts between them.
        const followingWorkflowMemberTranscripts = new Set<string>();
        const followWorkflowMemberTranscripts = Effect.fnUntraced(function* (taskId: string) {
          if (followingWorkflowMemberTranscripts.has(taskId)) return;
          followingWorkflowMemberTranscripts.add(taskId);
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(CLAUDE_SUBAGENT_TRANSCRIPT_POLL);
              const running = yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  const coordinator = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                  if (
                    coordinator?.task.workflow === undefined ||
                    coordinator.task.status !== "running"
                  )
                    return false;
                  yield* projectClaudeWorkflowMembers({
                    coordinator,
                    workflow: coordinator.task.workflow,
                    runningMembersOnly: true,
                  });
                  return true;
                }),
              );
              if (!running) return;
            }
          }).pipe(
            Effect.ensuring(Effect.sync(() => followingWorkflowMemberTranscripts.delete(taskId))),
            Effect.forkIn(sessionScope),
          );
        });

        const confirmedSubagentOutcome = (task: OrchestrationV2Subagent | undefined) => {
          if (
            task === undefined ||
            task.completedAt === null ||
            (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
          )
            return;
          return { status: task.status, completedAt: task.completedAt, result: task.result };
        };

        const discardBufferedSubagentStarts = (
          nativeThreadId: string,
          taskId: string,
          outcome: SDKMessage,
        ) =>
          Ref.update(wakeBuffers, (current) => {
            const entry = current.get(nativeThreadId);
            if (entry === undefined) return current;
            const outcomeIndex = entry.messages.indexOf(outcome);
            const messages = entry.messages.filter(
              (buffered, index) =>
                !(
                  (outcomeIndex === -1 || index < outcomeIndex) &&
                  buffered.type === "system" &&
                  (buffered.subtype === "task_started" || buffered.subtype === "task_progress") &&
                  buffered.task_id === taskId
                ),
            );
            return messages.length === entry.messages.length
              ? current
              : new Map(current).set(nativeThreadId, { ...entry, messages });
          });

        // Claude Code records the effort a subagent ran at only in its transcript.
        const findSubagentTranscriptDir = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
        ) {
          const cwd = context.input.runtimePolicy.cwd;
          if (cwd === null) return undefined;
          const configured = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim();
          const configDir = configured ? path.resolve(cwd, configured) : undefined;
          const projectsDir = path.join(
            configDir ?? path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
          const projects = yield* fileSystem.readDirectoryEntries(projectsDir).pipe(
            Effect.map(directoryCandidateNames),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          );
          for (const group of claudeProjectsOwnFirst(projects, cwd)) {
            const [transcriptDir] = yield* Effect.filter(
              group.map((project) =>
                path.join(projectsDir, project, context.nativeThreadId, "subagents"),
              ),
              (candidate) =>
                fileSystem
                  .exists(path.join(candidate, `agent-${taskId}.jsonl`))
                  .pipe(Effect.orElseSucceed(() => false)),
              { concurrency: CLAUDE_PROJECT_SCAN_CONCURRENCY },
            );
            if (transcriptDir !== undefined) return { transcriptDir, configDir };
          }
          return undefined;
        });

        // Reads on from `from` until the first reply or the end of what is written; undefined when unreadable.
        const readSubagentTranscriptMetadata = Effect.fnUntraced(function* (
          located: { readonly transcriptDir: string; readonly configDir: string | undefined },
          taskId: string,
          from: {
            readonly cursor: WorkflowAgentTranscriptCursor;
            readonly metadata: WorkflowAgentMetadata;
          },
        ) {
          let { cursor, metadata } = from;
          while (metadata.messageId === undefined) {
            const next = yield* readWorkflowAgentTranscript({
              transcriptDir: located.transcriptDir,
              agentId: taskId,
              cursor,
              ...(located.configDir === undefined ? {} : { configDir: located.configDir }),
            }).pipe(Effect.option);
            if (Option.isNone(next)) return undefined;
            metadata = mergeWorkflowAgentMetadata(next.value.lines, metadata);
            const advanced = next.value.cursor.offset !== cursor.offset;
            cursor = next.value.cursor;
            if (!next.value.truncated || !advanced) break;
          }
          return { cursor, metadata };
        });

        const readSubagentTranscriptEffort = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
          completed: boolean,
        ) {
          const located = yield* findSubagentTranscriptDir(context, taskId);
          if (located === undefined) return undefined;
          const first = yield* readSubagentTranscriptMetadata(located, taskId, {
            cursor: initialWorkflowAgentTranscriptCursor,
            metadata: {},
          });
          if (first === undefined) return undefined;
          // A completed subagent can settle before its first reply is flushed; wait out the flush once.
          if (!completed || first.metadata.messageId !== undefined) return first.metadata.effort;
          yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
          return (
            (yield* readSubagentTranscriptMetadata(located, taskId, first))?.metadata.effort ??
            first.metadata.effort
          );
        });

        const updateClaudeSubagentNode = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly taskId: string;
          readonly toolUseId?: string;
          readonly prompt?: string;
          readonly title?: string;
          readonly model?: string;
          readonly effort?: string;
          readonly owner?: ActiveClaudeSubagent;
          readonly nativeTaskType?: string;
          readonly progress?: string;
          readonly workflowFrame?: unknown;
          readonly workflowName?: string;
          readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
          readonly result?: string | undefined;
          readonly status: Extract<
            OrchestrationV2ExecutionNode["status"],
            "running" | "completed" | "failed" | "cancelled"
          >;
          readonly reopen?: boolean;
          readonly nativeRunId?: string;
          readonly nativeOutcome?: Extract<
            SDKMessage,
            { readonly type: "system"; readonly subtype: "task_notification" }
          >;
          // The process that ran it exited, which confirms the outcome as a native one would.
          readonly processExited?: true;
          readonly onlyIfRunningInRun?: RunId | null;
        }) {
          const registeredSubagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId);
          const existingSubagent =
            input.onlyIfRunningInRun !== undefined
              ? registeredSubagent
              : (input.context.subagentsByTaskId.get(input.taskId) ??
                (input.toolUseId === undefined
                  ? undefined
                  : input.context.subagentsByToolUseId.get(input.toolUseId)) ??
                registeredSubagent);
          if (existingSubagent === undefined && input.status !== "running") {
            return;
          }
          if (
            input.onlyIfRunningInRun !== undefined &&
            (existingSubagent?.task.status !== "running" ||
              existingSubagent.task.runId !== input.onlyIfRunningInRun)
          )
            return;
          // Only task_started may reopen a terminal task id on resume; late task_progress must not.
          const isReopen =
            input.reopen === true &&
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running";
          if (
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running" &&
            !isReopen
          ) {
            return;
          }
          // Resume task_started uses the SendMessage tool_use_id and sent message as its prompt.
          const resumeToolUseId =
            input.reopen === true &&
            existingSubagent !== undefined &&
            input.toolUseId !== undefined &&
            input.toolUseId !== existingSubagent.runToolUseId &&
            input.prompt !== undefined
              ? input.toolUseId
              : null;
          const lifecycleChanged =
            existingSubagent === undefined ||
            existingSubagent.task.status !== input.status ||
            (input.reopen === true && input.status === "running");

          const now = yield* DateTime.now;
          // With no turn open, only the owner's run is sure to still be listening for its agents.
          const launchedBy =
            input.owner !== undefined &&
            settledTurnByNativeThread.get(input.context.nativeThreadId) === input.context
              ? {
                  runId: input.owner.task.runId,
                  rootNodeId: input.owner.rootNodeId,
                  providerTurnId: input.owner.providerTurnId,
                }
              : {
                  runId: input.context.input.runId,
                  rootNodeId: input.context.input.rootNodeId,
                  providerTurnId: input.context.providerTurnId,
                };
          const nativeItemId = `task:${input.taskId}`;
          const derivedIds = claudeSubagentIds(input.context, input.taskId);
          const nodeId = existingSubagent?.task.id ?? derivedIds.nodeId;
          const childRootNodeId = existingSubagent?.childRootNodeId ?? derivedIds.childRootNodeId;
          const childThreadId = existingSubagent?.childThreadId ?? derivedIds.childThreadId;
          const turnItemOrdinal =
            existingSubagent?.turnItemOrdinal ??
            (yield* resolveItemOrdinal(input.context, `${nativeItemId}:subagent`));
          const priorTask =
            existingSubagent === undefined
              ? undefined
              : isReopen
                ? (({ progress: _staleProgress, ...rest }) => ({ ...rest, result: null }))(
                    existingSubagent.task,
                  )
                : existingSubagent.task;
          const workflow = mergeClaudeWorkflowProgress({
            previous: priorTask?.workflow,
            ...(input.workflowName === undefined ? {} : { name: input.workflowName }),
            ...(input.workflowRunHandles === undefined
              ? {}
              : { runHandles: input.workflowRunHandles }),
            // A Stop is evidence only about the lifecycle it was requested in.
            failedBeforeStop: isReopen
              ? undefined
              : failedBeforeWorkflowStop(input.taskId, input.status === "cancelled"),
            message: input.workflowFrame,
          });
          const workflowWithThreads =
            workflow === undefined
              ? undefined
              : withWorkflowMemberThreadIds(workflow, childThreadId);
          // Unstated effort stays unknown until the transcript reports it: a custom agent definition may override the owner's.
          // Read it before the settle: a run stops consuming events once its subagents settle.
          const effort =
            existingSubagent === undefined
              ? input.effort
              : (existingSubagent.effort ??
                input.effort ??
                (lifecycleChanged &&
                input.status !== "running" &&
                existingSubagent.task.modelSelection !== undefined &&
                (input.nativeTaskType ?? existingSubagent.nativeTaskType) !==
                  CLAUDE_WORKFLOW_TASK_TYPE
                  ? yield* readSubagentTranscriptEffort(
                      input.context,
                      input.taskId,
                      input.status === "completed",
                    )
                  : undefined));
          const model = input.model ?? priorTask?.model ?? null;
          const movesToCurrentRun =
            input.reopen === true && input.status === "running" && existingSubagent !== undefined;
          const task = {
            ...(priorTask ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: launchedBy.runId,
              parentNodeId: input.owner?.task.id ?? input.context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: input.taskId,
                strength: "strong" as const,
              },
              prompt: input.prompt ?? "",
              title: input.title ?? null,
              model: input.model ?? null,
              result: null,
              startedAt: now,
            }),
            status: input.status,
            ...(movesToCurrentRun ? { runId: launchedBy.runId } : {}),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            ...(input.title === undefined ? {} : { title: input.title }),
            model,
            ...(existingSubagent === undefined || existingSubagent.task.modelSelection !== undefined
              ? {
                  modelSelection: claudeSubagentModelSelection(
                    modelCatalog,
                    input.context.input.modelSelection.instanceId,
                    model || input.context.input.modelSelection.model,
                    effort,
                  ),
                }
              : {}),
            ...(input.progress === undefined ? {} : { progress: input.progress }),
            ...(workflowWithThreads === undefined ? {} : { workflow: workflowWithThreads }),
            ...(input.result === undefined ? {} : { result: input.result }),
            ...(isReopen ? { startedAt: now } : {}),
            completedAt: input.status === "running" ? null : (priorTask?.completedAt ?? now),
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const subagent = {
            task,
            nativeTaskType: input.nativeTaskType ?? existingSubagent?.nativeTaskType,
            confirmedOutcome:
              input.nativeOutcome !== undefined || input.processExited === true
                ? confirmedSubagentOutcome(task)
                : isReopen
                  ? undefined
                  : existingSubagent?.confirmedOutcome,
            rootNodeId: existingSubagent?.rootNodeId ?? launchedBy.rootNodeId,
            childThreadId,
            childRootNodeId,
            turnItemId: existingSubagent?.turnItemId ?? derivedIds.turnItemId,
            turnItemOrdinal,
            providerTurnId:
              existingSubagent === undefined || movesToCurrentRun
                ? launchedBy.providerTurnId
                : existingSubagent.providerTurnId,
            runToolUseId:
              existingSubagent === undefined
                ? (input.toolUseId ?? null)
                : (resumeToolUseId ?? existingSubagent.runToolUseId),
            childThread: existingSubagent?.childThread ?? null,
            effort,
            nextChildItemOrdinal: existingSubagent?.nextChildItemOrdinal ?? 100,
            resultNativeItemId:
              existingSubagent === undefined
                ? `${nativeItemId}:result`
                : isReopen && input.nativeRunId !== undefined
                  ? `${nativeItemId}:result:${input.nativeRunId}`
                  : existingSubagent.resultNativeItemId,
            resultItemOrdinal: isReopen ? null : (existingSubagent?.resultItemOrdinal ?? null),
            lastAssistantText:
              input.reopen === true ? null : (existingSubagent?.lastAssistantText ?? null),
            lastAssistantMessageId:
              input.reopen === true ? null : (existingSubagent?.lastAssistantMessageId ?? null),
          } satisfies ActiveClaudeSubagent;
          // Ingestion can terminalize after lookup; reopen only that generation to preserve newer results.
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const registered = current.get(input.taskId);
            if (
              (input.onlyIfRunningInRun !== undefined &&
                (registered?.task.status !== "running" ||
                  registered.task.runId !== input.onlyIfRunningInRun)) ||
              (registered !== undefined &&
                registered.task.status !== "running" &&
                input.status === "running" &&
                !(isReopen && registered === existingSubagent))
            ) {
              return [false, current] as const;
            }
            return [true, new Map(current).set(input.taskId, subagent)] as const;
          });
          if (!accepted) return;
          if (isReopen) workflowStops.delete(input.taskId);
          if (input.nativeOutcome !== undefined) appliedSubagentOutcomes.add(input.nativeOutcome);
          if (existingSubagent !== undefined && input.status !== "running") {
            const openCalls = [...subagentToolCalls.values()].filter(
              (toolCall) => toolCall.threadId === existingSubagent.childThreadId,
            );
            yield* toolExecution.end({
              toolCalls: openCalls,
              status: input.status === "cancelled" ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
            });
            for (const toolCall of openCalls) {
              subagentToolCalls.delete(toolCall.nativeItemId);
            }
          }
          input.context.subagentsByTaskId.set(input.taskId, subagent);
          if (input.toolUseId !== undefined) {
            input.context.subagentsByToolUseId.set(input.toolUseId, subagent);
            const toolUseId = input.toolUseId;
            yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
              current.get(toolUseId) === input.taskId
                ? current
                : new Map(current).set(toolUseId, input.taskId),
            );
          }

          if (subagent.childThread === null) {
            const childThread = makeSubagentChildThread({
              parentThread: input.context.input.appThread,
              childThreadId,
              parentNodeId: nodeId,
              activeProviderThreadId: null,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              modelSelection: task.modelSelection ?? input.context.input.modelSelection,
              title: subagentThreadTitle({
                parentTitle: input.context.input.appThread.title,
                prompt: task.prompt,
                title:
                  workflowWithThreads === undefined
                    ? task.title
                    : `Workflow · ${workflowWithThreads.name ?? task.title ?? "Untitled"}`,
                ordinal: input.context.subagentsByTaskId.size,
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            // Recovery cannot tell whether the child thread was already persisted.
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CLAUDE_PROVIDER,
              appThread: childThread,
              ...(task.runId === null ? {} : { runId: task.runId }),
              ...(existingSubagent === undefined ? {} : { createOnly: true }),
            });
            subagent.childThread = childThread;
          }

          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: nodeId,
                threadId: task.threadId,
                runId: task.runId,
                parentNodeId: task.parentNodeId,
                rootNodeId: subagent.rootNodeId,
                kind: "subagent",
                status: input.status,
                countsForRun: false,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: input.taskId,
                  strength: "strong",
                },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          // Emit before child records so the resumed run can adopt the child thread.
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: childRootNodeId,
                threadId: childThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: childRootNodeId,
                kind: "root_turn",
                status: input.status,
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: task.nativeTaskRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          const promptNativeItemId =
            existingSubagent === undefined
              ? `${nativeItemId}:prompt`
              : resumeToolUseId === null
                ? null
                : `${nativeItemId}:prompt:${resumeToolUseId}`;
          if (promptNativeItemId !== null) {
            yield* emitSubagentConversationMessage({
              nativeItemId: promptNativeItemId,
              senderThreadId: input.context.input.threadId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "user",
              text: task.prompt,
              // Workflow prompts are collapsed scripts; clients open with the plan. A brief must not be mistaken for a script.
              ...(existingSubagent === undefined
                ? { workflowScript: task.workflow !== undefined }
                : {}),
              ordinal: existingSubagent === undefined ? 100 : ++subagent.nextChildItemOrdinal,
              now,
            });
          }
          if (workflowWithThreads !== undefined) {
            yield* projectClaudeWorkflowMembers({
              coordinator: subagent,
              workflow: workflowWithThreads,
            });
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId) !== subagent) return;
            if (task.status === "running") yield* followWorkflowMemberTranscripts(input.taskId);
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: subagent.turnItemId,
              threadId: task.threadId,
              runId: task.runId,
              nodeId: task.id,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status: task.status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: task.updatedAt,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              childThreadId: task.childThreadId,
              prompt: task.prompt,
              ...(task.progress === undefined ? {} : { progress: task.progress }),
              result: task.result,
            },
          });

          if (input.nativeOutcome !== undefined && subagent.confirmedOutcome !== undefined) {
            const outcome = subagentStopOutcomes.get(input.taskId);
            if (outcome !== undefined) yield* Deferred.succeed(outcome, subagent.confirmedOutcome);
          }

          const resultAlreadyShown =
            input.status === "completed" &&
            input.result !== undefined &&
            normalizeClaudeResultText(subagent.lastAssistantText ?? "") ===
              normalizeClaudeResultText(input.result);
          if (
            input.result !== undefined &&
            input.result.trim().length > 0 &&
            input.status !== "running" &&
            !resultAlreadyShown
          ) {
            const resultItemOrdinal = subagent.resultItemOrdinal ?? ++subagent.nextChildItemOrdinal;
            subagent.resultItemOrdinal = resultItemOrdinal;
            yield* emitSubagentConversationMessage({
              nativeItemId: subagent.resultNativeItemId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "assistant",
              text: input.result,
              ordinal: resultItemOrdinal,
              now,
            });
          }
        });

        // Claude Code writes a subagent's effort with its first reply. When the launch named none,
        // follow the transcript to that reply so a running subagent shows its effort before it settles.
        const followingSubagentEfforts = new Set<string>();
        const followSubagentTranscriptEffort = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
        ) {
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            subagent === undefined ||
            subagent.task.status !== "running" ||
            subagent.effort !== undefined ||
            subagent.task.modelSelection === undefined ||
            subagent.nativeTaskType === CLAUDE_WORKFLOW_TASK_TYPE ||
            followingSubagentEfforts.has(taskId)
          ) {
            return;
          }
          followingSubagentEfforts.add(taskId);
          const follow = Effect.gen(function* () {
            let located: Effect.Success<ReturnType<typeof findSubagentTranscriptDir>>;
            let read: {
              readonly cursor: WorkflowAgentTranscriptCursor;
              readonly metadata: WorkflowAgentMetadata;
            } = { cursor: initialWorkflowAgentTranscriptCursor, metadata: {} };
            for (let attempt = 0; read.metadata.messageId === undefined; attempt++) {
              if (attempt > 0) yield* Effect.sleep(CLAUDE_SUBAGENT_TRANSCRIPT_POLL);
              // A settle reads the transcript itself.
              const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
              if (
                current?.task.status !== "running" ||
                current.task.runId !== subagent.task.runId
              ) {
                return;
              }
              located ??= yield* findSubagentTranscriptDir(context, taskId);
              if (located === undefined) {
                if (attempt + 1 >= CLAUDE_SUBAGENT_TRANSCRIPT_LOCATE_ATTEMPTS) return;
                continue;
              }
              const next = yield* readSubagentTranscriptMetadata(located, taskId, read);
              if (next === undefined) return;
              read = next;
            }
            const effort = read.metadata.effort;
            if (effort === undefined) return;
            yield* sdkMessageLock.withPermits(1)(
              updateClaudeSubagentNode({
                context,
                taskId,
                effort,
                status: "running",
                onlyIfRunningInRun: subagent.task.runId,
              }),
            );
          });
          yield* follow.pipe(
            Effect.ensuring(Effect.sync(() => followingSubagentEfforts.delete(taskId))),
            Effect.forkIn(sessionScope),
          );
        });

        const emitClaudePlanProjection = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly kind: "todo_list" | "proposed_plan";
          readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
          readonly markdown?: string;
        }) {
          const updatedAt = yield* DateTime.now;
          const projectionNativeItemId = `${input.kind}:${input.nativeItemId}`;
          const existingPlanId = input.context.planIds.get(projectionNativeItemId);
          const planId =
            existingPlanId ??
            (yield* idAllocator.allocate.plan({
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              driver: CLAUDE_PROVIDER,
            }));
          input.context.planIds.set(projectionNativeItemId, planId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: projectionNativeItemId,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const ordinal = yield* resolveItemOrdinal(input.context, projectionNativeItemId);
          const steps = [...(input.steps ?? [])];
          const todoStatus = steps.every((step) => step.status === "completed")
            ? "completed"
            : "active";
          const plan: OrchestrationV2PlanArtifact =
            input.kind === "todo_list"
              ? {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "todo_list",
                  status: todoStatus,
                  steps,
                }
              : {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "proposed_plan",
                  status: "active",
                  markdown: input.markdown ?? "",
                };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId: input.context.input.rootNodeId,
            rootNodeId: input.context.input.rootNodeId,
            kind: input.kind === "todo_list" ? "todo_list" : "plan",
            status: "completed",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
          };
          const common = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: projectionNativeItemId,
            }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
            updatedAt,
          };
          const turnItem: OrchestrationV2TurnItem =
            input.kind === "todo_list"
              ? { ...common, type: "todo_list", planId, steps }
              : {
                  ...common,
                  type: "proposed_plan",
                  planId,
                  markdown: input.markdown ?? "",
                  streaming: false,
                };
          const latestPlanKey = `${input.context.input.threadId}:${input.kind}`;
          const previousPlan = (yield* Ref.get(latestPlanByKind)).get(latestPlanKey);
          yield* Effect.all(
            [
              ...(previousPlan === undefined ||
              previousPlan.id === plan.id ||
              (previousPlan.kind !== "todo_list" && previousPlan.status === "completed")
                ? []
                : [
                    emitProviderEvent({
                      type: "plan.updated" as const,
                      driver: CLAUDE_PROVIDER,
                      plan: { ...previousPlan, status: "superseded" as const },
                    }),
                  ]),
              emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node }),
              emitProviderEvent({ type: "plan.updated", driver: CLAUDE_PROVIDER, plan }),
              emitProviderEvent({ type: "turn_item.updated", driver: CLAUDE_PROVIDER, turnItem }),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(latestPlanByKind, (current) => {
            const updated = new Map(current);
            updated.set(latestPlanKey, plan);
            return updated;
          });
        });

        const resolveSubagentByToolUseId = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          toolUseId: string,
        ) {
          const taskId = (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(toolUseId);
          const registered =
            taskId === undefined
              ? undefined
              : (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          return registered ?? context.subagentsByToolUseId.get(toolUseId);
        });

        const findToolCall = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          context.toolCalls.get(nativeItemId) ?? subagentToolCalls.get(nativeItemId);
        const toolCallsFor = (context: ActiveClaudeTurnContext, toolCall: ActiveClaudeToolCall) =>
          toolCall.runId === null ? subagentToolCalls : context.toolCalls;

        const ensureToolCallStarted = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly toolInput: ClaudeNativeToolInput;
          readonly parentToolUseId: string | null;
          readonly presentation?: ClaudeToolPresentation | undefined;
          readonly streamed?: boolean | undefined;
        }) {
          const existing = findToolCall(input.context, input.nativeItemId);
          if (existing !== undefined) {
            return yield* toolExecution.present(
              toolCallsFor(input.context, existing),
              existing,
              input,
            );
          }
          const subagent =
            input.parentToolUseId === null
              ? undefined
              : yield* resolveSubagentByToolUseId(input.context, input.parentToolUseId);
          const call = {
            nativeItemId: input.nativeItemId,
            toolName: input.toolName,
            toolInput: input.toolInput,
            presentation: input.presentation,
            ...(input.streamed === true ? { streamed: true } : {}),
            startedAt: yield* DateTime.now,
          };
          if (subagent !== undefined) {
            return yield* startSubagentToolCall(subagentProjectionTarget(subagent), call);
          }
          return yield* toolExecution.start(input.context.toolCalls, call, {
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            rootNodeId: input.context.input.rootNodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            ordinal: yield* resolveItemOrdinal(input.context, input.nativeItemId),
          });
        });

        const subagentProjectionTarget = (
          subagent: ActiveClaudeSubagent,
        ): ClaudeSubagentProjectionTarget => ({
          childThreadId: subagent.childThreadId,
          childRootNodeId: subagent.childRootNodeId,
          nextOrdinal: () => ++subagent.nextChildItemOrdinal,
          toolCalls: subagentToolCalls,
        });

        const startSubagentToolCall = (
          target: ClaudeSubagentProjectionTarget,
          call: ClaudeToolCallStart,
        ) =>
          toolExecution.start(target.toolCalls, call, {
            threadId: target.childThreadId,
            runId: null,
            rootNodeId: target.childRootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            ordinal: target.nextOrdinal(),
          });

        const liveQueryForThread = Effect.fn("ClaudeAdapter.liveQueryForThread")(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const liveQuery = yield* Ref.get(queryContext);
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          if (
            liveQuery === null ||
            hasClaudeQueryEnded(liveQuery) ||
            nativeId == null ||
            liveQuery.nativeThreadId !== resolveAdoptedNativeThreadId(nativeId)
          ) {
            return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: CLAUDE_PROVIDER,
            });
          }
          return liveQuery;
        });

        /** Claude reports a server that needs a sign-in only in its status, which settles after start. */
        const reportMcpStartupFailures = Effect.fn("ClaudeAdapter.reportMcpStartupFailures")(
          function* (liveQuery: ClaudeLiveQueryContext, context: ActiveClaudeTurnContext) {
            if (!liveQuery.checkMcpStartup && !liveQuery.query.failedStdio?.().length) return;
            const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
              Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => Effect.succeed<ReadonlyArray<ClaudeMcpServerStatus>>([]),
              }),
              Effect.orElseSucceed((): ReadonlyArray<ClaudeMcpServerStatus> => []),
            );
            liveQuery.checkMcpStartup = statuses.some((status) => status.status === "pending");
            for (const status of statuses) {
              if (status.scope === "claudeai" || status.name === CLAUDE_LIVERARY_MCP_SERVER)
                continue;
              if (liveQuery.options.mcpServers?.[status.name]) {
                const key = startupKey(liveQuery.options, liveQuery.program, status.name);
                const version = liveQuery.claudeCodeVersion;
                // Only Claude's connection timeout counts. Pending, sign-in and immediate
                // failures don't tell us a command stalled. Older CLIs reject stdin setup.
                if (status.status === "connected") stalledMcpServers.delete(key);
                else if (
                  liveQuery.canRetryMcp &&
                  status.status === "failed" &&
                  status.error?.includes("connection timed out") &&
                  version &&
                  parseSemver(version) &&
                  compareSemverVersions(version, "2.1.326") >= 0 &&
                  !liveQuery.query.retriedMcpServers?.includes(status.name) &&
                  !stalledMcpServers.has(key)
                )
                  stalledMcpServers.set(key, (yield* Clock.currentTimeMillis) + 15 * 60_000);
              }
              if (status.status === "connected")
                yield* mcpSessions.reportStartup(
                  context.input.threadId,
                  adapterOptions.instanceId,
                  status.name,
                  null,
                );
              if (status.status !== "needs-auth" && status.status !== "failed") continue;
              const threadId = context.input.threadId;
              const signIn =
                status.status === "needs-auth" ||
                (yield* gatewaySignInRequired(threadId, status.name));
              yield* mcpSessions.reportStartup(threadId, adapterOptions.instanceId, status.name, {
                canDisable: true,
                ...(signIn
                  ? { signIn: { threadId, providerThreadId: context.input.providerThread.id } }
                  : {}),
              });
            }
          },
        );

        // App requests never start a CLI; they reuse the live process that ran the tool.
        const mcpAppQuery = Effect.fn("ClaudeAdapter.mcpAppQuery")(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const liveQuery = yield* liveQueryForThread(providerThread);
          if (!claudeSupportsMcpApps(liveQuery.capabilities)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "This Claude process does not support MCP Apps.",
            });
          }
          return liveQuery;
        });

        // Servers can connect after capture, and a forged app reference can name a colliding server.
        const mcpAppServerStatuses = Effect.fn("ClaudeAdapter.mcpAppServerStatuses")(function* (
          providerThread: OrchestrationV2ProviderThread,
          server: string,
        ) {
          const liveQuery = yield* mcpAppQuery(providerThread);
          const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Failed to list Claude MCP tools.",
                  cause,
                }),
            ),
          );
          if (claudeMcpServerPrefixOverlaps(statuses, server)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "Another MCP server's tool names overlap this app's server.",
            });
          }
          return { liveQuery, statuses };
        });

        /** Reads an app tool's `ui://` document into an attachment; a plain tool row is the fallback. */
        const captureClaudeMcpApp = Effect.fn("ClaudeAdapter.captureMcpApp")(
          function* (input: {
            readonly liveQuery: ClaudeLiveQueryContext;
            readonly toolCall: ActiveClaudeToolCall;
            readonly output: ClaudeNativeToolOutput;
          }) {
            const { liveQuery, toolCall } = input;
            if (
              !toolCall.toolName.startsWith("mcp__") ||
              toolCall.toolName.startsWith("mcp__liverary__") ||
              !claudeSupportsMcpApps(liveQuery.capabilities)
            ) {
              return undefined;
            }
            const match = findClaudeMcpTool(
              yield* liveQuery.query.mcpServerStatus,
              toolCall.toolName,
            );
            const resourceUri = mcpAppToolResourceUri(match?.tool._meta);
            if (match === undefined || resourceUri === undefined) return undefined;
            const { contents } = yield* liveQuery.query.readMcpResource({
              server: match.server,
              uri: resourceUri,
            });
            const reference = yield* snapshotMcpApp({
              attachmentsDir,
              threadId: toolCall.threadId,
              server: match.server,
              tool: match.tool.name,
              resourceUri,
              contents,
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
            if (reference === undefined) return undefined;
            return {
              type: "structured_tool_use_result",
              value: {
                [MCP_APP_OUTPUT_KEY]: reference,
                result: claudeMcpCallToolResult(claudeNativeToolOutputValue(input.output)),
              },
            } satisfies ClaudeNativeToolOutput;
          },
          Effect.timeout(CLAUDE_MCP_APP_CAPTURE_TIMEOUT),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to capture an MCP app; showing a plain tool row.", {
                cause,
              }).pipe(Effect.as(undefined)),
          ),
          Effect.orDie,
        );

        const emitSubagentThinking = Effect.fnUntraced(function* (
          target: ClaudeSubagentProjectionTarget,
          message: SDKAssistantMessage,
          at: DateTime.Utc,
        ) {
          const thinking = message.message.content.flatMap((block) =>
            block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
          );
          for (const [index, text] of thinking.entries()) {
            const nativeItemId = `${message.uuid}:thinking:${index}`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: target.childThreadId,
                runId: null,
                nodeId: target.childRootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: target.nextOrdinal(),
                type: "reasoning",
                title: "Thinking",
                text,
                streaming: false,
                status: "completed",
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              },
            });
          }
        });

        const projectSubagentTranscriptLine = Effect.fnUntraced(function* (
          target: ClaudeSubagentProjectionTarget,
          line: unknown,
        ) {
          if (!isClaudeTranscriptConversationLine(line)) return false;
          const at =
            Option.getOrUndefined(DateTime.make(text(field(line, "timestamp")) ?? "")) ??
            (yield* DateTime.now);
          const presentations = claudeToolPresentationsFromAssistantMessage(line);
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(line)) {
            if (target.toolCalls.has(toolUse.id)) continue;
            yield* startSubagentToolCall(target, {
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: claudeNativeToolInputFromUnknown(toolUse.input),
              presentation: presentations.get(toolUse.id),
              startedAt: at,
            });
          }
          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(line)) {
            const toolCall =
              target.toolCalls.get(toolResult.tool_use_id) ??
              (yield* startSubagentToolCall(target, {
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                presentation: undefined,
                startedAt: at,
              }));
            yield* toolExecution.settle(target.toolCalls, toolCall, {
              nonExecutionKind: claudeToolNonExecutionKind(line, toolResult.tool_use_id),
              failed: isClaudeToolResultError(toolResult),
              output,
              completedAt: at,
              // A denial written before Stop (a declined approval) is not the Stop's.
              stopped:
                target.stopRequestedAt !== undefined &&
                field(line, "toolDenialKind") !== undefined &&
                DateTime.toEpochMillis(at) >= target.stopRequestedAt,
            });
          }
          if (line.type !== "assistant") return false;
          yield* emitSubagentThinking(target, line, at);
          const assistantText = textFromClaudeContent(line.message.content);
          if (assistantText.length === 0) return false;
          yield* emitSubagentConversationMessage({
            nativeItemId: line.uuid,
            threadId: target.childThreadId,
            rootNodeId: target.childRootNodeId,
            role: "assistant",
            text: assistantText,
            ordinal: target.nextOrdinal(),
            now: at,
          });
          return true;
        });

        const followForkedSkillTranscript = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
          shownUuids: Set<string>,
          finish: Deferred.Deferred<void>,
        ) {
          let located: Effect.Success<ReturnType<typeof findSubagentTranscriptDir>>;
          let cursor = initialWorkflowAgentTranscriptCursor;
          let turnEnded = false;
          const drain = Effect.fnUntraced(function* () {
            if (located === undefined) return;
            const { transcriptDir, configDir } = located;
            for (let drained = false; !drained;) {
              const read = yield* readWorkflowAgentTranscript({
                transcriptDir,
                agentId: taskId,
                cursor,
                ...(configDir === undefined ? {} : { configDir }),
              }).pipe(Effect.option);
              if (Option.isNone(read)) break;
              const advanced = read.value.cursor.offset !== cursor.offset;
              cursor = read.value.cursor;
              // Stopping mid-line would leave a shown line unmarked and repeat it from the stream.
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  for (const line of read.value.lines) {
                    const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                    const uuid = text(field(line, "uuid"));
                    if (subagent === undefined || uuid === undefined || shownUuids.has(uuid)) {
                      continue;
                    }
                    if (
                      (yield* projectSubagentTranscriptLine(
                        subagentProjectionTarget(subagent),
                        line,
                      )) &&
                      isClaudeTranscriptConversationLine(line) &&
                      line.type === "assistant"
                    ) {
                      const messageId =
                        typeof line.message.id === "string" ? line.message.id : null;
                      const reply = textFromClaudeContent(line.message.content);
                      subagent.lastAssistantText =
                        messageId !== null && messageId === subagent.lastAssistantMessageId
                          ? `${subagent.lastAssistantText ?? ""}\n${reply}`
                          : reply;
                      subagent.lastAssistantMessageId = messageId;
                    }
                    shownUuids.add(uuid);
                    turnEnded = isClaudeTranscriptTurnEnd(line);
                  }
                }),
              );
              drained = !read.value.truncated || !advanced;
            }
          });
          while (true) {
            const finishing = yield* Deferred.await(finish).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({
                duration: CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL,
                orElse: () => Effect.succeed(false),
              }),
            );
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status !== "running") {
              return;
            }
            located ??= yield* findSubagentTranscriptDir(context, taskId);
            yield* drain();
            if (!finishing) continue;
            // The fork's report is only in its transcript (the stream never sends it) and can land
            // just after the task_notification.
            if (located !== undefined && !turnEnded) {
              yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
              yield* drain();
            }
            return;
          }
        });

        const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: 50,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* Ref.get(activeTurn);
              if (context === null || context.nativeTurnId !== update.turnId) return;
              const block = context.assistant.reasoning.get(update.itemId);
              if (block === undefined || update.text.length === 0) return;
              block.text = update.text;
              const now = yield* DateTime.now;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: CLAUDE_PROVIDER,
                    nativeItemId: update.itemId,
                  }),
                  threadId: context.input.threadId,
                  runId: context.input.runId,
                  nodeId: context.input.rootNodeId,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  nativeItemRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: update.itemId,
                    strength: "strong",
                  },
                  parentItemId: null,
                  ordinal: block.ordinal,
                  type: "reasoning",
                  title: "Thinking",
                  text: update.text,
                  streaming: !update.completed,
                  status: !update.completed
                    ? "running"
                    : context.assistant.cutOff
                      ? "interrupted"
                      : "completed",
                  startedAt: block.startedAt,
                  completedAt: update.completed ? now : null,
                  updatedAt: now,
                },
              });
            }),
        });

        const publishAssistantArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly text: string;
          readonly status: "running" | "completed" | "interrupted" | "cancelled";
          readonly startedAt: DateTime.Utc;
          readonly completedAt: DateTime.Utc;
          readonly createdAt?: DateTime.Utc;
          readonly finalAnswer?: boolean;
        }) {
          const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
          const artifacts = buildAssistantArtifacts({
            idAllocator,
            turnInput: input.context.input,
            providerTurnId: input.context.providerTurnId,
            nativeItemId: input.nativeItemId,
            text: input.text,
            ordinal,
            status: input.status,
            startedAt: input.startedAt,
            completedAt: input.completedAt,
            ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
            ...(input.finalAnswer === undefined ? {} : { finalAnswer: input.finalAnswer }),
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitProviderEvent({
                type: "message.updated",
                driver: CLAUDE_PROVIDER,
                message: artifacts.message,
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );
        });

        const assistantDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: 50,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* Ref.get(activeTurn);
              if (context === null || context.nativeTurnId !== update.turnId) return;
              const item = context.assistant.streamItems.get(update.itemId);
              if (item === undefined || update.text.length === 0) return;
              context.assistant.emittedNativeItemIds.add(update.itemId);
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: update.itemId,
                text: update.text,
                status: update.completed ? item.status : "running",
                startedAt: item.startedAt,
                createdAt: item.startedAt,
                completedAt: yield* DateTime.now,
              });
            }),
        });

        // Text blocks of an abandoned attempt never get a snapshot; clients hide an empty cancelled reply.
        const withdrawAbandonedText = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nextMessageId: string,
        ) {
          const assistant = context.assistant;
          const abandoned = [...assistant.abandonedMessageIds].filter((id) => id !== nextMessageId);
          if (abandoned.length === 0) return;
          assistant.abandonedMessageIds.clear();
          for (const messageId of abandoned) {
            const prefix = `${messageId}:text:`;
            const snapshotted = assistant.snapshotBlockIndex.get(messageId) ?? 0;
            for (const [itemId, item] of assistant.streamItems) {
              if (!itemId.startsWith(prefix) || Number(itemId.slice(prefix.length)) < snapshotted) {
                continue;
              }
              assistant.streamItems.delete(itemId);
              // Waits out an in-flight flush and drops the buffer; the deleted item emits nothing.
              yield* assistantDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                emitEmpty: false,
              });
              if (!assistant.emittedNativeItemIds.delete(itemId)) continue;
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: itemId,
                text: "",
                status: "cancelled",
                startedAt: item.startedAt,
                createdAt: item.startedAt,
                completedAt: yield* DateTime.now,
              });
            }
          }
        });

        const endSubagentCallsOfClosedQuery = Effect.fnUntraced(function* (
          nativeThreadId: string,
          status: "interrupted" | "failed",
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined || subagentToolCalls.size === 0) {
            return;
          }
          yield* toolExecution.end({
            toolCalls: [...subagentToolCalls.values()],
            status,
            completedAt: yield* DateTime.now,
          });
          subagentToolCalls.clear();
        });

        const emitSteerStatus = (
          context: ActiveClaudeTurnContext,
          messageId: MessageId,
          status: "pending" | "completed" | "cancelled",
          atPromptStart = false,
        ) =>
          emitProviderEvent({
            type: "steer.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            runId: context.input.runId,
            messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });

        // A held result's usage joins the steered segments once another result settles the turn.
        const absorbHeldResult = (context: ActiveClaudeTurnContext) => {
          if (context.heldResult === undefined) return;
          const { assistant } = context;
          if (assistant.fallbackText.length > 0) {
            assistant.earlierFallbackText = joinFallbackText(
              assistant.earlierFallbackText,
              assistant.fallbackText,
            );
            assistant.fallbackText = "";
          }
          context.steeredSegmentUsage.push(context.heldResult.usage);
          context.steeredLedgerUsage = addClaudeLedgerUsage(
            context.steeredLedgerUsage,
            resultLedgerUsage.get(context.heldResult),
          );
          context.heldResult = undefined;
        };

        // Claude Code starts the next call of a batch as soon as one moves to the background,
        // so a call that later calls in its batch wait on has to finish in the foreground.
        const hasLaterCallInBatch = (context: ActiveClaudeTurnContext, toolUseId: string) => {
          const batch = context.unresolvedToolUseBatches.get(toolUseId);
          if (batch === undefined) return false;
          let after = false;
          for (const [id, other] of context.unresolvedToolUseBatches) {
            if (after && other === batch) return true;
            if (id === toolUseId) after = true;
          }
          return false;
        };

        // Share each delayed move across unread steers. A false reply can mean the CLI
        // has shown the tool call but has not registered its background task yet.
        const scheduleSteerBackgroundMoves = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          if (context.pendingSteers.size === 0) return;
          const direct = Array.from(context.pendingSteers.values()).some((steer) => steer.direct);
          const schedule = Effect.fnUntraced(function* (
            toolUseId: string,
            startedAt: DateTime.Utc,
            isForeground: () => boolean,
            onMoved: Effect.Effect<void>,
          ) {
            if (!isForeground()) return;
            // A later tool in the same message can still be streaming. Recheck at message_stop.
            const batch = context.unresolvedToolUseBatches.get(toolUseId);
            const streaming = context.assistant.messageId;
            if (streaming !== null && (batch === undefined || batch === streaming)) return;
            const scheduled = context.steerBackgroundMoves.get(toolUseId);
            if (scheduled) {
              if (direct) yield* Deferred.succeed(scheduled, undefined);
              return;
            }
            const wake = yield* Deferred.make<void>();
            context.steerBackgroundMoves.set(toolUseId, wake);
            const delay =
              DateTime.toEpochMillis(startedAt) +
              STEER_TOOL_GRACE_MS -
              (yield* Clock.currentTimeMillis);
            const move = Effect.gen(function* () {
              if (
                context.pendingSteers.size === 0 ||
                context.steersClosed ||
                live.stopping ||
                (yield* Ref.get(activeTurn)) !== context ||
                (yield* Ref.get(queryContext)) !== live ||
                (yield* Ref.get(interruptedTurns)).has(context.providerTurnId) ||
                !isForeground() ||
                hasLaterCallInBatch(context, toolUseId)
              ) {
                return;
              }
              const moved = yield* live.query.backgroundTasks(toolUseId);
              if (moved && isForeground()) yield* onMoved;
              return moved;
            });
            const wait =
              direct || delay <= 0
                ? Effect.void
                : Deferred.await(wake).pipe(Effect.timeoutOption(delay));
            const retryMove = move.pipe(
              Effect.repeat({
                schedule: Schedule.spaced("1 second"),
                while: (moved) => moved === false,
              }),
              Effect.timeoutOption(STEER_MOVE_RETRY_WINDOW),
            );
            yield* wait.pipe(
              Effect.andThen(retryMove),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-steer-background-task-failed", {
                  toolUseId,
                  cause,
                }),
              ),
              Effect.ensuring(Effect.sync(() => context.steerBackgroundMoves.delete(toolUseId))),
              Effect.forkIn(sessionScope),
            );
          });

          for (const [toolUseId, call] of context.toolCalls) {
            if (
              (call.toolName !== "Bash" &&
                call.toolName !== "PowerShell" &&
                call.toolName !== "Task") ||
              inputRecordValue(call.input, "run_in_background") === true
            ) {
              continue;
            }
            yield* schedule(
              toolUseId,
              call.startedAt,
              () => {
                const current = context.toolCalls.get(toolUseId);
                return current !== undefined && !current.backgrounded;
              },
              Effect.sync(() => {
                const current = context.toolCalls.get(toolUseId);
                if (current) current.backgrounded = true;
              }),
            );
          }
          for (const [taskId, subagent] of context.subagentsByTaskId) {
            const toolUseId = subagent.runToolUseId;
            if (
              toolUseId === null ||
              subagent.task.status !== "running" ||
              subagent.task.startedAt === null ||
              subagent.task.parentNodeId !== subagent.rootNodeId ||
              live.subagentsFromEarlierProcesses.has(subagent) ||
              (yield* isNestedSubagentTask(taskId))
            ) {
              continue;
            }
            yield* schedule(
              toolUseId,
              subagent.task.startedAt,
              () => {
                const current = Ref.getUnsafe(sessionSubagentsByTaskId).get(taskId);
                return (
                  current?.task.status === "running" &&
                  current.runToolUseId === toolUseId &&
                  !Ref.getUnsafe(backgroundedSubagentTaskIds).has(taskId)
                );
              },
              Ref.update(backgroundedSubagentTaskIds, (current) => new Set(current).add(taskId)),
            );
          }
        });

        const markSteersAccepted = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
        ) {
          // Completed alone is not proof of acceptance: Claude also completes
          // prompts it never started.
          const lifecycle = claudePromptLifecycle(message);
          const accepted =
            lifecycle === null
              ? claudeEchoedPromptUuids(message)
              : lifecycle.state === "started"
                ? [lifecycle.uuid]
                : [];
          for (const uuid of accepted) {
            const steer = context.pendingSteers.get(uuid);
            if (steer === undefined) continue;
            context.pendingSteers.delete(uuid);
            // Claude now answers this steer, and that answer's result ends the turn.
            absorbHeldResult(context);
            // A result echo arrives after the reply, too late to use as its start position.
            yield* emitSteerStatus(
              context,
              steer.messageId,
              "completed",
              message.type !== "result",
            );
          }
          // Claude removed the steer before reading it. Its item stays pending, so the orchestrator
          // sends it as the next turn once this run ends.
          const dropped =
            lifecycle !== null &&
            (lifecycle.state === "cancelled" ||
              lifecycle.state === "discarded" ||
              lifecycle.state === "refused")
              ? context.pendingSteers.get(lifecycle.uuid)
              : undefined;
          if (dropped === undefined || lifecycle === null) return;
          context.pendingSteers.delete(lifecycle.uuid);
          // The follow-up turn sends the same files and notes again.
          if (
            dropped.appContextOffered !== undefined &&
            context.appContextOffered === dropped.appContextOffered
          ) {
            context.appContextOffered = dropped.appContextBefore;
          }
          if (dropped.attachmentReservation.delivered && !dropped.attachmentReservation.refunded) {
            dropped.attachmentReservation.refund();
            yield* persistAttachmentBudget(context.nativeThreadId);
          }
          if (context.pendingSteers.size === 0 && context.heldResult !== undefined) {
            yield* finalizeActiveTurn({
              context,
              status: "completed",
              completedAt: yield* DateTime.now,
              result: context.heldResult,
            });
          }
        });

        const finalizeActiveTurn = Effect.fnUntraced(function* (requested: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
          readonly failure?: OrchestrationV2ProviderFailure;
          readonly threadDisposition?: "reusable" | "broken";
          readonly result?: SDKResultMessage;
          readonly modelCooldown?: {
            readonly resetAt: string | null;
            readonly windowId?: string | undefined;
            readonly accountResetAt?: string | null | undefined;
          };
          readonly promptDropped?: boolean;
        }) {
          // A turn stopped by the retry budget settles as failed with the retry's error.
          const retryBudgetFailure = requested.context.retryBudgetFailure;
          const input =
            requested.status === "interrupted" && retryBudgetFailure !== undefined
              ? { ...requested, status: "failed" as const, failure: retryBudgetFailure }
              : requested;
          input.context.steersClosed = true;
          if ((yield* Ref.get(activeTurn))?.providerTurnId === input.context.providerTurnId) {
            yield* reportStartupPhase(undefined);
          }
          yield* input.context.assistant.flush(input.status !== "completed");
          if (input.status === "completed" && input.context.appContextOffered !== undefined) {
            nativeSession(input.context.nativeThreadId).deliveredAppContext =
              input.context.appContextOffered;
          }
          // A live Claude still runs a steer queued at a completed result, and Stop drops them unread
          // with a notice below. A steer whose process exited stays pending: nothing can read it now,
          // so the orchestrator sends it as the next turn.
          const droppedSteers = [...input.context.pendingSteers];
          input.context.pendingSteers.clear();
          const currentQuery = yield* Ref.get(queryContext);
          for (const [, { messageId, liveQuery }] of droppedSteers) {
            const exited = liveQuery !== currentQuery || liveQuery.streamEnded;
            if (input.status !== "interrupted" && exited) continue;
            yield* emitSteerStatus(
              input.context,
              messageId,
              input.status === "completed" ? "completed" : "cancelled",
            );
          }
          if (input.context.compaction?.status === "running") {
            const reason = input.result?.subtype === "success" ? input.result.result.trim() : "";
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...input.context.compaction,
                status: input.status === "completed" ? "failed" : input.status,
                title:
                  input.status === "completed" || input.status === "failed"
                    ? "Context compaction failed"
                    : "Context compaction stopped",
                ...(reason === "" ? {} : { summary: reason }),
                completedAt: input.completedAt,
                updatedAt: input.completedAt,
              },
            });
          }
          input.context.compaction = null;
          if (input.status !== "completed") {
            const liveQuery = yield* Ref.get(queryContext);
            for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
              if (
                subagent.task.workflow === undefined ||
                subagent.task.status !== "running" ||
                subagent.task.runId !== input.context.input.runId
              )
                continue;
              if (liveQuery !== null && !liveQuery.stopping) {
                // An unanswered stop must not delay turn settlement.
                yield* liveQuery.query
                  .stopTask(taskId)
                  .pipe(Effect.timeout("15 seconds"), Effect.ignore, Effect.forkIn(sessionScope));
              }
              yield* updateClaudeSubagentNode({
                context: input.context,
                taskId,
                status: input.status === "failed" ? "failed" : "cancelled",
                onlyIfRunningInRun: input.context.input.runId,
              });
            }
          }
          const liveQuery = yield* Ref.get(queryContext);
          // Agents and background tasks outlive a failed turn while the process that ran it stays open.
          const processKeepsTasks =
            input.status === "failed" &&
            liveQuery !== null &&
            !liveQuery.stopping &&
            liveQuery.lastTurn === input.context;
          // Agents do not outlive a stalled turn, whose process Liverary is closing, or a replayed failure
          // from a process that has since exited.
          const resultSource = input.result && bufferedWakeSources.get(input.result);
          const agentsContinue =
            processKeepsTasks &&
            requested.status === "failed" &&
            (resultSource === undefined || resultSource === liveQuery.query);
          const runningChildThreadIds = new Set(
            [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].flatMap((subagent) =>
              subagent.task.status === "running" &&
              (input.status === "completed" ||
                agentsContinue ||
                (liveQuery !== null && subagent.task.runId !== input.context.input.runId)) &&
              liveQuery?.subagentsFromEarlierProcesses.has(subagent) !== true
                ? [subagent.childThreadId]
                : [],
            ),
          );
          const endingSubagentCalls = [...subagentToolCalls.values()].filter(
            (toolCall) => !runningChildThreadIds.has(toolCall.threadId),
          );
          yield* toolExecution.end({
            toolCalls: [...input.context.toolCalls.values(), ...endingSubagentCalls],
            status: input.status === "completed" ? "failed" : input.status,
            completedAt: input.completedAt,
          });
          input.context.toolCalls.clear();
          input.context.streamToolBlocks.clear();
          for (const toolCall of endingSubagentCalls) {
            subagentToolCalls.delete(toolCall.nativeItemId);
          }

          const fallbackText = joinFallbackText(
            input.context.assistant.earlierFallbackText,
            input.context.assistant.fallbackText,
          );
          if (input.context.assistant.emittedNativeItemIds.size === 0 && fallbackText.length > 0) {
            const ordinal = yield* resolveItemOrdinal(
              input.context,
              input.context.assistant.fallbackNativeItemId,
            );
            const artifacts = buildAssistantArtifacts({
              idAllocator,
              turnInput: input.context.input,
              providerTurnId: input.context.providerTurnId,
              nativeItemId: input.context.assistant.fallbackNativeItemId,
              text: fallbackText,
              ordinal,
              startedAt: input.context.startedAt,
              completedAt: input.completedAt,
            });
            yield* Effect.all(
              [
                emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                emitProviderEvent({
                  type: "message.updated",
                  driver: CLAUDE_PROVIDER,
                  message: artifacts.message,
                }),
                emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
          }

          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(input.context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(input.context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry !== undefined) yield* Fiber.interrupt(providerRetry.expiryWatch);
          if (providerRetry !== undefined && input.status !== "failed") {
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: input.context.input.threadId,
                runId: input.context.input.runId,
                nodeId: input.context.input.rootNodeId,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                itemOrdinal: providerRetry.itemOrdinal,
                failure: providerRetry.failure,
                retry: providerRetry.retry,
                status: input.status,
                startedAt: providerRetry.startedAt,
                updatedAt: input.completedAt,
              }),
            });
          }

          if (input.status === "interrupted") {
            for (const [uuid, { text, requeuedIfUnread, liveQuery }] of droppedSteers) {
              // Only a CLI proven to echo prompt uuids can leave a steer unconfirmed.
              if (
                requeuedIfUnread ||
                (liveQuery.promptEchoMode !== "early" && liveQuery.promptEchoMode !== "result_only")
              ) {
                continue;
              }
              const nativeItemId = `unread-steer:${uuid}`;
              const notice = `Claude did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${text}"`;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: CLAUDE_PROVIDER,
                    nativeItemId,
                  }),
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId: input.context.input.rootNodeId,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  nativeItemRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: nativeItemId,
                    strength: "weak",
                  },
                  parentItemId: null,
                  ordinal: yield* resolveItemOrdinal(input.context, nativeItemId),
                  type: "system_notice",
                  status: "completed",
                  title: "Steer delivery not confirmed",
                  message: notice,
                  startedAt: input.completedAt,
                  completedAt: input.completedAt,
                  updatedAt: input.completedAt,
                },
              });
            }
          }

          if (input.status === "completed" && input.result !== undefined) {
            yield* announceFastMode(input.context, input.result);
          }

          const threadDisposition = input.threadDisposition ?? "reusable";
          const promptDropped = input.status !== "completed" && input.promptDropped === true;
          const terminalEvent: ProviderAdapter.ProviderAdapterEvent =
            input.status === "failed"
              ? {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(
                    input.context,
                    `terminal-failure:${input.context.providerTurnId}`,
                  ),
                  status: input.status,
                  failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
                  ...(input.modelCooldown && { modelCooldown: input.modelCooldown }),
                  ...(providerRetry === undefined
                    ? {}
                    : {
                        retry: providerRetry.retry,
                        retryStartedAt: providerRetry.startedAt,
                      }),
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  ...(agentsContinue && runningChildThreadIds.size > 0
                    ? { childTurnsContinue: true as const }
                    : {}),
                }
              : {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  status: input.status,
                  failure: null,
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                };
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: {
                  ...providerTurnPayload({
                    context: input.context,
                    status: input.status,
                    completedAt: input.completedAt,
                  }),
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  turnTokenUsage: normalizeClaudeTurnTokenUsage(
                    input.result,
                    input.context.subagentsByTaskId.size > 0 ||
                      input.context.subagentsByToolUseId.size > 0,
                    input.status,
                    input.context.steeredSegmentUsage,
                    {
                      rootModels: input.context.rootModels,
                      ...(input.result === undefined
                        ? {}
                        : {
                            ledger: addClaudeLedgerUsage(
                              input.context.steeredLedgerUsage,
                              resultLedgerUsage.get(input.result),
                            ),
                          }),
                    },
                  ),
                },
              }),
              // Emit the roster before root settlement so writeFinalRunEvents preserves it.
              Effect.gen(function* () {
                const nativeThreadId = input.context.nativeThreadId;
                const liveQuery = yield* Ref.get(queryContext);
                const held = heldTurnNotificationsByNativeThread.get(nativeThreadId);
                if (held !== undefined) {
                  const heldForTurn = [...held.entries()].flatMap(([taskId, entry]) =>
                    entry.providerTurnId === input.context.providerTurnId ? [taskId] : [],
                  );
                  yield* releaseHeldTurnNotifications(
                    nativeThreadId,
                    input.result,
                    input.context.providerTurnId,
                  );
                  if (heldForTurn.length > 0) {
                    yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, heldForTurn);
                  }
                }
                if (input.status !== "completed" && !processKeepsTasks) {
                  heldTurnNotificationsByNativeThread.delete(nativeThreadId);
                  // Stop cancels Claude's wakeup and an exited process loses it; a failed
                  // turn on a live process leaves it pending. Process exits null the query first.
                  if (input.status !== "failed" || liveQuery === null) {
                    scheduledWakeupsByNativeThread.delete(nativeThreadId);
                    sessionCronsByNativeThread.delete(nativeThreadId);
                  }
                  yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
                  yield* clearNativeThreadTaskIdSet(
                    wakeEligibleBackgroundTasksByNativeThread,
                    nativeThreadId,
                  );
                  yield* clearNativeThreadTaskIdSet(
                    opaqueBackgroundTaskReplayTombstonesByNativeThread,
                    nativeThreadId,
                  );
                }
                const roster = rosterForNativeThread(
                  yield* Ref.get(pendingBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const awaitedTaskIds = taskIdSetForNativeThread(
                  yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const userActionTaskIds = taskIdSetForNativeThread(
                  yield* Ref.get(userActionBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const owedWakeTasks = yield* owedWakeTasksForNativeThread(nativeThreadId);
                // A stopped turn that wrote to the transcript moved past the pinned head.
                const clearConversationHead =
                  (input.status === "completed" || input.context.nativeMessageCursor !== null) &&
                  input.context.input.providerThread.nativeConversationHeadRef !== null;
                const goal = goalsByNativeThread.get(nativeThreadId);
                const goalChecked = goalCheckedTurns.delete(input.context.providerTurnId);
                const terminalReason = input.result?.terminal_reason;
                if (
                  goal?.status === "active" &&
                  goalChecked &&
                  input.status === "completed" &&
                  (terminalReason === undefined || terminalReason === "completed") &&
                  ![...roster.values()].some(defersClaudeGoalCheck) &&
                  !(
                    liveQuery?.nativeThreadId === nativeThreadId &&
                    (yield* liveProcessRunsBackgroundWork(liveQuery, { forGoalCheck: true }))
                  )
                ) {
                  goalsByNativeThread.set(nativeThreadId, {
                    objective: goal.objective,
                    status: "complete",
                    ...(goal.checks === undefined ? {} : { checks: goal.checks }),
                  });
                }
                const providerThread: OrchestrationV2ProviderThread = {
                  ...input.context.input.providerThread,
                  providerSessionId: session.id,
                  ...(clearConversationHead ? { nativeConversationHeadRef: null } : {}),
                  ...(goalsByNativeThread.has(nativeThreadId)
                    ? { goal: goalsByNativeThread.get(nativeThreadId) ?? null }
                    : {}),
                  firstRunOrdinal:
                    input.context.input.providerThread.firstRunOrdinal ??
                    input.context.input.runOrdinal,
                  lastRunOrdinal: input.context.input.runOrdinal,
                  pendingBackgroundTasks: [
                    ...publishedPendingBackgroundTasks(
                      nativeThreadId,
                      roster,
                      awaitedTaskIds,
                      userActionTaskIds,
                    ),
                    ...owedWakeTasks,
                  ],
                  status: input.status === "completed" ? "active" : "idle",
                  updatedAt: input.completedAt,
                };
                yield* rememberProviderThread(providerThread);
                yield* emitProviderEvent({
                  type: "provider_thread.updated" as const,
                  driver: CLAUDE_PROVIDER,
                  providerThread,
                  pendingBackgroundWork: owedWakeTasks.length > 0,
                });
              }),
              emitProviderEvent(terminalEvent),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(activeTurn, (current) =>
            current?.providerTurnId === input.context.providerTurnId ? null : current,
          );
          yield* Deferred.succeed(input.context.canPrepareCompaction, input.status === "completed");
          const providerThreadId = input.context.input.providerThread.id;
          if (
            runningTurnSkills.get(providerThreadId)?.providerTurnId === input.context.providerTurnId
          ) {
            runningTurnSkills.delete(providerThreadId);
          }
          const live = yield* Ref.get(queryContext);
          const pendingSelection = live?.pendingSelection;
          if (
            live !== null &&
            pendingSelection !== undefined &&
            !live.stopping &&
            live.nativeThreadId === input.context.nativeThreadId
          ) {
            live.pendingSelection = undefined;
            yield* applySelectionBeforeWake(live, pendingSelection).pipe(
              Effect.forkIn(sessionScope),
            );
          }
          yield* reportCliGone;
          yield* clearUnansweredRequestWatch(input.context);
          if (
            terminalEvent.status !== "completed" &&
            !(terminalEvent.status === "failed" && terminalEvent.childTurnsContinue === true)
          ) {
            runsClosedToAgents.add(input.context.input.runId);
          }
          // An API error or a cancelled approval ends the turn, not the process and its agents.
          const processOutlivesTurn =
            live !== null &&
            !hasClaudeQueryEnded(live) &&
            live.lastTurn === input.context &&
            !(yield* Ref.get(interruptedTurns)).has(input.context.providerTurnId);
          if (input.status === "completed" || processOutlivesTurn) {
            settledTurnByNativeThread.set(input.context.nativeThreadId, input.context);
          } else {
            settledTurnByNativeThread.delete(input.context.nativeThreadId);
          }
          // A held result keeps the turn open, and Claude can still abort it for the next steer.
          yield* Ref.update(steeredTurns, (current) => {
            const next = new Set(current);
            next.delete(input.context.providerTurnId);
            return next;
          });
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(input.context.providerTurnId);
            return next;
          });
        });

        const emitAssistantTextArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly text: string;
        }) {
          if (input.context.assistant.emittedNativeItemIds.has(input.nativeItemId)) {
            return undefined;
          }
          input.context.assistant.emittedNativeItemIds.add(input.nativeItemId);
          const now = yield* DateTime.now;
          yield* publishAssistantArtifacts({
            ...input,
            status: "completed",
            startedAt: now,
            completedAt: now,
          });
          return now;
        });

        const endSubagentsOfClosedQuery = Effect.fnUntraced(function* (input: {
          readonly closedQuery: ClaudeLiveQueryContext;
          readonly context: ActiveClaudeTurnContext;
          readonly subagents: Iterable<readonly [string, ActiveClaudeSubagent]>;
          readonly buffered: ReadonlyArray<SDKMessage> | undefined;
          readonly interrupted: boolean;
        }) {
          for (const [taskId, subagent] of input.subagents) {
            if (
              subagent.task.status !== "running" ||
              input.closedQuery.subagentsFromEarlierProcesses.has(subagent)
            )
              continue;
            const latestLifecycle = input.buffered?.findLast(
              (
                message,
              ): message is Extract<
                SDKMessage,
                { readonly subtype: "task_started" | "task_notification" }
              > =>
                message.type === "system" &&
                (message.subtype === "task_started" || message.subtype === "task_notification") &&
                message.task_id === taskId,
            );
            const completion =
              latestLifecycle?.subtype === "task_notification" ? latestLifecycle : undefined;
            yield* updateClaudeSubagentNode({
              context: input.context,
              taskId,
              status: completion
                ? claudeTaskOutcome(completion.status)
                : input.interrupted
                  ? "cancelled"
                  : "failed",
              ...(completion === undefined
                ? {}
                : {
                    workflowFrame: completion,
                    result: claudeNotificationResult(completion.summary, subagent.task.title),
                  }),
              processExited: true,
              onlyIfRunningInRun: subagent.task.runId,
            });
          }
        });

        // A query opened while this one was closing inherited the subagents it ran, so
        // nothing else ends them. Leave the live query's own turn, roster and subagents alone.
        const endSubagentsOfReplacedQuery = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
        ) {
          const context = closedQuery.lastTurn;
          if (context === null) return;
          yield* endSubagentsOfClosedQuery({
            closedQuery,
            context,
            subagents: [...(yield* Ref.get(sessionSubagentsByTaskId))].filter(([, subagent]) =>
              closedQuery.handedOffSubagents.has(subagent),
            ),
            buffered: (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages,
            interrupted:
              closedQuery.stopping ||
              (yield* Ref.get(interruptedTurns)).has(context.providerTurnId),
          });
        });

        const finalizeActiveTurnAfterQueryExit = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
          cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
        ) {
          yield* reportCliGone;
          const current = yield* Ref.get(activeTurn);
          // A replacement query can reuse the native thread id; only this query's turn is ours.
          const context = closedQuery.lastTurn;
          if (context === null) return;
          const interrupted =
            closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
          // Finalization can yield to a replacement process; capture ownership and outcomes first.
          const subagents = yield* Ref.get(sessionSubagentsByTaskId);
          const buffered = (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages;
          if (current === context) {
            yield* finalizeActiveTurn({
              context,
              status: interrupted ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
              ...(claudeQueryLeftNoSession(closedQuery) ? { promptDropped: true as const } : {}),
              ...(interrupted
                ? {}
                : {
                    failure: makeProviderFailure({
                      cause: cause === undefined ? undefined : Cause.squash(cause),
                      ...(cause === undefined ? {} : claudeProcessExitFailure(cause)),
                      class: "transport_error",
                    }),
                  }),
            });
          } else {
            yield* resetBackgroundTaskStateForNativeThreadProcess(closedQuery.nativeThreadId, {
              exitedUnexpectedly: !interrupted,
            });
          }
          // Preserve buffered outcomes before Stop clears the wake buffer.
          yield* endSubagentsOfClosedQuery({
            closedQuery,
            context,
            subagents,
            buffered,
            interrupted,
          });
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(context.providerTurnId);
            return next;
          });
          if (cause !== undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-query-stream-failed", {
              providerSessionId: input.providerSessionId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              cause,
            });
          }
        });

        const applyWorkflowProgressWithoutTurn = Effect.fnUntraced(function* (message: SDKMessage) {
          if (message.type !== "system" || message.subtype !== "task_progress") return;
          if (!hasClaudeWorkflowSnapshot(message)) return;
          const taskId = message.task_id;
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.workflow === undefined ||
            registered.task.status !== "running"
          )
            return;
          const workflow = mergeClaudeWorkflowProgress({
            previous: registered.task.workflow,
            failedBeforeStop: failedBeforeWorkflowStop(taskId),
            message,
          });
          if (workflow === undefined) return;
          const now = yield* DateTime.now;
          const progress = text(message.description);
          const workflowWithThreads = withWorkflowMemberThreadIds(
            workflow,
            registered.childThreadId,
          );
          const task = {
            ...registered.task,
            ...(progress === undefined ? {} : { progress }),
            workflow: workflowWithThreads,
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const coordinator = { ...registered, task };
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const latest = current.get(taskId);
            if (latest !== registered || latest.task.status !== "running") {
              return [false, current] as const;
            }
            return [true, new Map(current).set(taskId, coordinator)] as const;
          });
          if (!accepted) return;
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          yield* projectClaudeWorkflowMembers({
            coordinator,
            workflow: workflowWithThreads,
          });
        });

        const bufferWakeMessage = Effect.fnUntraced(function* (wakeInput: {
          readonly nativeThreadId: string;
          readonly source: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = wakeInput.message;
          // A notice whose wake ends in this lifecycle result gets no model turn of its own.
          if (isClaudeEmptyTaskNotificationSuccess(message)) {
            yield* releaseHeldTurnNotifications(
              wakeInput.nativeThreadId,
              message,
              (yield* Ref.get(activeTurn))?.providerTurnId,
            );
          }
          const isNotification =
            message.type === "system" && message.subtype === "task_notification";
          // Claude delivers a subagent-owned task's notice to that subagent, so no root turn replays it.
          const isPendingTaskNotification =
            isNotification &&
            Reflect.get(message, "owned_by_subagent") !== true &&
            (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
              wakeInput.nativeThreadId,
              message.task_id,
            ));
          const bufferedMessages =
            (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.messages ?? [];
          const isNestedSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            (yield* isNestedSubagentTask(message.task_id));
          const isPendingSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            !isNestedSubagentNotification &&
            ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.status ===
              "running" ||
              bufferedMessages.some(
                (entry) =>
                  entry.type === "system" &&
                  entry.subtype === "task_started" &&
                  entry.task_id === message.task_id,
              ));
          // Idle-wake task_started must reach the continuation drain before child frames can find their owner.
          const isNewSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message);
          const isKnownSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
          // A completed subagent that Claude resumes on its own (under its launch
          // call, unlike SendMessage) has no live run left to show it while the
          // root is idle; only a continuation does.
          let isResumedSubagentTaskStarted = false;
          if (
            isKnownSubagentTaskStarted &&
            message.type === "system" &&
            message.subtype === "task_started"
          ) {
            const now = yield* DateTime.now;
            const reopenedTerminalSubagent = yield* Ref.modify(
              sessionSubagentsByTaskId,
              (current) => {
                const registered = current.get(message.task_id);
                if (registered === undefined || registered.task.status === "running") {
                  return [undefined, current] as const;
                }
                const { progress: _staleProgress, ...priorTask } = registered.task;
                return [
                  registered,
                  new Map(current).set(message.task_id, {
                    ...registered,
                    confirmedOutcome: undefined,
                    ...(message.run_id === undefined
                      ? {}
                      : { resultNativeItemId: `task:${message.task_id}:result:${message.run_id}` }),
                    resultItemOrdinal: null,
                    task: {
                      ...priorTask,
                      status: "running",
                      result: null,
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                    },
                  }),
                ] as const;
              },
            );
            if (reopenedTerminalSubagent !== undefined) {
              // The replayed task_started finds the task running, so the old lifecycle's Stop goes here.
              workflowStops.delete(message.task_id);
              isResumedSubagentTaskStarted =
                reopenedTerminalSubagent.runToolUseId === message.tool_use_id;
            }
          }
          const isWakeTurnStart = isClaudeTurnStartMessage(message);
          const isWakeEvidence =
            isPendingTaskNotification ||
            isPendingSubagentNotification ||
            isNestedSubagentNotification ||
            isKnownSubagentTaskStarted ||
            isNewSubagentTaskStarted ||
            isWakeTurnStart ||
            message.type === "assistant" ||
            message.type === "user" ||
            message.type === "result" ||
            message.type === "rate_limit_event";
          if (!isWakeEvidence) {
            return;
          }
          const retired = (yield* Ref.get(requestedContinuations)).get(
            wakeInput.nativeThreadId,
          )?.retired;
          if (
            retired === "unopened" &&
            (isPendingTaskNotification || isPendingSubagentNotification)
          ) {
            yield* releaseContinuationLatch(wakeInput.nativeThreadId);
          } else if (
            retired != null &&
            (isClaudeRootTurnFrame(message) ||
              message.type === "result" ||
              message.type === "rate_limit_event")
          ) {
            if (isClaudeEmptyTaskNotificationSuccess(message)) {
              yield* setRetiredLatch(wakeInput.nativeThreadId, "unopened");
            } else if (message.type === "result") {
              yield* releaseContinuationLatch(wakeInput.nativeThreadId);
              yield* offerBufferedWake(wakeInput.nativeThreadId);
            } else if (isClaudeRootTurnFrame(message)) {
              yield* setRetiredLatch(wakeInput.nativeThreadId, "opened");
              yield* dropSettledSubagents(
                wakeInput.nativeThreadId,
                claudeSettledSubagentToolUseIds([message]),
              );
            }
            return;
          }
          const notificationSummary =
            isNotification && typeof message.summary === "string" && message.summary.length > 0
              ? message.summary
              : null;
          if (isPendingTaskNotification) {
            yield* recordWakeReport(
              wakeInput.nativeThreadId,
              message.task_id,
              yield* opaqueTaskWakeReport(wakeInput.nativeThreadId, message),
            );
          } else if (isPendingSubagentNotification) {
            const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
            const started = bufferedMessages.find(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                entry.task_id === message.task_id,
            );
            yield* recordWakeReport(wakeInput.nativeThreadId, message.task_id, {
              kind: "subagent",
              label:
                registered?.task.title ??
                (started?.type === "system" && started.subtype === "task_started"
                  ? started.description
                  : undefined),
              outcome: claudeTaskOutcome(message.status),
              childThreadId: registered?.childThreadId,
            });
          }
          if (message.type === "result") {
            bufferedResultArrivals.set(message, yield* DateTime.now);
          }
          bufferedWakeSources.set(message, wakeInput.source);
          if (isClaudeRootTurnFrame(message)) {
            yield* forgetAbsorbedWake(wakeInput.nativeThreadId);
          }
          if (
            isWakeTurnStart &&
            !possibleScheduledWakeStarts.has(message) &&
            (yield* hasRunningClaudeMonitor(wakeInput.nativeThreadId))
          ) {
            monitorEventWakeStarts.add(message);
          }
          yield* Ref.update(wakeBuffers, (current) => {
            const existing = current.get(wakeInput.nativeThreadId);
            const updated = new Map(current);
            updated.set(wakeInput.nativeThreadId, {
              messages: [...(existing?.messages ?? []), message],
              detail: notificationSummary ?? existing?.detail ?? null,
            });
            return updated;
          });
          if (isPendingTaskNotification) {
            yield* consumeWakeEligibilityForBufferedNotification(
              wakeInput.nativeThreadId,
              message.task_id,
            );
          }
          if (message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message)) {
            yield* Ref.update(requestedContinuations, (current) => {
              const latch = current.get(wakeInput.nativeThreadId);
              if (latch === undefined || latch.end !== undefined) return current;
              return new Map(current).set(wakeInput.nativeThreadId, { ...latch, end: message });
            });
          }
          // Open continuations only after root init, user, assistant, or result frames prove a wake began.
          // Background child frames can stream while the root is idle.
          const buffered = (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId);
          const hasBufferedNotification =
            buffered?.messages.some(
              (entry) => entry.type === "system" && entry.subtype === "task_notification",
            ) ?? false;
          const isNativeOpaqueWakeFrame =
            hasBufferedNotification &&
            (message.type === "assistant" || message.type === "user") &&
            parentToolUseIdFromSdkMessage(message) === null;
          if (
            !isPendingSubagentNotification &&
            !isResumedSubagentTaskStarted &&
            !isNativeOpaqueWakeFrame &&
            !isWakeTurnStart &&
            message.type !== "result"
          ) {
            return;
          }
          yield* offerWakeContinuation(wakeInput.nativeThreadId);
          // Before the subagent's outcome, so a delegated task waits for the continuation's run.
          if (isPendingSubagentNotification && (yield* Ref.get(activeTurn)) === null) {
            yield* emitRosterUpdate(wakeInput.nativeThreadId, null);
          }
        });

        const offerWakeContinuation = Effect.fnUntraced(function* (nativeThreadId: string) {
          const route = (yield* Ref.get(lastTurnRouteByNativeThread)).get(nativeThreadId);
          if (route === undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-wake-turn-unroutable", {
              providerSessionId: input.providerSessionId,
              nativeThreadId,
            });
            return;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          const token = Symbol(nativeThreadId);
          // A recorded report names finished work, which outranks Monitor progress.
          const monitorEvent =
            ((yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId)?.size ?? 0) ===
              0 && isClaudeMonitorEventWake(buffered?.messages ?? []);
          const shouldOffer = yield* Ref.modify(requestedContinuations, (current) => {
            if (current.has(nativeThreadId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.set(nativeThreadId, {
              token,
              end: buffered?.messages.find(
                (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
              ),
              retired: null,
              monitorEvent,
            });
            return [true, updated] as const;
          });
          if (!shouldOffer) {
            return;
          }
          const reports = yield* takeWakeReports(nativeThreadId);
          const notification = backgroundWorkNotification(
            monitorEvent
              ? [{ kind: "monitor", outcome: "updated" }]
              : [...(reports?.values() ?? [])].map((entry) => entry.report),
          );
          yield* Effect.logInfo("orchestration-v2.claude-wake-turn-detected", {
            providerSessionId: input.providerSessionId,
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
          });
          // A process reset can clear and re-latch this thread; a stale request must not retire the newer wake.
          const retire = (): Effect.Effect<void> =>
            sdkMessageLock.withPermits(1)(
              retireOfferedWake(nativeThreadId, token).pipe(Effect.andThen(announceTurnChange)),
            );
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver: CLAUDE_PROVIDER,
            detail: buffered?.detail ?? null,
            ...(notification === null ? {} : { notification }),
            clearIfCurrent: retire,
            onRunEndedWithoutStarting: retire,
          });
        });

        // Drops what the unstarted continuation would have shown. Starts of subagents still running stay
        // because later child frames and notifications resolve their owner from them.
        const retireOfferedWake = Effect.fnUntraced(function* (
          requestedNativeThreadId: string,
          token: symbol,
        ) {
          const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch?.token !== token) return;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
          const messages = buffered ?? [];
          const endIndex =
            latch.end === undefined ? messages.length - 1 : messages.indexOf(latch.end);
          const retired = messages.slice(0, endIndex + 1);
          const later = messages.slice(endIndex + 1);
          const retiredTaskIds = new Set(
            retired.flatMap((entry) =>
              entry.type === "system" && entry.subtype === "task_notification"
                ? [entry.task_id]
                : [],
            ),
          );
          const settledToolUseIds = claudeSettledSubagentToolUseIds(retired);
          const kept = [
            ...retired.filter(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                !retiredTaskIds.has(entry.task_id) &&
                (entry.tool_use_id === undefined || !settledToolUseIds.has(entry.tool_use_id)),
            ),
            ...later,
          ];
          if (!(yield* replaceWakeBuffer(nativeThreadId, buffered, kept, retiredTaskIds))) return;
          for (const taskId of retiredTaskIds) {
            yield* clearPendingBackgroundTask(nativeThreadId, taskId);
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* clearOpaqueBackgroundTaskReplayTombstone(nativeThreadId, taskId);
          }
          yield* releaseHeldTurnNotifications(
            nativeThreadId,
            undefined,
            (yield* Ref.get(activeTurn))?.providerTurnId,
          );
          yield* endClaudeMonitorTasks((taskId) => retiredTaskIds.has(taskId));
          const providerThread = yield* sessionEvents.lastProviderThread(nativeThreadId);
          if (providerThread !== undefined)
            yield* emitProviderThreadRoster({ nativeThreadId, providerThread });
          if (latch.end === undefined) {
            // A lifecycle result closes the root frames before it without opening the wake's turn.
            const sinceLifecycleResult = retired.slice(
              retired.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1,
            );
            yield* setRetiredLatch(
              nativeThreadId,
              sinceLifecycleResult.some(isClaudeRootTurnFrame) ? "opened" : "unopened",
            );
            return;
          }
          yield* releaseContinuationLatch(nativeThreadId);
          yield* forgetAbsorbedWake(nativeThreadId);
          yield* offerBufferedWake(nativeThreadId);
        });

        const setRetiredLatch = (nativeThreadId: string, retired: "unopened" | "opened") =>
          Ref.update(requestedContinuations, (current) => {
            const latch = current.get(nativeThreadId);
            return latch === undefined || latch.retired === retired
              ? current
              : new Map(current).set(nativeThreadId, { ...latch, retired });
          });

        // Compare-and-set: a process reset clears the buffer without the SDK message lock, and must not be undone.
        const replaceWakeBuffer = Effect.fnUntraced(function* (
          nativeThreadId: string,
          expected: ReadonlyArray<SDKMessage> | undefined,
          messages: ReadonlyArray<SDKMessage>,
          droppedTaskIds: ReadonlySet<string>,
        ) {
          const replaced = yield* Ref.modify(wakeBuffers, (current) => {
            if (current.get(nativeThreadId)?.messages !== expected)
              return [false, current] as const;
            const updated = new Map(current);
            if (messages.length === 0) updated.delete(nativeThreadId);
            else
              updated.set(nativeThreadId, { messages, detail: claudeWakeBufferDetail(messages) });
            return [true, updated] as const;
          });
          if (!replaced) return false;
          yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns, reports };
            const remaining = new Map(
              [...threadReports].filter(([taskId]) => !droppedTaskIds.has(taskId)),
            );
            const updatedReports = new Map(reports);
            if (remaining.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, remaining);
            return { userTurns, reports: updatedReports };
          });
          return true;
        });

        // A retired wake's dropped tool results still settle the subagents it kept for later frames.
        const dropSettledSubagents = Effect.fnUntraced(function* (
          nativeThreadId: string,
          settledToolUseIds: ReadonlySet<string>,
        ) {
          if (settledToolUseIds.size === 0) return;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
          const messages = buffered ?? [];
          const settledTaskIds = new Set(
            messages.flatMap((entry) =>
              entry.type === "system" &&
              entry.subtype === "task_started" &&
              entry.tool_use_id !== undefined &&
              settledToolUseIds.has(entry.tool_use_id)
                ? [entry.task_id]
                : [],
            ),
          );
          const kept = messages.filter((entry) => {
            const parentToolUseId = parentToolUseIdFromSdkMessage(entry);
            return (
              (parentToolUseId === null || !settledToolUseIds.has(parentToolUseId)) &&
              !(entry.type === "system" && "task_id" in entry && settledTaskIds.has(entry.task_id))
            );
          });
          if (kept.length === messages.length) return;
          yield* replaceWakeBuffer(nativeThreadId, buffered, kept, settledTaskIds);
        });

        // After a retired wake releases its latch, a wake buffered behind it has had no offer of its own.
        const offerBufferedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
          const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          if (yield* holdsBufferedWake(nativeThreadId, messages))
            yield* offerWakeContinuation(nativeThreadId);
        });

        const holdsBufferedWake = Effect.fnUntraced(function* (
          nativeThreadId: string,
          messages: ReadonlyArray<SDKMessage>,
        ) {
          const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId);
          // A lifecycle result ends no turn, and closes the root frames before it.
          return (
            messages
              .slice(messages.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1)
              .some(isClaudeRootTurnFrame) ||
            messages.some(
              (entry) =>
                (entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry)) ||
                (entry.type === "system" &&
                  entry.subtype === "task_notification" &&
                  reports?.get(entry.task_id)?.report.kind === "subagent"),
            )
          );
        });

        // Untraced like the roster message handling: it runs for every streamed roster change.
        const emitRosterUpdate = Effect.fnUntraced(function* (
          nativeThreadId: string,
          activeContext: ActiveClaudeTurnContext | null,
        ) {
          const baseThread =
            activeContext?.input.providerThread ??
            (yield* sessionEvents.lastProviderThread(nativeThreadId));
          if (baseThread === undefined) {
            return;
          }
          const status =
            activeContext === null
              ? ("idle" as const)
              : baseThread.status === "idle"
                ? ("active" as const)
                : baseThread.status;
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: baseThread,
            status,
          });
        });

        const findWorkflowMemberToolCall = Effect.fnUntraced(function* (toolUseId: string) {
          for (const member of (yield* Ref.get(workflowMemberStates)).values()) {
            const toolCall = member.toolCalls.get(toolUseId);
            if (toolCall !== undefined) return toolCall;
          }
          return undefined;
        });

        const backgroundTaskLaunch = Effect.fnUntraced(function* (
          activeContext: ActiveClaudeTurnContext | null,
          toolUseId: string | undefined,
        ) {
          // A background subagent keeps launching shells after the root turn settles.
          const launch =
            toolUseId === undefined
              ? undefined
              : (activeContext?.toolCalls.get(toolUseId) ??
                subagentToolCalls.get(toolUseId) ??
                (yield* findWorkflowMemberToolCall(toolUseId)));
          const command =
            launch?.classification.itemType === "command_execution" ||
            launch?.toolName === "Monitor"
              ? firstStringInputField(launch.input, ["command"])
              : undefined;
          if (launch === undefined || command === undefined) return {};
          return {
            command,
            itemId: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: launch.nativeItemId,
            }),
            sourceThreadId: launch.threadId,
          };
        });

        const applyBackgroundTaskRosterMessage = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly message: SDKMessage;
          readonly activeContext: ActiveClaudeTurnContext | null;
        }) {
          const message = input.message;
          let rosterChanged = false;

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            const roster = Reflect.get(message, "tasks");
            if (!Array.isArray(roster)) {
              return false;
            }
            const nextTasks: OrchestrationV2PendingBackgroundTask[] = [];
            const listedTaskIds = new Set(
              roster.flatMap((entry) => {
                const taskId =
                  entry !== null && typeof entry === "object"
                    ? Reflect.get(entry, "task_id")
                    : undefined;
                return typeof taskId === "string" ? [taskId] : [];
              }),
            );
            const monitorTasks = yield* endClaudeMonitorTasks(
              (taskId, task) =>
                task.nativeThreadId === input.nativeThreadId && !listedTaskIds.has(taskId),
            );
            const toolUseIds = new Map(yield* Ref.get(toolUseIdsByTaskId));
            // A live task keeps its tool call after the bounded map evicts it.
            const current = rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              input.nativeThreadId,
            );
            for (const [taskId, task] of current) {
              if (task.nativeItemId !== undefined && !toolUseIds.has(taskId)) {
                toolUseIds.set(taskId, task.nativeItemId);
              }
            }
            for (const entry of roster) {
              const task = parseClaudeBackgroundTaskEntry(entry, monitorTasks, toolUseIds);
              if (task !== null) {
                // A foreground command Claude moved to the background first appears here.
                nextTasks.push({
                  ...(yield* backgroundTaskLaunch(input.activeContext, task.nativeItemId)),
                  ...task,
                });
              }
            }
            yield* replacePendingBackgroundTasks(input.nativeThreadId, nextTasks);
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_started") {
            if (!isClaudeNonSubagentTask(message)) {
              return false;
            }
            const toolUseId = message.tool_use_id?.trim() || undefined;
            if (toolUseId !== undefined) {
              // A foreground command can move to the background later, so remember every one.
              yield* Ref.update(toolUseIdsByTaskId, (current) => {
                const updated = new Map(current).set(message.task_id, toolUseId);
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              });
            }
            if (message.is_backgrounded === false) {
              return false;
            }
            yield* upsertPendingBackgroundTask(input.nativeThreadId, {
              ...(yield* backgroundTaskLaunch(input.activeContext, message.tool_use_id)),
              ...claudePendingBackgroundTask({
                taskId: message.task_id,
                taskType: claudeTaskTypeFromSdkMessage(message),
                startedByMonitor: yield* isClaudeMonitorTask({
                  nativeThreadId: input.nativeThreadId,
                  taskId: message.task_id,
                  toolUseId: message.tool_use_id,
                }),
                description:
                  typeof message.description === "string" ? message.description : undefined,
                parentTaskId: Reflect.get(message, "parent_task_id"),
                toolUseId,
              }),
            });
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_notification") {
            yield* endClaudeMonitorTasks((taskId) => taskId === message.task_id);
            yield* Ref.update(toolUseIdsByTaskId, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Map(current);
              updated.delete(message.task_id);
              return updated;
            });
            const turn = input.activeContext;
            const notifiedTask =
              turn !== null &&
              turn === (yield* Ref.get(activeTurn)) &&
              (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
                input.nativeThreadId,
                message.task_id,
              ))
                ? (rosterForNativeThread(
                    yield* Ref.get(pendingBackgroundTasksByNativeThread),
                    input.nativeThreadId,
                  ).get(message.task_id) ??
                  (yield* sessionEvents.lastProviderThread(
                    input.nativeThreadId,
                  ))?.pendingBackgroundTasks?.find((task) => task.taskId === message.task_id))
                : undefined;
            const removed = yield* clearPendingBackgroundTask(
              input.nativeThreadId,
              message.task_id,
            );
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              input.nativeThreadId,
              message.task_id,
            );
            if (turn !== null && notifiedTask !== undefined) {
              let held = heldTurnNotificationsByNativeThread.get(input.nativeThreadId);
              if (held === undefined) {
                held = new Map();
                heldTurnNotificationsByNativeThread.set(input.nativeThreadId, held);
              }
              held.set(notifiedTask.taskId, {
                providerTurnId: turn.providerTurnId,
                task: notifiedTask,
                ...(message.run_id === undefined ? {} : { runId: message.run_id }),
              });
            }
            rosterChanged = removed;
          }

          if (!rosterChanged) {
            return false;
          }

          yield* emitRosterUpdate(input.nativeThreadId, input.activeContext);
          return true;
        });

        const settledTurnForSubagentFrame = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined) {
            return null;
          }
          const userResults = claudeToolResultBlocksFromUserMessage(message);
          if (
            message.type === "user" &&
            userResults.length > 0 &&
            userResults.length === message.message.content.length &&
            userResults.every(
              (toolResult) => findToolCall(settled, toolResult.tool_use_id) !== undefined,
            )
          ) {
            return settled;
          }
          const bufferedStarts = (
            (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []
          ).flatMap((entry) =>
            entry.type === "system" &&
            entry.subtype === "task_started" &&
            !isClaudeNonSubagentTask(entry)
              ? [entry]
              : [],
          );
          // A nested agent's task_started names only its own launch call; route it by its owner.
          const parentToolUseId =
            message.type === "system" &&
            message.subtype === "task_started" &&
            message.tool_use_id !== undefined
              ? (pendingSubagentLaunchesByToolUseId.get(message.tool_use_id)?.ownerToolUseId ??
                null)
              : parentToolUseIdFromSdkMessage(message);
          const taskId =
            message.type === "system" && message.subtype === "task_progress"
              ? message.task_id
              : parentToolUseId === null
                ? undefined
                : (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(parentToolUseId);
          const returnedToolUseIds = new Set(
            [...claudeToolResultBlocksFromAssistantMessage(message), ...userResults].map(
              (toolResult) => toolResult.tool_use_id,
            ),
          );
          if (
            bufferedStarts.some(
              (start) =>
                start.task_id === taskId ||
                (start.tool_use_id !== undefined &&
                  (start.tool_use_id === parentToolUseId ||
                    returnedToolUseIds.has(start.tool_use_id))),
            )
          ) {
            return null;
          }
          if (taskId === undefined) {
            return parentToolUseId === null ? null : settled;
          }
          if (
            returnedToolUseIds.size > 0 &&
            bufferedStarts.some((start) => start.tool_use_id === undefined)
          ) {
            return null;
          }
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (subagent?.task.status !== "running") return null;
          // The owner's run would drop its new agent; the next wake's run shows it.
          const ownerRunClosed =
            subagent.task.runId !== null && runsClosedToAgents.has(subagent.task.runId);
          return ownerRunClosed && message.type === "system" && message.subtype === "task_started"
            ? null
            : settled;
        });

        const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
          readonly replayed?: boolean;
        }) {
          const liveQuery = yield* Ref.get(queryContext);
          if (liveQuery?.query !== input.query) {
            return;
          }

          const message = input.message;
          if (message.type === "prompt_suggestion") {
            // Arrives after `result`; offer it only while the completed turn is still the latest.
            // A continuation can settle from buffered frames first, so its suggestion may be a user turn's.
            const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
            if (
              settled === undefined ||
              !liveQuery.options.promptSuggestions ||
              !canSuggestPrompt(settled.input) ||
              !(yield* promptSuggestionsEnabled) ||
              (yield* Ref.get(activeTurn)) !== null
            ) {
              return;
            }
            const text = offerablePromptSuggestion(settled.input, message.suggestion);
            if (text !== null) {
              yield* emitProviderEvent({
                type: "prompt_suggestion.updated",
                driver: CLAUDE_PROVIDER,
                threadId: settled.input.threadId,
                runId: settled.input.runId,
                text,
              });
            }
            return;
          }
          const peerMessageHold =
            message.type === "system" ? decodeClaudePeerMessageHold(message) : Option.none();
          if (Option.isSome(peerMessageHold)) {
            const hold = peerMessageHold.value;
            const notice = claudePeerMessageHoldNotice(hold);
            const active = yield* Ref.get(activeTurn);
            const context = active ?? liveQuery.lastTurn;
            if (notice === undefined || context === null) return;
            const nativeItemId = `peer-message-hold:${hold.hold_id}:${hold.state}`;
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              // The receiver is usually idle, with no run left to store the notice.
              ...(active === null ? { sessionScoped: true } : {}),
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "system_notice",
                status: "completed",
                title: notice,
                message: notice,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return;
          }
          // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
          yield* trackClaudeMonitorCalls(message);
          yield* trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
          // Update before routing because the idle wake gate reads this.
          if (
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message) &&
            (message.spawn_depth ?? 1) > 1
          ) {
            yield* Ref.update(nestedSubagentTaskIds, (current) =>
              current.has(message.task_id) ? current : new Set(current).add(message.task_id),
            );
          }
          if (message.type === "rate_limit_event") {
            const rateLimitInfo = message.rate_limit_info;
            if (!rateLimitInfo) return;
            const names = adapterOptions.scopedLimitNames
              ? yield* Ref.get(adapterOptions.scopedLimitNames)
              : { overageIncluded: undefined };
            const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
            const now = yield* DateTime.now;
            if (update && adapterOptions.onUsageLimits) {
              yield* adapterOptions.onUsageLimits({
                ...update,
                checkedAt: DateTime.formatIso(now),
              });
            }
            const context = yield* Ref.get(activeTurn);
            if (context === null) {
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
              return;
            }
            const overageAllowed = claudeOverageAllowed(rateLimitInfo);
            const blocked = rateLimitInfo.status === "rejected" && !overageAllowed;
            const limitType = rateLimitInfo.rateLimitType ?? "unknown";
            if (blocked) {
              context.rateLimitResetTimes.set(
                limitType,
                claudeUsageLimitResetAt(rateLimitInfo.resetsAt),
              );
            } else if (
              rateLimitInfo.status === "allowed" ||
              rateLimitInfo.status === "allowed_warning" ||
              overageAllowed
            ) {
              context.rateLimitResetTimes.delete(limitType);
            }
            if (blocked) {
              const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
              if (!context.announcedUsageLimits.has(limitKey)) {
                context.announcedUsageLimits.add(limitKey);
                const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
                const notice = describeClaudeUsageLimit(
                  rateLimitInfo,
                  DateTime.toEpochMillis(now),
                  names,
                );
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    nodeId: context.input.rootNodeId,
                    providerThreadId: context.input.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
            return;
          }
          const context =
            (yield* Ref.get(activeTurn)) ??
            (yield* settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
          if (context === null) {
            if (isClaudeLocalCommandEcho(message) || isClaudeConversationNotFoundResult(message)) {
              return;
            }
            // As it resumes, Claude reports background work that ended with the last process. Those
            // notices go with the next prompt: their init and empty result are no turn to show.
            // Neither are rate limits, or what a stopped agent of the last process still sent.
            const startsReport = isClaudeTurnStartMessage(message);
            if (
              !liveQuery.endedTurn &&
              (startsReport || isClaudeEmptyTaskNotificationSuccess(message)) &&
              !(yield* Ref.get(requestedContinuations)).has(liveQuery.nativeThreadId)
            ) {
              const buffered = (yield* Ref.get(wakeBuffers)).get(
                liveQuery.nativeThreadId,
              )?.messages;
              const taskIds = yield* Ref.get(sessionSubagentTaskIdsByToolUseId);
              const subagents = yield* Ref.get(sessionSubagentsByTaskId);
              const hasMore = buffered?.some((entry) => {
                if (entry.type === "rate_limit_event") return false;
                const toolUseId = entry.type === "user" ? entry.parent_tool_use_id : null;
                const taskId = toolUseId === null ? undefined : taskIds.get(toolUseId);
                return taskId === undefined || subagents.get(taskId)?.task.status !== "cancelled";
              });
              if (hasMore !== true) {
                liveQuery.unprovenInit = startsReport ? message : undefined;
                if (buffered !== undefined) {
                  yield* replaceWakeBuffer(
                    liveQuery.nativeThreadId,
                    buffered,
                    // A turn that follows the init still needs its limits.
                    startsReport
                      ? buffered.filter((entry) => entry.type === "rate_limit_event")
                      : [],
                    new Set(),
                  );
                }
                return;
              }
            }
            const init = liveQuery.unprovenInit;
            if (
              init !== undefined &&
              (isClaudeRootTurnFrame(message) || message.type === "result")
            ) {
              liveQuery.unprovenInit = undefined;
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message: init,
              });
            }
            yield* applyWorkflowProgressWithoutTurn(message);
            // Buffer wake evidence before clearing the task from the roster.
            if (message.type === "system" && message.subtype === "task_notification") {
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
              const hasBufferedStart =
                (yield* Ref.get(wakeBuffers))
                  .get(liveQuery.nativeThreadId)
                  ?.messages.some(
                    (entry) =>
                      entry.type === "system" &&
                      entry.subtype === "task_started" &&
                      entry.task_id === message.task_id,
                  ) ?? false;
              const canApplyOutcome =
                subagentStopOutcomes.has(message.task_id) ||
                (!hasBufferedStart && registered?.task.workflow === undefined);
              if (registered !== undefined && settled !== undefined && canApplyOutcome) {
                yield* discardBufferedSubagentStarts(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  message,
                );
                yield* updateClaudeSubagentNode({
                  context: settled,
                  taskId: message.task_id,
                  ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                  workflowFrame: message,
                  nativeOutcome: message,
                  result: claudeNotificationResult(message.summary, registered.task.title),
                  status: claudeTaskOutcome(message.status),
                  onlyIfRunningInRun: registered.task.runId,
                });
              }
            } else {
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
            }
            return;
          }
          if (message.type === "stream_event") {
            if (
              !message.parent_tool_use_id &&
              (context.unansweredRequestWatch !== undefined ||
                context.unansweredRequestSince !== undefined ||
                sessionEvents.hasStartupPhase) &&
              context === (yield* Ref.get(activeTurn))
            ) {
              context.unansweredRequestSince = undefined;
              if (context.unansweredRequestWatch !== undefined) {
                yield* clearUnansweredRequestWatch(context);
              }
              if (sessionEvents.hasStartupPhase) yield* reportStartupPhase(undefined);
            }
          } else if (context === (yield* Ref.get(activeTurn))) {
            // The next tool round's request carries every notice held so far.
            if (
              message.type === "user" &&
              message.parent_tool_use_id == null &&
              claudeToolResultBlocksFromUserMessage(message).length > 0
            ) {
              context.owesSubagentWake = false;
              if (message.uuid !== undefined && input.replayed !== true) {
                context.resumableEntryUuid = message.uuid;
              }
              const held = heldTurnNotificationsByNativeThread.get(liveQuery.nativeThreadId);
              if (held !== undefined) {
                for (const [taskId, entry] of held) {
                  if (entry.providerTurnId === context.providerTurnId) held.delete(taskId);
                }
                if (held.size === 0)
                  heldTurnNotificationsByNativeThread.delete(liveQuery.nativeThreadId);
              }
              // A wake's tool call can start before this turn's prompt reaches Claude and return after.
              // Its result joins the buffered call, or the wake's run would replay the call as failed.
              const resultIds = new Set(
                claudeToolResultBlocksFromUserMessage(message).map((block) => block.tool_use_id),
              );
              const buffered = (yield* Ref.get(wakeBuffers)).get(liveQuery.nativeThreadId);
              if (
                !bufferedWakeSources.has(message) &&
                buffered?.messages.some((entry) =>
                  claudeToolUseBlocksFromAssistantMessage(entry).some((toolUse) =>
                    resultIds.has(toolUse.id),
                  ),
                )
              ) {
                yield* bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  source: liveQuery.query,
                  message,
                });
                return;
              }
            }
            const lifecycle = claudePromptLifecycle(message);
            if (
              (message.type === "system" &&
                message.subtype === "status" &&
                message.status === "requesting") ||
              (lifecycle?.state === "started" && lifecycle.uuid === context.promptUuid)
            ) {
              // The first request can take seconds after startup. Show normal turn activity while it runs.
              if (sessionEvents.hasStartupPhase) yield* reportStartupPhase(undefined);
              const since = yield* DateTime.now;
              context.unansweredRequestSince = since;
              const previousWatch = context.unansweredRequestWatch;
              // Only the wait is interruptible: a fired failure runs on its own fiber.
              context.unansweredRequestWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
                Effect.andThen(
                  failUnansweredRequest(context, since).pipe(Effect.forkIn(sessionScope)),
                ),
                Effect.forkIn(sessionScope),
              );
              if (previousWatch !== undefined) yield* Fiber.interrupt(previousWatch);
              // A turn that settled meanwhile already cleared its watch, so drop the new one too.
              if ((yield* Ref.get(activeTurn)) !== context) {
                yield* clearUnansweredRequestWatch(context);
              }
            } else if (
              // Background tasks from earlier turns keep streaming while the root request hangs.
              // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
              Reflect.get(message, "parent_tool_use_id") == null &&
              !(
                message.type === "system" &&
                message.subtype.startsWith("task_") &&
                !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
              )
            ) {
              context.unansweredRequestSince = undefined;
              if (context.unansweredRequestWatch !== undefined) {
                yield* clearUnansweredRequestWatch(context);
              }
              if (sessionEvents.hasStartupPhase) yield* reportStartupPhase(undefined);
            }
          }
          const focusedPlugin =
            message.type === "system" ? claudeFocusRequestedPanePlugin(message) : null;
          if (focusedPlugin !== null && context === (yield* Ref.get(activeTurn))) {
            yield* Effect.logWarning("orchestration-v2.claude-mod-pane-focus-unsupported", {
              providerTurnId: context.providerTurnId,
              plugin: focusedPlugin,
            });
            liveQuery.stopping = true;
            yield* finalizeActiveTurn({
              context,
              status: "failed",
              completedAt: yield* DateTime.now,
              failure: makeProviderFailure({
                class: "provider_error",
                code: "claude_mod_ui_unsupported",
                message: `The Claude Code mod "${focusedPlugin}" is waiting for input in its terminal pane, which Liverary cannot show. Disable the mod for sessions run from Liverary, or run the task in the Claude Code terminal.`,
              }),
            });
            // Closing ends the CLI process and abandons the held tool call
            // without answering it. Not interrupt: the held CLI may never ack it.
            yield* liveQuery.query.close.pipe(Effect.ignore);
            return;
          }
          const stopHookFeedback =
            message.type === "user" ? claudeStopHookFeedback(message) : undefined;
          if (
            message.type === "user" &&
            stopHookFeedback !== undefined &&
            nextClaudeGoal(
              goalsByNativeThread.get(liveQuery.nativeThreadId) ?? null,
              message,
              yield* DateTime.now,
            ) === undefined
          ) {
            const now = yield* DateTime.now;
            // Claude ended its native turn on this reply; the run continues only for the hook.
            const answer = context.assistant.lastReply;
            if (answer !== null) {
              yield* publishAssistantArtifacts({
                context,
                ...answer,
                createdAt: answer.startedAt,
                status: "completed",
                completedAt: now,
                finalAnswer: true,
              });
            }
            const nativeItemId =
              message.uuid ?? `stop-hook:${context.providerTurnId}:${context.itemOrdinals.size}`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: message.uuid === undefined ? "weak" : "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "notification",
                status: "completed",
                title: "Stop hook asked Claude to continue",
                source: { kind: "system" },
                outcome: "updated",
                summary: "Stop hook asked Claude to continue",
                detail: stopHookFeedback.trim(),
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
          }
          if (message.type !== "stream_event") {
            yield* trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });
            if (
              message.type === "system" &&
              message.subtype === "notification" &&
              message.key === "fast-mode-overage-rejected" &&
              message.text
            ) {
              context.fastModeRefusal = message.text;
            }
          }

          if (message.type === "stream_event" && !message.parent_tool_use_id) {
            const event = message.event;
            if (
              event.type === "content_block_delta" &&
              event.delta.type === "text_delta" &&
              event.delta.text.trim() &&
              context.assistant.messageId !== null &&
              context.assistant.abandonedMessageIds.size > 0
            )
              yield* withdrawAbandonedText(context, context.assistant.messageId);
            if (
              event.type === "content_block_start" &&
              (event.content_block.type === "tool_use" ||
                event.content_block.type === "server_tool_use" ||
                event.content_block.type === "mcp_tool_use")
            ) {
              const toolName = event.content_block.name;
              if (toolName !== "Agent" && toolName !== "TodoWrite") {
                context.streamToolBlocks.set(event.index, {
                  nativeItemId: event.content_block.id,
                  toolName,
                  partialJson: "",
                });
                yield* ensureToolCallStarted({
                  context,
                  nativeItemId: event.content_block.id,
                  toolName,
                  toolInput: claudeNativeToolInputFromUnknown(event.content_block.input),
                  parentToolUseId: null,
                  streamed: true,
                });
              }
            } else if (
              event.type === "content_block_delta" &&
              event.delta.type === "input_json_delta"
            ) {
              const block = context.streamToolBlocks.get(event.index);
              if (block !== undefined) {
                const chunk = event.delta.partial_json;
                block.partialJson += chunk;
                const fields = chunk.includes('"')
                  ? extractStreamedToolField(block.partialJson)
                  : null;
                if (fields !== null) {
                  context.streamToolBlocks.delete(event.index);
                  yield* ensureToolCallStarted({
                    context,
                    nativeItemId: block.nativeItemId,
                    toolName: block.toolName,
                    toolInput: claudeNativeToolInputFromRecord(fields),
                    parentToolUseId: null,
                    streamed: true,
                  });
                } else if (block.partialJson.length >= STREAMED_TOOL_JSON_SCAN_LIMIT) {
                  context.streamToolBlocks.delete(event.index);
                }
              }
            } else if (event.type === "content_block_stop") {
              context.streamToolBlocks.delete(event.index);
            }
            yield* context.assistant.receive(event);
            if (event.type === "message_stop")
              yield* scheduleSteerBackgroundMoves(context, liveQuery);
            if (event.type === "message_start" || event.type === "message_delta") {
              yield* emitContextUsage(context, event);
            }
            return;
          }
          // A steer's aborted_streaming result keeps its cut-off text; only a retry inside one request is abandoned.
          if (message.type === "result") context.assistant.abandonedMessageIds.clear();
          if (
            message.type === "assistant" &&
            !message.parent_tool_use_id &&
            message.message.model !== "<synthetic>" &&
            message.message.content.some(
              (block) => block.type === "text" && block.text.trim() !== "",
            )
          )
            yield* withdrawAbandonedText(context, message.message.id);
          const snapshot =
            message.type === "assistant" && !message.parent_tool_use_id
              ? yield* context.assistant.snapshot(message)
              : undefined;

          if (message.type === "result") {
            context.resumableEntryUuid = null;
          } else if (
            message.type === "conversation_reset" ||
            (message.type === "system" && message.subtype === "compact_boundary")
          ) {
            context.resumableEntryUuid = undefined;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.parent_tool_use_id === null) {
              // CLI notices and API errors arrive as assistant messages from "<synthetic>".
              if (message.message.model && message.message.model !== "<synthetic>") {
                context.rootModels.add(message.message.model);
                context.fastModeReplySpeed = message.message.usage?.speed ?? null;
                if (context.fastModeReplySpeed === "fast") {
                  context.fastModeRefusal = undefined;
                  announcedFastModeNotices.delete(liveQuery.nativeThreadId);
                }
                context.executedModel = resolveClaudeReportedModelSlug(
                  modelCatalog,
                  message.message.model,
                );
              }
              // Subagent uuids exist only in the sidechain transcript, so resume and fork cannot target them.
              if (
                !liveQuery.resumesAtThinking &&
                message.message.content.length > 0 &&
                message.message.content.every(
                  (block) => block.type === "thinking" || block.type === "redacted_thinking",
                )
              ) {
                // Claude stores steers it answers together under the last uuid. A steer read before
                // the result is an attachment, which Claude cannot resume at.
                if (context.resumableEntryUuid === null) {
                  context.resumableEntryUuid = claudeEchoedPromptUuids(message)
                    .filter((uuid) => context.steerUuids.has(uuid))
                    .at(-1);
                }
                context.nativeMessageCursor = context.resumableEntryUuid ?? message.uuid;
              } else {
                context.nativeMessageCursor = message.uuid;
                context.resumableEntryUuid = message.uuid;
              }
              context.latestAssistantRateLimit =
                message.error === "rate_limit" ? { type: null, resetAt: null } : null;
              if (message.error === "rate_limit" && isClaudeBlockedAssistantRateLimit(message)) {
                const info = message.api_error_params.rate_limit_info;
                if (!claudeOverageAllowed(info)) {
                  context.latestAssistantRateLimit = {
                    type: typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown",
                    resetAt: claudeUsageLimitResetAt(info.resetsAt),
                  };
                }
              }
              if (message.error === "authentication_failed") {
                context.authenticationFailureMessage = claudeSignedOutMessage({
                  binaryPath: adapterOptions.settings.binaryPath,
                  configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
                  cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
                });
              }
            }
          }

          if (
            message.type === "system" &&
            message.subtype === "status" &&
            (message.compact_result !== undefined ||
              (message.status === null && message.permissionMode === undefined))
          ) {
            // The CLI reports a compaction it aborted for our interrupt as failed.
            const failed =
              message.compact_result === "failed" &&
              !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            if (message.compact_result !== undefined) {
              context.compactionFailure = failed ? { message: message.compact_error } : null;
            }
            if (context.compaction?.status === "running") {
              const now = yield* DateTime.now;
              context.compaction = {
                ...context.compaction,
                status:
                  message.compact_result === "success"
                    ? "completed"
                    : failed
                      ? "failed"
                      : "interrupted",
                title:
                  message.compact_result === "success"
                    ? "Context compacted"
                    : failed
                      ? "Context compaction failed"
                      : "Context compaction stopped",
                ...(failed && message.compact_error ? { summary: message.compact_error } : {}),
                completedAt: now,
                updatedAt: now,
              };
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: context.compaction,
              });
              if (message.compact_result !== "success") {
                context.compaction = null;
                nativeSession(context.nativeThreadId).attachmentBudget?.finishCompaction(
                  "preserve",
                );
              }
            }
          }

          // Every trigger discards the conversation, so reset whatever the trigger is.
          if (message.type === "conversation_reset") {
            nativeSession(context.nativeThreadId).deliveredAppContext = new Map();
            context.appContextOffered = undefined;
            yield* emitContextUsage(context, message);
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "compact_boundary" ||
              (message.subtype === "status" && message.status === "compacting"))
          ) {
            if (message.subtype === "status" && context.compaction?.status === "running") return;
            // Native compaction owns this turn, even if it finishes before the watcher catches up.
            yield* Deferred.succeed(context.canPrepareCompaction, false);
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            const compaction =
              (message.subtype === "compact_boundary" ? context.compaction : null) ??
              ({
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "compaction",
                driver: CLAUDE_PROVIDER,
                status: "running",
                title: "Compacting context",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              } satisfies OrchestrationV2TurnItem);
            if (message.subtype === "status") {
              nativeSession(context.nativeThreadId).attachmentBudget?.beginCompaction();
              context.compaction = compaction;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: compaction,
              });
              return;
            }
            // A failed or interrupted attempt leaves the retained context in place.
            adoptedCompactions.delete(context.nativeThreadId);
            const budget = nativeSession(context.nativeThreadId).attachmentBudget;
            if (budget !== undefined) {
              budget.finishCompaction(
                message.compact_metadata.preserved_segment === undefined &&
                  message.compact_metadata.preserved_messages === undefined
                  ? "discard"
                  : "preserve",
              );
              yield* persistAttachmentBudget(context.nativeThreadId);
            }
            nativeSession(context.nativeThreadId).deliveredAppContext = new Map();
            context.appContextOffered = undefined;
            const afterTokenCount = yield* emitContextUsage(context, message);
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...compaction,
                status: "completed",
                title: "Context compacted",
                completedAt: compaction.completedAt ?? now,
                updatedAt: now,
                ...(message.compact_metadata.pre_tokens === undefined
                  ? {}
                  : { beforeTokenCount: message.compact_metadata.pre_tokens }),
                ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
              },
            });
            context.compaction = null;
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "model_refusal_fallback" ||
              (message.subtype === "informational" && message.level !== "info"))
          ) {
            const switched =
              input.replayed === true
                ? undefined
                : message.subtype === "model_refusal_fallback"
                  ? message.scope === "local"
                    ? undefined
                    : { from: message.original_model, to: message.fallback_model }
                  : Option.match(decodeClaudeModelRestriction(message), {
                      onNone: () => undefined,
                      onSome: ({ model_restriction: restriction }) => ({
                        from: restriction.requested_model,
                        to: restriction.effective_model,
                      }),
                    });
            if (switched !== undefined) {
              const slug = (id: string) =>
                resolveClaudeReportedModelSlug(modelCatalog, id.trim().replace(/\[1m\]$/i, ""));
              const from = slug(switched.from);
              const to = slug(switched.to);
              const selection = context.input.modelSelection;
              if (from && to && from !== to && from === slug(liveQuery.selection.apiModelId)) {
                // The CLI switched but kept its effort and settings: the next turn applies the thread's.
                liveQuery.selection = {
                  ...compileClaudeModelSelection(
                    { ...selection, model: to },
                    yield* routedCatalogFor(liveQuery),
                  ),
                  queryIdentity: "",
                };
                autoCompactThresholds.delete(liveQuery.nativeThreadId);
                autoCompactThresholdReads.delete(context);
                yield* emitProviderEvent({
                  type: "thread_model_selection.updated",
                  driver: CLAUDE_PROVIDER,
                  threadId: context.input.threadId,
                  instanceId: selection.instanceId,
                  modelChange: { from, to },
                  changes: [],
                });
              }
            }
            context.assistant.noticeTexts.add(message.content);
            // A Stop hook's systemMessage arrives as a passive notice after every turn.
            // Warnings and notices that prevent continuation explain a blocked turn.
            if (
              message.subtype === "informational" &&
              message.level === "notice" &&
              message.content.startsWith("Stop says: ") &&
              message.prevent_continuation !== true
            ) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "system_notice",
                status: "completed",
                title: message.content,
                message: message.content,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return;
          }

          if (message.type === "system" && message.subtype === "api_retry") {
            const updatedAt = yield* DateTime.now;
            const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            const retry: OrchestrationV2ProviderRetry = {
              attempt: Math.max(1, Math.trunc(message.attempt)),
              maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
              retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
            };
            const failure = providerFailureFromApiRetry(message);
            const itemOrdinal =
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
            // Only the wait is interruptible: a fired failure runs on its own fiber.
            const expiryWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
              Effect.andThen(
                failExpiredProviderRetry(context, updatedAt).pipe(Effect.forkIn(sessionScope)),
              ),
              Effect.forkIn(sessionScope),
            );
            if (previous !== undefined) yield* Fiber.interrupt(previous.expiryWatch);
            const state: ActiveClaudeProviderRetry = {
              retry,
              failure,
              startedAt: previous?.startedAt ?? updatedAt,
              lastAttemptAt: updatedAt,
              expiryWatch,
              itemOrdinal,
            };
            yield* Ref.update(providerRetries, (current) => {
              const updated = new Map(current);
              updated.set(context.providerTurnId, state);
              return updated;
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                itemOrdinal,
                failure,
                retry,
                status: "running",
                startedAt: state.startedAt,
                updatedAt,
              }),
            });
            return;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.message.model !== "<synthetic>") {
              const now = yield* DateTime.now;
              yield* completeProviderRetry(context, now);
              if (message.parent_tool_use_id === null) {
                yield* emitContextUsage(context, message);
              }
            }
            const parentToolUseId = message.parent_tool_use_id;
            const snapshotModel =
              typeof message.message.model === "string" ? message.message.model.trim() : "";
            // "<synthetic>" identifies CLI notices, not the subagent model.
            const model =
              snapshotModel.length === 0 || snapshotModel === "<synthetic>"
                ? undefined
                : canonicalClaudeSubagentModel(modelCatalog, snapshotModel);
            if (parentToolUseId !== null && model !== undefined) {
              const subagent = yield* resolveSubagentByToolUseId(context, parentToolUseId);
              if (subagent === undefined) {
                rememberPendingClaudeSubagentLaunch(
                  pendingSubagentLaunchesByToolUseId,
                  parentToolUseId,
                  { model },
                );
              } else if (subagent.task.status === "running" && subagent.task.model !== model) {
                yield* updateClaudeSubagentNode({
                  context,
                  taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                  toolUseId: parentToolUseId,
                  model,
                  status: subagent.task.status,
                });
              }
            }
          }

          const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (
            frameParentToolUseId !== null &&
            (yield* resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
          ) {
            const droppedToolUseId = yield* Ref.modify(
              pendingSubagentFramesByToolUseId,
              (current) => {
                const frames = current.get(frameParentToolUseId) ?? [];
                if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
                  return [frameParentToolUseId, current] as const;
                }
                const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
                const oldest = next.keys().next();
                if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
                  next.delete(oldest.value);
                  return [oldest.value, next] as const;
                }
                return [null, next] as const;
              },
            );
            if (droppedToolUseId !== null) {
              yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
                providerTurnId: context.providerTurnId,
                parentToolUseId: droppedToolUseId,
              });
            }
            return;
          }

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            return;
          }

          if (message.type === "system" && message.subtype === "task_started") {
            if (isClaudeNonSubagentTask(message)) {
              const tailedCall =
                message.tool_use_id === undefined
                  ? undefined
                  : findToolCall(context, message.tool_use_id);
              if (tailedCall !== undefined && message.is_backgrounded === true) {
                tailedCall.backgrounded = true;
              }
              yield* toolExecution
                .streamOutput(tailedCall, message, liveQuery.taskOutputRoot)
                .pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                );
              context.ignoredTaskIds.add(message.task_id);
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: context,
              });
            } else {
              const launch =
                message.tool_use_id === undefined
                  ? undefined
                  : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
              if (message.tool_use_id !== undefined) {
                pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
              }
              const owner =
                launch?.ownerToolUseId === undefined
                  ? undefined
                  : yield* resolveSubagentByToolUseId(context, launch.ownerToolUseId);
              // Nested subagents default to their owner's model.
              const model = launch?.model ?? owner?.task.model ?? undefined;
              if (
                message.is_backgrounded === true &&
                !(yield* isNestedSubagentTask(message.task_id))
              ) {
                yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
                  new Set(current).add(message.task_id),
                );
              } else if (message.is_backgrounded === false) {
                // A task that ended with no turn open is still listed when it resumes.
                yield* Ref.update(
                  backgroundedSubagentTaskIds,
                  (current) => new Set([...current].filter((id) => id !== message.task_id)),
                );
              }
              yield* recoverResumedClaudeSubagent({
                context,
                nativeThreadId: liveQuery.nativeThreadId,
                taskId: message.task_id,
                toolUseId: message.tool_use_id,
                title: message.description,
              });
              const isWorkflow =
                claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
              const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
                ...(model === undefined ? {} : { model }),
                ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
                ...(owner === undefined ? {} : { owner }),
                ...(isWorkflow
                  ? {
                      workflowFrame: message,
                      ...(workflowName === undefined ? {} : { workflowName }),
                    }
                  : {}),

                title: message.description,
                status: "running",
                reopen: true,
                ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
              });
              const forkedSkillToolUseId = claudeForkedSkillToolUseId(message);
              if (forkedSkillToolUseId !== undefined) {
                forkedSkillToolUseIdsByTaskId.set(message.task_id, forkedSkillToolUseId);
                yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
                  new Map(current).set(forkedSkillToolUseId, message.task_id),
                );
                const previous = forkedSkillTranscripts.get(forkedSkillToolUseId);
                if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
                const shownUuids = new Set<string>();
                const finish = yield* Deferred.make<void>();
                const fiber = yield* followForkedSkillTranscript(
                  context,
                  message.task_id,
                  shownUuids,
                  finish,
                ).pipe(Effect.forkIn(sessionScope));
                forkedSkillTranscripts.set(forkedSkillToolUseId, { fiber, shownUuids, finish });
              }
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (entry === undefined) return current;
                const replayIndex = entry.messages.indexOf(message);
                const messages = entry.messages.filter(
                  (buffered, index) =>
                    !(
                      (replayIndex === -1 || index < replayIndex) &&
                      buffered.type === "system" &&
                      (buffered.subtype === "task_started" ||
                        buffered.subtype === "task_notification") &&
                      buffered.task_id === message.task_id
                    ),
                );
                return messages.length === entry.messages.length
                  ? current
                  : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
              });
              yield* followSubagentTranscriptEffort(context, message.task_id);
            }
          }

          if (
            message.type === "system" &&
            (message.subtype as string) === "session_title_changed" &&
            "title" in message &&
            typeof message.title === "string"
          ) {
            context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
          }

          if (
            message.type === "result" &&
            message.subtype === "success" &&
            !message.is_error &&
            message.local_command === "rename" &&
            context.nativeSessionTitle !== null
          ) {
            const title = context.nativeSessionTitle;
            context.nativeSessionTitle = null;
            // The native session already has this title; the next turn must not send it back.
            nativeSession(liveQuery.nativeThreadId).appliedTitle = title;
            if (title !== context.input.appThread.title) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: { ...context.input.appThread, title },
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_progress") {
            const progress = message.description.trim();
            const isBackgroundTask = yield* hasPendingBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
            const isWorkflowCoordinator =
              (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
              undefined;
            if (
              (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !isBackgroundTask
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(progress.length === 0 ? {} : { progress }),
                workflowFrame: message,
                status: "running",
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_notification") {
            const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
            // A task whose start is still held for the next wake drain has no
            // node to finish yet; hold its outcome behind that start, or the
            // drain replays the start alone and the task stays running.
            if (!isRegistered) {
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (
                  entry === undefined ||
                  entry.messages.includes(message) ||
                  !entry.messages.some(
                    (buffered) =>
                      buffered.type === "system" &&
                      buffered.subtype === "task_started" &&
                      buffered.task_id === message.task_id,
                  )
                ) {
                  return current;
                }
                return new Map(current).set(liveQuery.nativeThreadId, {
                  ...entry,
                  messages: [...entry.messages, message],
                });
              });
            }
            if (!appliedSubagentOutcomes.has(message) && isRegistered) {
              yield* discardBufferedSubagentStarts(
                liveQuery.nativeThreadId,
                message.task_id,
                message,
              );
            }
            const wasBackgroundTask = yield* isKnownOpaqueBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            if (!isClaudeProviderContinuationTurn(context.input)) {
              if (wasBackgroundTask) {
                yield* recordWakeReport(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  yield* opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
                );
              } else if (
                !wasBackgroundTask &&
                (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
              ) {
                const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
                yield* recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
                  kind: "subagent",
                  label: registered?.task.title ?? undefined,
                  outcome: claudeTaskOutcome(message.status),
                  childThreadId: registered?.childThreadId,
                });
              }
            }
            // A wake replays the notice that it answers.
            if (
              !bufferedWakeSources.has(message) &&
              (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
            )
              context.owesSubagentWake = true;
            yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Set(current);
              updated.delete(message.task_id);
              return updated;
            });
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            if (
              !wasBackgroundTask &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !appliedSubagentOutcomes.has(message)
            ) {
              // A forked skill's summary is only its name; its last reply is the report.
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const result = forkedSkillToolUseIdsByTaskId.delete(message.task_id)
                ? (registered?.lastAssistantText ?? undefined)
                : claudeNotificationResult(message.summary, registered?.task.title);
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                workflowFrame: message,
                nativeOutcome: message,
                ...(result === undefined ? {} : { result }),
                status:
                  message.status === "completed"
                    ? "completed"
                    : message.status === "stopped"
                      ? "cancelled"
                      : "failed",
              });
            }
            if (wasBackgroundTask) {
              yield* clearOpaqueBackgroundTaskReplayTombstone(
                liveQuery.nativeThreadId,
                message.task_id,
              );
            }
          }

          const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
          const toolUses = claudeToolUseBlocksFromAssistantMessage(message);
          for (const toolUse of toolUses) {
            if (message.type === "assistant" && parentToolUseIdFromSdkMessage(message) === null) {
              context.unresolvedToolUseBatches.set(toolUse.id, message.message.id);
            }
            const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
            if (toolUse.name === "Agent") {
              rememberClaudeSubagentLaunch(
                modelCatalog,
                context,
                pendingSubagentLaunchesByToolUseId,
                toolUse.id,
                nativeToolInput,
                parentToolUseIdFromSdkMessage(message),
              );
              continue;
            }
            if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "todo_list",
                steps: claudeTodoSteps(inputRecordValue(nativeToolInput, "todos")),
              }).pipe(Effect.orDie);
            }
            yield* ensureToolCallStarted({
              context,
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: nativeToolInput,
              parentToolUseId: parentToolUseIdFromSdkMessage(message),
              presentation: toolPresentations.get(toolUse.id),
            });
            const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
            if (heldPlan !== undefined) {
              heldProposedPlansByToolUseId.delete(toolUse.id);
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "proposed_plan",
                markdown: heldPlan,
              }).pipe(Effect.orDie);
            }
          }

          if (
            context.pendingSteers.size > 0 &&
            (toolUses.length > 0 ||
              (message.type === "system" && message.subtype === "task_started"))
          ) {
            yield* scheduleSteerBackgroundMoves(context, liveQuery);
          }

          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
            // A foreground fork's stream opens with a placeholder result for its own launch call.
            if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
            context.unresolvedToolUseBatches.delete(toolResult.tool_use_id);
            const subagent = yield* resolveSubagentByToolUseId(context, toolResult.tool_use_id);
            const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
            if (subagent !== undefined && runHandles !== undefined) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                workflowRunHandles: runHandles,
                status: "running",
              });
            }
            // Resume tool results only acknowledge delivery; only Agent launch results may settle subagents.
            // Agent tool_uses project as subagent rows and never enter toolCalls.
            if (
              subagent !== undefined &&
              findToolCall(context, toolResult.tool_use_id) === undefined
            ) {
              if (!claudeToolResultSettlesSubagent(toolResult, output)) continue;
              const result = claudeSubagentResultText(output);
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                ...(result.length === 0 ? {} : { result }),
                status: isClaudeToolResultError(toolResult) ? "failed" : "completed",
              });
              continue;
            }
            const forkedSkill =
              subagent !== undefined && output.type === "structured_tool_use_result"
                ? decodeClaudeForkedSkillResult(output.value)
                : Option.none();
            if (
              subagent !== undefined &&
              Option.isSome(forkedSkill) &&
              forkedSkill.value.agentId === subagent.task.nativeTaskRef?.nativeId
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: forkedSkill.value.agentId,
                toolUseId: toolResult.tool_use_id,
                result: forkedSkill.value.result,
                // The notification, when it came first, already settled the outcome.
                status:
                  subagent.task.status === "failed" || subagent.task.status === "cancelled"
                    ? subagent.task.status
                    : "completed",
              });
            }
            const parentToolUseId = parentToolUseIdFromSdkMessage(message);
            const toolCall =
              findToolCall(context, toolResult.tool_use_id) ??
              (yield* ensureToolCallStarted({
                context,
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                parentToolUseId,
              }));
            const failed = isClaudeToolResultError(toolResult);
            const appOutput =
              parentToolUseId === null && toolCall.runId !== null && !failed
                ? yield* captureClaudeMcpApp({ liveQuery, toolCall, output })
                : undefined;
            const completedAt = yield* DateTime.now;
            const nonExecutionKind = claudeToolNonExecutionKind(message, toolResult.tool_use_id);
            // Stop denial metadata distinguishes cancelled work from real errors after interruption.
            const stopped =
              nonExecutionKind === "user-rejected" &&
              (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            yield* toolExecution.settle(toolCallsFor(context, toolCall), toolCall, {
              nonExecutionKind,
              failed,
              stopped,
              output:
                appOutput ??
                (toolCall.toolName.startsWith("mcp__") ? withoutForgedMcpApp(output) : output),
              completedAt,
            });
            // Brief mode answers through this tool; the turn's closing text only refers to it.
            const sentMessage =
              toolCall.toolName === "SendUserMessage" &&
              parentToolUseId === null &&
              claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
              !isClaudeToolResultError(toolResult)
                ? inputRecordValue(toolCall.input, "message")
                : undefined;
            if (typeof sentMessage === "string" && sentMessage.trim() !== "") {
              const now = yield* DateTime.now;
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: `${toolResult.tool_use_id}:message`,
                text: sentMessage,
                status: "completed",
                startedAt: now,
                completedAt: now,
                finalAnswer: true,
              });
            }
            // Subagents write to the session's shared task store, so their
            // task tools update the parent turn's list. Failed or never-run
            // calls changed nothing.
            if (
              nonExecutionKind === undefined &&
              !failed &&
              CLAUDE_TASK_TOOL_NAMES.has(toolCall.toolName)
            ) {
              const taskList = yield* updateClaudeTaskList({
                environment: adapterOptions.environment,
                cwd: context.input.runtimePolicy.cwd,
                threadId: context.input.threadId,
                nativeThreadId: liveQuery.nativeThreadId,
                taskLists: taskListsByNativeThread,
                toolName: toolCall.toolName,
                toolInput: toolCall.input.value,
                result: claudeNativeToolOutputValue(output),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
              if (taskList !== undefined) {
                yield* emitClaudePlanProjection({
                  context,
                  nativeItemId: `claude-tasks:${context.providerTurnId}`,
                  kind: "todo_list",
                  steps: claudeTaskSteps(taskList),
                }).pipe(Effect.orDie);
              }
            }
          }

          const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId !== null) {
            const thinking = message.message.content.flatMap((block) =>
              block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
            );
            const subagent =
              thinking.length === 0
                ? undefined
                : yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent !== undefined) {
              yield* emitSubagentThinking(
                subagentProjectionTarget(subagent),
                message,
                yield* DateTime.now,
              );
            }
          }
          const assistantText = assistantTextFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId === null) {
            context.assistant.lastReply = snapshot?.reply ?? null;
          }
          if (
            assistantText !== null &&
            assistantText.text.length > 0 &&
            assistantParentToolUseId !== null
          ) {
            const subagent = yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent === undefined) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeMessageId =
              message.type === "assistant" && typeof message.message.id === "string"
                ? message.message.id
                : null;
            subagent.lastAssistantText =
              nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
                ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
                : assistantText.text;
            subagent.lastAssistantMessageId = nativeMessageId;
            yield* emitSubagentConversationMessage({
              nativeItemId: assistantText.nativeItemId,
              threadId: subagent.childThreadId,
              rootNodeId: subagent.childRootNodeId,
              role: "assistant",
              text: assistantText.text,
              ordinal: ++subagent.nextChildItemOrdinal,
              now,
            });
            return;
          }
          if (isClaudeGoalAcknowledgement(message)) {
            // The CLI repeats a local command's output as the turn's result text.
            if (assistantText !== null) {
              context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
            }
            return;
          }
          // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
          // synthetic assistant message. The compaction item reports that outcome; it is not a
          // reply.
          if (
            message.type === "assistant" &&
            "local_command_source" in message &&
            isCompactionCommandMessage({ role: "user", ...context.input.message })
          ) {
            return;
          }
          if (assistantText !== null && assistantText.text.length > 0) {
            const text = snapshot?.reply ? snapshot.unstreamed : assistantText.text;
            if (text.length === 0) return;
            const startedAt = yield* emitAssistantTextArtifacts({
              context,
              nativeItemId: assistantText.nativeItemId,
              text,
            });
            if (startedAt !== undefined) {
              context.assistant.lastReply = {
                nativeItemId: assistantText.nativeItemId,
                text,
                startedAt,
              };
            }
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input) &&
            message.num_turns === 0
          ) {
            yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input)
          ) {
            yield* clearWakeReports(liveQuery.nativeThreadId);
            yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
          }

          const resultText =
            message.type === "result" &&
            ((message.subtype === "success" && message.is_error) ||
              terminalStatusFromResult(message) === "failed")
              ? null
              : resultTextFromSdkMessage(message);
          if (
            // A /compact's result text reports the compaction ("Not enough messages to
            // compact."), which its compaction item already carries; it is not a reply.
            !(
              message.type === "result" &&
              message.subtype === "success" &&
              message.local_command === "compact"
            ) &&
            context.assistant.emittedNativeItemIds.size === 0 &&
            context.assistant.fallbackText.length === 0 &&
            resultText !== null &&
            resultText.text.length > 0 &&
            !context.assistant.noticeTexts.has(resultText.text) &&
            !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
          ) {
            context.assistant.fallbackText = resultText.text;
            context.assistant.fallbackNativeItemId = resultText.nativeItemId;
          }

          if (message.type === "result") {
            if (context === (yield* Ref.get(activeTurn))) {
              yield* reportMcpStartupFailures(liveQuery, context);
            }
            if (resultsReportingNewContextWindow.has(message)) {
              yield* emitContextUsage(context, message);
            }
            const completedAt = yield* DateTime.now;
            const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            const wasSteered = (yield* Ref.get(steeredTurns)).has(context.providerTurnId);
            absorbHeldResult(context);
            if (!interrupted && wasSteered && isClaudeAbortResult(message)) {
              const cutOffReply = context.assistant.lastReply;
              context.assistant.lastReply = null;
              if (message.terminal_reason === "aborted_streaming") {
                yield* context.assistant.flush(true);
              }
              if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
                yield* publishAssistantArtifacts({
                  context,
                  ...cutOffReply,
                  status: "interrupted",
                  completedAt,
                });
              }
              context.steeredSegmentUsage.push(message.usage);
              context.steeredLedgerUsage = addClaudeLedgerUsage(
                context.steeredLedgerUsage,
                resultLedgerUsage.get(message),
              );
              return;
            }
            for (const taskId of context.subagentsByTaskId.keys()) {
              const model = yield* transcriptModel(context, liveQuery.nativeThreadId, taskId);
              const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
              if (
                model !== undefined &&
                (status === "completed" || status === "failed" || status === "cancelled")
              ) {
                yield* updateClaudeSubagentNode({ context, taskId, model, status });
              }
            }
            if (!isClaudeProviderContinuationTurn(context.input)) {
              yield* markAbsorbedWake(liveQuery.nativeThreadId);
            }
            const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
            const endpointHost =
              rewrittenVersion === undefined
                ? undefined
                : customClaudeApiEndpointHost(
                    (yield* readClaudeSettingsEnv(
                      adapterOptions.settings,
                      context.input.runtimePolicy.cwd ?? undefined,
                      adapterOptions.environment,
                    ).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
                  );
            const rewrittenVersionError =
              endpointHost === undefined
                ? undefined
                : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
            const { terminalFailure, status, modelCooldown } = resolveClaudeTurnResult({
              context,
              message,
              receivedAt: bufferedResultArrivals.get(message) ?? completedAt,
              interrupted,
              rewrittenVersionError,
            });
            // Claude answers a steer it has not read yet as the next native turn, which echoes
            // the steer. A result without echoes cannot prove that turn will come.
            if (
              status === "completed" &&
              terminalFailure === null &&
              context.pendingSteers.size > 0 &&
              !liveQuery.streamEnded &&
              claudeEchoedPromptUuids(message).length > 0
            ) {
              context.heldResult = message;
              // Claude ended its native turn on this reply; the run continues only for the steer.
              const answer = context.assistant.lastReply;
              if (answer !== null) {
                yield* publishAssistantArtifacts({
                  context,
                  ...answer,
                  createdAt: answer.startedAt,
                  status: "completed",
                  completedAt,
                  finalAnswer: true,
                });
              }
              return;
            }
            const preInitFailure =
              status === "failed" && message.num_turns === 0 && claudeQueryLeftNoSession(liveQuery);
            if (preInitFailure) {
              liveQuery.stopping = true;
              yield* Ref.update(queryContext, (current) =>
                current?.query === liveQuery.query ? null : current,
              );
              yield* liveQuery.query.close.pipe(Effect.ignore);
            }
            yield* finalizeActiveTurn({
              context,
              status,
              completedAt,
              result: message,
              ...(terminalFailure === null ? {} : { failure: terminalFailure }),
              ...(modelCooldown && { modelCooldown }),
              ...(preInitFailure ? { promptDropped: true as const } : {}),
            });
          }
        });

        const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
          if (
            message.type !== "system" ||
            (message.subtype !== "task_started" &&
              message.subtype !== "task_progress" &&
              message.subtype !== "task_notification") ||
            message.tool_use_id === undefined ||
            !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
          ) {
            return [];
          }
          const toolUseId = message.tool_use_id;
          const taskId = message.task_id;
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
          );
          return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
            const frames = current.get(toolUseId);
            if (frames === undefined) {
              return [[] as ReadonlyArray<SDKMessage>, current] as const;
            }
            const next = new Map(current);
            next.delete(toolUseId);
            return [frames, next] as const;
          });
        });

        const routeSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          if (input.message.type !== "system" || input.message.subtype !== "task_started") {
            for (const message of yield* takeReleasableSubagentFrames(input.message)) {
              yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
            }
          }
          yield* handleSdkMessageFrame(input);
          for (const message of yield* takeReleasableSubagentFrames(input.message)) {
            yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
          }
        });

        const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const parentToolUseId = Reflect.get(input.message, "parent_tool_use_id");
          // The fork's frames end where the root turn resumes; a system frame (init) can come between.
          const forkFramesDone =
            input.message.type === "result" ||
            (input.message.type !== "system" && isClaudeRootTurnFrame(input.message));
          for (const [toolUseId, notification] of heldForkedSkillNotifications) {
            if (!forkFramesDone) break;
            heldForkedSkillNotifications.delete(toolUseId);
            forkedSkillTranscripts.delete(toolUseId);
            yield* routeSdkMessage({ query: input.query, message: notification });
          }
          if (input.message.type === "system" && input.message.subtype === "task_notification") {
            const forkedSkillToolUseId = forkedSkillToolUseIdsByTaskId.get(input.message.task_id);
            if (
              forkedSkillToolUseId !== undefined &&
              !heldForkedSkillNotifications.has(forkedSkillToolUseId)
            ) {
              // Read the rest of the transcript, including the report, before the fork can settle.
              const transcript = forkedSkillTranscripts.get(forkedSkillToolUseId);
              if (transcript !== undefined) {
                yield* Deferred.succeed(transcript.finish, undefined);
                yield* Fiber.join(transcript.fiber);
              }
              heldForkedSkillNotifications.set(forkedSkillToolUseId, input.message);
              return;
            }
          }
          const uuid = text(field(input.message, "uuid"));
          if (
            typeof parentToolUseId === "string" &&
            uuid !== undefined &&
            forkedSkillTranscripts.get(parentToolUseId)?.shownUuids.has(uuid) === true
          ) {
            return;
          }
          yield* routeSdkMessage(input);
        });

        const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
          new Set(
            context.heldRootFrames.flatMap((frame) =>
              parentToolUseIdFromSdkMessage(frame) === null
                ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
                : [],
            ),
          );

        const releaseHeldRootFrames = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          context.promptEcho = "confirmed";
          const liveQuery = yield* Ref.get(queryContext);
          const held = context.heldRootFrames.splice(0);
          if (liveQuery === null) {
            return;
          }
          for (const message of held) {
            yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
          }
        });

        const handleSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = input.message;
          const context = yield* Ref.get(activeTurn);
          const liveQuery = yield* Ref.get(queryContext);
          // The API answering again is recovery; a long text or tool input block emits nothing
          // else. Judged here, in arrival order: held and buffered frames are handled later.
          if (
            context !== null &&
            liveQuery?.query === input.query &&
            message.type === "stream_event" &&
            message.event.type === "message_start"
          ) {
            yield* completeProviderRetry(context, yield* DateTime.now);
          }
          if (
            context !== null &&
            context.pendingSteers.size > 0 &&
            liveQuery?.query === input.query
          ) {
            yield* markSteersAccepted(context, message);
          }
          if (
            context?.promptUuid === null &&
            liveQuery?.query === input.query &&
            isClaudeRootTurnFrame(message)
          ) {
            context.nativeWakeStarted = true;
          }
          if (
            context === null ||
            context.promptUuid === null ||
            context.promptEcho === "confirmed" ||
            liveQuery?.query !== input.query
          ) {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
            if (
              liveQuery.promptEchoMode === "unknown" ||
              liveQuery.promptEchoMode === "acknowledged"
            ) {
              liveQuery.promptEchoMode =
                message.type !== "result" && context.gatedFramesBeforeEcho === 0
                  ? "early"
                  : "result_only";
            }
            yield* releaseHeldRootFrames(context);
            yield* handleRoutedSdkMessage(input);
            return;
          }
          const lifecycle = claudePromptLifecycle(message);
          if (lifecycle?.uuid === context.promptUuid) {
            if (liveQuery.promptEchoMode === "unknown") {
              liveQuery.promptEchoMode = "acknowledged";
            }
            if (lifecycle.state === "started") {
              context.promptStarted = true;
            }
            // Previously recorded prompt uuids complete without starting a turn.
            if (lifecycle.state === "completed" && !context.promptStarted) {
              yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
                providerTurnId: context.providerTurnId,
                promptUuid: context.promptUuid,
              });
              yield* finalizeActiveTurn({
                context,
                status: "failed",
                completedAt: yield* DateTime.now,
                failure: makeProviderFailure({
                  class: "provider_error",
                  message: "Claude acknowledged the message but never started a turn for it.",
                }),
              });
              return;
            }
          }
          if (!isClaudePromptEchoGatedFrame(message)) {
            if (
              context.heldRootFrames.length > 0 &&
              claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
            ) {
              context.heldRootFrames.push(message);
              return;
            }
            yield* handleRoutedSdkMessage(input);
            return;
          }
          context.gatedFramesBeforeEcho += 1;
          if (
            message.type === "result" &&
            isClaudeResultForOtherTurn({
              message,
              promptUuid: context.promptUuid,
              steerUuids: context.steerUuids,
              promptEchoMode: liveQuery.promptEchoMode,
            })
          ) {
            const held = context.heldRootFrames.splice(0);
            context.gatedFramesBeforeEcho = 0;
            if (message.num_turns === 0) {
              context.heldRootFrames.push(...held);
              yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                uuid: message.uuid,
              });
              return;
            }
            // What was not held of the other turn has already reached this one.
            context.fastModeReplySpeed = undefined;
            context.fastModeRefusal = undefined;
            if (liveQuery.promptEchoMode === "early") {
              yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                heldFrames: held.length,
              });
              for (const frame of [...held, message]) {
                yield* bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  source: liveQuery.query,
                  message: frame,
                });
              }
              return;
            }
            // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
            if (isClaudeTaskNotificationOriginResult(message)) {
              yield* clearWakeReports(liveQuery.nativeThreadId);
            }
            yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
              providerTurnId: context.providerTurnId,
              origin: message.origin?.kind,
              num_turns: message.num_turns,
              uuid: message.uuid,
            });
            return;
          }
          if (liveQuery.promptEchoMode !== "early") {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (message.type !== "result") {
            context.heldRootFrames.push(message);
            return;
          }
          yield* releaseHeldRootFrames(context);
          yield* handleRoutedSdkMessage(input);
        });

        // A background agent works on after the turn that launched it, so that turn cannot hold its
        // approvals and no other turn owns them. It runs under the policy its process opened with; a
        // later wake turn can carry another. Undefined leaves the request to the active turn.
        const backgroundAgentAsking = Effect.fnUntraced(function* (agentId: string | undefined) {
          const live = yield* Ref.get(queryContext);
          if (agentId === undefined || live === null || live.stopping || live.lastTurn === null) {
            return undefined;
          }
          const { queryPolicy, runtimePolicy, lastTurn } = live;
          const context = {
            ...lastTurn,
            queryPolicy,
            input: { ...lastTurn.input, runtimePolicy },
          };
          const agents = yield* Ref.get(sessionSubagentsByTaskId);
          const isRunning = (agent: ActiveClaudeSubagent) =>
            agent.task.status === "running" && !live.subagentsFromEarlierProcesses.has(agent);
          const subagent = agents.get(agentId);
          if (
            subagent !== undefined &&
            isRunning(subagent) &&
            subagent.nativeTaskType !== CLAUDE_WORKFLOW_TASK_TYPE
          ) {
            const isForeground =
              (yield* Ref.get(activeTurn))?.providerTurnId === subagent.providerTurnId &&
              !(yield* Ref.get(backgroundedSubagentTaskIds)).has(agentId) &&
              !(yield* isNestedSubagentTask(agentId));
            return isForeground
              ? undefined
              : { context, subagent, name: subagent.task.title ?? undefined };
          }
          // Workflows run in the background, and only their snapshot lists their agents.
          for (const workflow of agents.values()) {
            const member = workflow.task.workflow?.agents.find((each) => each.agentId === agentId);
            if (member !== undefined && isRunning(workflow)) {
              return { context, subagent: workflow, name: member.label };
            }
          }
          return undefined;
        });

        // Claude can start a turn on its own and ask before Liverary opens the run that shows it. Asking in
        // that run keeps its card, answer, plan and stop where every other turn has them.
        const askerOf = Effect.fnUntraced(
          function* (agentId: string | undefined, holder: "agent" | "turn", _signal: AbortSignal) {
            let unoffered = false;
            while (true) {
              const changed = turnChange;
              const background =
                holder === "turn" ? undefined : yield* backgroundAgentAsking(agentId);
              if (background !== undefined) return background;
              const turn = yield* Ref.get(activeTurn);
              if (turn !== null && turn === announcedTurn) {
                return { context: turn, subagent: undefined, name: undefined };
              }
              if (turn === null) {
                const live = yield* Ref.get(queryContext);
                if (live === null || live.stopping) return undefined;
                if (agentId !== undefined) {
                  for (const [taskId, agent] of yield* Ref.get(sessionSubagentsByTaskId)) {
                    if (
                      live.subagentsFromEarlierProcesses.has(agent) &&
                      (taskId === agentId ||
                        agent.task.workflow?.agents.some((member) => member.agentId === agentId))
                    ) {
                      return undefined;
                    }
                  }
                }
                const wake = (yield* Ref.get(requestedContinuations)).get(live.nativeThreadId);
                // Claude's own request proves a wake, but Liverary may not have read that wake's start.
                // A cancelled wake never gets a run.
                if (
                  wake === undefined ? agentId !== undefined || unoffered : wake.retired !== null
                ) {
                  return undefined;
                }
                unoffered = wake === undefined;
              }
              yield* Deferred.await(changed).pipe(
                Effect.timeoutOption(unoffered ? "5 seconds" : CLAUDE_WAKE_TURN_START_DEADLINE),
              );
              // The turn first replays what Claude sent before it, such as the start of this agent.
              yield* sdkMessageLock.withPermits(1)(Effect.void);
            }
          },
          (effect, _agentId, _holder, signal) =>
            effect.pipe(
              Effect.raceFirst(awaitAbort(signal).pipe(Effect.as(undefined))),
              Effect.timeoutOption(CLAUDE_WAKE_TURN_START_DEADLINE),
              Effect.map(Option.getOrUndefined),
            ),
        );

        const canUseToolEffect = Effect.fn("ClaudeAdapter.canUseTool")(function* (
          toolName: Parameters<CanUseTool>[0],
          toolInput: Parameters<CanUseTool>[1],
          callbackOptions: Parameters<CanUseTool>[2],
          options?: { readonly startToolCall?: boolean },
        ) {
          const asker = yield* askerOf(
            callbackOptions.agentID,
            toolName === "AskUserQuestion" || toolName === "ExitPlanMode" ? "turn" : "agent",
            callbackOptions.signal,
          );
          if (asker === undefined) {
            return {
              behavior: "deny",
              message: "Claude V2 adapter has no active turn for this tool request.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }
          const { context, subagent: background } = asker;

          const nativeRequestId = callbackOptions.toolUseID;
          const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
          // The subagent's own frames show its tool calls, and it holds up no turn's prompt.
          const heldForEcho = background === undefined && context.heldRootFrames.length > 0;
          const startToolCall =
            background === undefined && toolName !== "Agent" && options?.startToolCall !== false;
          if (toolName === "Agent" && background === undefined) {
            rememberClaudeSubagentLaunch(
              modelCatalog,
              context,
              pendingSubagentLaunchesByToolUseId,
              nativeRequestId,
              nativeToolInput,
              null,
            );
          } else if (startToolCall && !heldForEcho) {
            yield* ensureToolCallStarted({
              context,
              nativeItemId: nativeRequestId,
              toolName,
              toolInput: nativeToolInput,
              parentToolUseId: null,
            });
          }

          if (
            heldForEcho &&
            toolName !== "ExitPlanMode" &&
            (toolName === "AskUserQuestion" || requiresClaudeApproval(context))
          ) {
            // The SDK blocks prompt echoes on permission answers; release held output except for ExitPlanMode.
            yield* releaseHeldRootFrames(context);
            if (startToolCall) {
              yield* ensureToolCallStarted({
                context,
                nativeItemId: nativeRequestId,
                toolName,
                toolInput: nativeToolInput,
                parentToolUseId: null,
              });
            }
          }

          if (toolName === "AskUserQuestion") {
            const resolvedAnswers = yield* runtimeRequests.askUser(
              {
                context,
                nativeRequestId,
                // No tool node exists for a control request to hang under.
                ...(options?.startToolCall === false
                  ? { parentNodeId: context.input.rootNodeId }
                  : {}),
              },
              claudeUserInputQuestions(nativeToolInput),
              callbackOptions.signal,
            );
            return callbackOptions.signal.aborted
              ? ({
                  behavior: "deny",
                  message: "User cancelled tool execution.",
                } satisfies PermissionResult)
              : ({
                  behavior: "allow",
                  updatedInput: {
                    questions: toolInput.questions,
                    answers: claudeSdkUserInputAnswers(resolvedAnswers),
                  },
                  toolUseID: callbackOptions.toolUseID,
                } satisfies PermissionResult);
          }

          if (toolName === "ExitPlanMode") {
            const markdown = firstStringInputField(nativeToolInput, ["plan"]) ?? null;
            if (markdown !== null && heldToolUseIds(context).has(nativeRequestId)) {
              heldProposedPlansByToolUseId.set(nativeRequestId, markdown);
            } else if (markdown !== null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: nativeRequestId,
                kind: "proposed_plan",
                markdown,
              });
            }
            return {
              behavior: "deny",
              message:
                "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (
            context.input.runtimePolicy.interactionMode === "plan" &&
            context.input.runtimePolicy.approvalPolicy === "never"
          ) {
            return {
              behavior: "deny",
              message:
                "This tool requires approval in Plan mode, but approvals are disabled for this thread.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (!requiresClaudeApproval(context)) {
            return {
              behavior: "allow",
              updatedInput: toolInput,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const activePermissionMode =
            (yield* Ref.get(queryContext))?.permissionMode ?? context.queryPolicy.permissionMode;
          const safetyReason = NodeUtil.stripVTControlCharacters(
            callbackOptions.decisionReason ?? "",
          ).trim();
          // The SDK omits the CLI's dangerousRemoval discriminator, so match its removal warnings.
          if (
            toolName === "Bash" &&
            activePermissionMode === "bypassPermissions" &&
            callbackOptions.matchedAskRule === undefined &&
            (/^Dangerous rm(?:dir)?\b/i.test(safetyReason) ||
              /\bdangerous removal\b/i.test(safetyReason) ||
              safetyReason === "This shell -c script runs rm and could not be checked" ||
              safetyReason === "A permission rule denies a command in this shell -c script")
          ) {
            return {
              behavior: "deny",
              message: `Claude Code's removal safety check denied this command; the user did not reject it. The command did not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. Otherwise continue the rest of the task without the removal and tell the user what you needed to delete and why. Warning: ${safetyReason}`,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const requestKind = providerRequestKindFromClaudeTool(toolName);
          // The user approves the command itself; Claude's title and description only summarize it.
          const command = inputRecordValue(nativeToolInput, "command");
          const prompt =
            (typeof command === "string" && command.trim() !== "" ? command : undefined) ??
            callbackOptions.title ??
            callbackOptions.description ??
            callbackOptions.decisionReason ??
            summarizeClaudeToolRequest(toolName, nativeToolInput);
          const resolvedDecision = yield* runtimeRequests.approve(
            { context, nativeRequestId, subagent: background },
            {
              ...(asker.name === undefined ? {} : { appName: asker.name }),
              requestKind,
              prompt,
              ...claudeApprovalPresentation({
                permissionMode: context.queryPolicy.permissionMode,
                prompt,
                callbackOptions,
              }),
            },
            callbackOptions.signal,
          );

          return permissionResultFromDecision({
            toolName,
            ...resolvedDecision,
            toolInput,
            toolUseID: callbackOptions.toolUseID,
            managedCeiling: context.input.runtimePolicy.maxRuntimeMode !== undefined,
            ...(callbackOptions.suggestions === undefined
              ? {}
              : { suggestions: callbackOptions.suggestions }),
          });
        });

        const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
          runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

        const onElicitationEffect = Effect.fn("ClaudeAdapter.onElicitation")(function* (
          request: ElicitationRequest,
          callbackOptions: Parameters<NonNullable<ClaudeQueryOptions["onElicitation"]>>[1],
        ) {
          if (callbackOptions.signal.aborted)
            return { action: "cancel" } satisfies ElicitationResult;
          const acceptance = claudeMcpElicitationAcceptance(request);
          const asker =
            acceptance === undefined
              ? undefined
              : yield* askerOf(undefined, "turn", callbackOptions.signal);
          if (acceptance === undefined || asker === undefined) {
            yield* Effect.logWarning(
              "Cancelled an MCP elicitation the approval card cannot answer.",
              {
                serverName: request.serverName,
                mode: request.mode,
                activeTurn: (yield* Ref.get(activeTurn)) !== null,
              },
            );
            // No card was shown, so the user made no choice. MCP reserves
            // "decline" for an explicit no; "cancel" tells the server the
            // request was dismissed and may be asked another way.
            return { action: "cancel" } satisfies ElicitationResult;
          }
          const { context } = asker;
          // Liverary's own tools leave what they ask with the thread's MCP session while they wait.
          // A request is Liverary's when it is one of those, whatever a server calls itself.
          const ownRequest =
            request.serverName === CLAUDE_LIVERARY_MCP_SERVER
              ? yield* mcpSessions.findApprovalRequest(context.input.threadId, request.message)
              : undefined;
          const grantKey = `${request.serverName}\u0000${request.message}`;
          const sessionGrantOffered =
            ownRequest === undefined &&
            mcpElicitationOffersSessionApproval({
              mode: request.mode ?? "form",
              requestedSchema: request.requestedSchema,
            });
          // Only forms that advertise a session choice can reuse or store a session grant;
          // Liverary's own requests never do either.
          if (sessionGrantOffered && (yield* Ref.get(mcpElicitationSessionGrants)).has(grantKey)) {
            return acceptance;
          }
          // The CLI waits on this answer, so a turn held for its prompt echo
          // must show its output now, as canUseTool does.
          if (context.heldRootFrames.length > 0) {
            yield* releaseHeldRootFrames(context);
          }

          // The SDK's requestId names this control request; Liverary allocates its own
          // runtime request id from it.
          const nativeRequestId = `mcp-elicitation:${callbackOptions.requestId}`;
          const { decision: resolved } = yield* runtimeRequests.approve(
            { context, nativeRequestId, subagent: asker.subagent },
            {
              requestKind: "mcp-elicitation",
              prompt: request.message,
              // Liverary asking is the app itself, so there is no other app to name.
              ...(ownRequest === undefined
                ? { appName: request.displayName ?? request.title ?? request.serverName }
                : { pushHooks: ownRequest.pushHooks }),
              options: sessionGrantOffered
                ? CLAUDE_MCP_ELICITATION_OPTIONS
                : CLAUDE_MCP_ELICITATION_OPTIONS.filter(
                    (option) => option.decision !== "acceptForSession",
                  ),
            },
            callbackOptions.signal,
          );
          // The person's answer in the app is what Liverary's own request goes by, so it is
          // left with the request before the CLI carries a reply back.
          if (ownRequest !== undefined) {
            yield* mcpSessions.answerApprovalRequests(
              context.input.threadId,
              request.message,
              resolved === "accept" || resolved === "acceptForSession",
            );
          }
          if (resolved === "acceptForSession") {
            // The runtime doesn't check decisions against the card, so guard the grant here.
            if (sessionGrantOffered) {
              yield* Ref.update(mcpElicitationSessionGrants, (current) =>
                new Set(current).add(grantKey),
              );
            }
            return acceptance;
          }
          // Never null: the SDK reads null as answered out of band and leaves
          // the server waiting.
          return resolved === "accept"
            ? acceptance
            : ({
                action: resolved === "cancel" ? "cancel" : "decline",
              } satisfies ElicitationResult);
        });

        const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
          request,
          callbackOptions,
        ) => runPromise(onElicitationEffect(request, callbackOptions));

        const onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]> = (
          request,
          callbackOptions,
        ) =>
          runPromise(
            Effect.gen(function* () {
              if (request.dialogKind !== "resume_return") {
                return { behavior: "cancelled" as const };
              }
              const idleCompaction = Option.isSome(serverSettings)
                ? yield* serverSettings.value.getSettings.pipe(
                    Effect.map((settings) =>
                      resolveIdleCompaction(settings, adapterOptions.instanceId),
                    ),
                    Effect.orElseSucceed(() => adapterOptions.settings.idleCompaction),
                  )
                : adapterOptions.settings.idleCompaction;
              if (idleCompaction === "off") {
                return { behavior: "completed" as const, result: "continue" as const };
              }
              const ageMinutes =
                typeof request.payload.sessionAgeMinutes === "number" &&
                Number.isFinite(request.payload.sessionAgeMinutes)
                  ? Math.max(0, Math.floor(request.payload.sessionAgeMinutes))
                  : 0;
              const estimatedTokens =
                typeof request.payload.estimatedTokens === "number" &&
                Number.isFinite(request.payload.estimatedTokens)
                  ? Math.max(0, Math.floor(request.payload.estimatedTokens))
                  : 0;
              const question = formatClaudeResumeCompactionQuestion({
                ageMinutes,
                estimatedTokens,
              });
              const result = yield* canUseToolEffect(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      header: "Resume session",
                      question,
                      options: [
                        {
                          label: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
                          description: "Resume with a summary and use fewer tokens.",
                        },
                        {
                          label: "Keep full history",
                          description: "Resume without changing the conversation.",
                        },
                        {
                          label: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
                          description: "Keep full history and skip future resume prompts.",
                        },
                      ],
                      multiSelect: false,
                    },
                  ],
                },
                {
                  signal: callbackOptions.signal,
                  requestId: callbackOptions.requestId,
                  toolUseID: request.toolUseID ?? callbackOptions.requestId,
                },
                // The dialog is a control request, not a tool call, so no
                // tool_result would ever settle a tool row started for it.
                { startToolCall: false },
              );
              if (result.behavior !== "allow") return { behavior: "cancelled" as const };
              const answers =
                result.updatedInput === undefined
                  ? undefined
                  : Reflect.get(result.updatedInput, "answers");
              const selection =
                typeof answers === "object" && answers !== null
                  ? Reflect.get(answers, question)
                  : undefined;
              return {
                behavior: "completed" as const,
                result:
                  selection === CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER
                    ? ("compact" as const)
                    : selection === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER
                      ? ("never" as const)
                      : ("continue" as const),
              };
            }),
          );

        const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          options?: { readonly forGoalCheck?: boolean },
        ) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            live.nativeThreadId,
          );
          if (
            options?.forGoalCheck === true
              ? [...roster.values()].some(defersClaudeGoalCheck)
              : roster.size > 0
          ) {
            return true;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
          for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
            if (
              subagent.task.status === "running" &&
              !live.subagentsFromEarlierProcesses.has(subagent) &&
              (options?.forGoalCheck !== true ||
                subagent.nativeTaskType === undefined ||
                CLAUDE_GOAL_DEFERRING_TASK_TYPES.has(subagent.nativeTaskType)) &&
              !buffered.some(
                (message) =>
                  message.type === "system" &&
                  message.subtype === "task_notification" &&
                  message.task_id === taskId,
              )
            ) {
              return true;
            }
          }
          return false;
        });

        const claudeProjectsDir = Effect.gen(function* () {
          const configuredDir = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
          return path.join(
            configuredDir.length > 0
              ? path.resolve(session.cwd, configuredDir)
              : path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
        });

        const locateClaudeTranscript = Effect.fnUntraced(function* (nativeThreadId: string) {
          const projectsDir = yield* claudeProjectsDir;
          let newest: { readonly path: string; readonly mtime: number } | undefined;
          const candidates = yield* Effect.forEach(
            directoryCandidateNames(yield* fileSystem.readDirectoryEntries(projectsDir)),
            (project) => {
              const candidate = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
              return fileSystem.stat(candidate).pipe(
                Effect.option,
                Effect.map((info) => ({ candidate, info })),
              );
            },
            { concurrency: CLAUDE_PROJECT_SCAN_CONCURRENCY },
          );
          for (const { candidate, info } of candidates) {
            if (Option.isNone(info) || info.value.type !== "File") continue;
            const mtime = Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0;
            if (newest === undefined || mtime > newest.mtime) newest = { path: candidate, mtime };
          }
          return newest?.path;
        });

        // Auto-memory lives outside the workspace and is read by every later session, so the
        // notes removed turns wrote would outlive the rewind; undo the ones nobody changed since.
        const undoRemovedAutoMemoryWrites = Effect.fn("ClaudeAdapter.undoRemovedAutoMemoryWrites")(
          function* (input: {
            readonly nativeThreadId: string;
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly cursorUuid: string | null;
          }) {
            const transcriptPath = yield* locateClaudeTranscript(input.nativeThreadId);
            if (transcriptPath === undefined) return;
            const projectsDir = yield* claudeProjectsDir;
            const collector = createClaudeAutoMemoryRestoreCollector((filePath) => {
              const relative = path.relative(projectsDir, path.resolve(filePath));
              const [project, folder, ...rest] = relative.split(path.sep);
              return (
                !path.isAbsolute(relative) &&
                project !== ".." &&
                folder === "memory" &&
                rest.length > 0
              );
            });
            yield* fileSystem.stream(transcriptPath).pipe(
              Stream.decodeText(),
              Stream.splitLines,
              Stream.runForEach((line) => Effect.sync(() => collector.push(line))),
            );
            const restores = collector.resolve({
              headUuid: yield* getNativeConversationHeadId(input.providerThread),
              cursorUuid: input.cursorUuid,
            });
            for (const restore of restores) {
              const current = yield* fileSystem
                .readFileString(restore.filePath)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (!isUnchangedSinceRemovedWrite(current, restore)) continue;
              yield* restore.restore === null
                ? fileSystem.remove(restore.filePath)
                : fileSystem.writeFileString(restore.filePath, restore.restore);
            }
          },
          (effect) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-auto-memory-rollback-failed", {
                  cause,
                }),
              ),
            ),
        );

        // A failed read keeps the process: replacing it is only right when the file proves a miss.
        const liveProcessMissedTranscriptMessages = Effect.fn(
          "ClaudeAdapter.liveProcessMissedTranscriptMessages",
        )(
          function* (live: ClaudeLiveQueryContext) {
            if (live.emittedMessageUuids.size === 0) return false;
            live.transcriptPath ??= yield* locateClaudeTranscript(live.nativeThreadId);
            const transcriptPath = live.transcriptPath;
            if (transcriptPath === undefined) return false;
            const readTail = (maxBytes: number) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const handle = yield* fileSystem.open(transcriptPath, { flag: "r" });
                  const size = Number((yield* handle.stat).size);
                  const start = Math.max(0, size - maxBytes);
                  yield* handle.seek(BigInt(start), "start");
                  const bytes = yield* handle.readAlloc(size - start);
                  // A short probe can miss a later emitted message. Let the normal scan decide.
                  if (
                    start > 0 &&
                    maxBytes === CLAUDE_TRANSCRIPT_SMALL_TAIL_BYTES &&
                    Option.getOrUndefined(bytes)?.length !== maxBytes
                  ) {
                    return { lines: [], wholeFile: false };
                  }
                  const lines = (
                    Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : ""
                  ).split("\n");
                  // The last piece is empty or a line Claude is still writing; a cut tail starts
                  // mid-line.
                  lines.pop();
                  if (start > 0) lines.shift();
                  return { lines, wholeFile: start === 0 };
                }),
              );
            for (const maxBytes of [
              CLAUDE_TRANSCRIPT_SMALL_TAIL_BYTES,
              CLAUDE_TRANSCRIPT_TAIL_BYTES,
              CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES,
            ]) {
              const tail = yield* readTail(maxBytes);
              const missed = claudeTranscriptHasUnseenMessages(
                tail.lines,
                live.emittedMessageUuids,
              );
              if (missed !== undefined) return missed;
              if (tail.wholeFile) break;
            }
            return false;
          },
          Effect.orElseSucceed(() => false),
        );

        const routedCatalogFor = (live: ClaudeLiveQueryContext) =>
          routeModelCatalog(modelCatalog, live.settingsCwd, live.launchArgSettings);

        const applySelectionLiveUnlocked = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) {
          live.pendingSelection = undefined;
          if (selection.settings.fastMode !== true) {
            // Claude can answer at standard speed before it acknowledges the change.
            const running = yield* Ref.get(activeTurn);
            if (running !== null) running.fastRequested = false;
          }
          // Preserve launcher-selected models unless the model changed or a failed update left it unknown.
          yield* (
            live.selection.queryIdentity === "" ||
            live.selection.apiModelId !== selection.apiModelId
              ? live.query.setModel(selection.apiModelId)
              : Effect.void
          ).pipe(
            Effect.andThen(
              live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(selection)),
            ),
            Effect.tapError(() =>
              Effect.sync(() => {
                live.selection = { ...live.selection, queryIdentity: "" };
                autoCompactThresholds.delete(live.nativeThreadId);
              }),
            ),
          );
          live.selection = selection;
          autoCompactThresholds.delete(live.nativeThreadId);
          // The running turn reads the new model's point on its next usage.
          const turn = yield* Ref.get(activeTurn);
          if (turn !== null) autoCompactThresholdReads.delete(turn);
        });
        const applySelectionLive = (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) => selectionApplyLock.withPermits(1)(applySelectionLiveUnlocked(live, selection));

        // Runs while a wake may be in flight; a failed or unanswered apply must not cost it.
        // The cleared identity makes the next turn retry.
        const applySelectionBeforeWake = (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) =>
          applySelectionLive(live, selection).pipe(
            Effect.timeoutOrElse({
              duration: CLAUDE_LIVE_SELECTION_TIMEOUT_MS,
              orElse: () =>
                Effect.sync(() => {
                  live.selection = { ...live.selection, queryIdentity: "" };
                  autoCompactThresholds.delete(live.nativeThreadId);
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.claude-live-selection-timeout", {
                      nativeThreadId: live.nativeThreadId,
                      timeoutMs: CLAUDE_LIVE_SELECTION_TIMEOUT_MS,
                    }),
                  ),
                ),
            }),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
            ),
          );

        const openQuery = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          nativeThreadId: string,
          queryPolicy: Effect.Success<ReturnType<typeof queryPolicyForTurn>>,
        ) {
          let mcpSession = yield* mcpSessions.read(turnInput.threadId);
          if (mcpSession?.refreshGatewayTools && !isClaudeProviderContinuationTurn(turnInput)) {
            mcpSession = yield* mcpSession.refreshGatewayTools(turnInput.appThread);
          }
          // Claude Code defers its goal Stop hook only for its own background tasks, so a goal
          // re-prompts in a loop while Liverary work that will wake this thread is still running.
          const onStop: HookCallback = (hookInput) =>
            runPromise(
              Effect.gen(function* () {
                const activeNativeThreadId =
                  (yield* Ref.get(queryContext))?.nativeThreadId ?? nativeThreadId;
                if (hookInput.hook_event_name === "Stop" && hookInput.session_crons !== undefined) {
                  if (hookInput.session_crons.length > 0) {
                    sessionCronsByNativeThread.set(activeNativeThreadId, hookInput.session_crons);
                  } else {
                    sessionCronsByNativeThread.delete(activeNativeThreadId);
                  }
                }
                if (goalsByNativeThread.get(activeNativeThreadId)?.status !== "active") return {};
                const pendingWake = (yield* mcpSessions.read(turnInput.threadId))?.hasPendingWake;
                return pendingWake !== undefined && (yield* pendingWake) ? { continue: false } : {};
              }),
            );
          const mcpOverrides = claudeMcpQueryOverrides({
            mcpSession,
            readOnlySandbox:
              sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
            ...(queryPolicy.allowedTools === undefined
              ? {}
              : { allowedTools: queryPolicy.allowedTools }),
          });
          const environmentKey = ProviderAdapter.runtimePolicyEnvironmentKey(
            turnInput.runtimePolicy,
          );
          const openedQueryPolicyKey = claudeEffectiveQueryPolicyKey(
            queryPolicy,
            { ...mcpOverrides, environmentKey },
            turnInput.runtimePolicy.workspace,
          );
          const backgroundWorkPolicyKey = claudeEffectiveQueryPolicyKey(queryPolicy, {
            ...mcpOverrides,
            environmentKey: ProviderAdapter.runtimePolicyEnvironmentAccountKey(
              turnInput.runtimePolicy,
            ),
          });
          const resumeSessionAt = yield* getNativeConversationHeadId(turnInput.providerThread);
          const existing = yield* Ref.get(queryContext);
          // Continuations keep the live process regardless of selection; one the process can
          // run live still applies, so a thread that only wakes follows its model change.
          if (
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !hasClaudeQueryEnded(existing) &&
            isClaudeProviderContinuationTurn(turnInput)
          ) {
            const continuationSelection = compileClaudeModelSelection(
              turnInput.modelSelection,
              yield* routedCatalogFor(existing),
            );
            yield* awaitSelectionApply;
            if (
              existing.selection.queryIdentity !== continuationSelection.queryIdentity &&
              canApplyClaudeSelectionLive(existing.selection, continuationSelection) &&
              (existing.selection.apiModelId === continuationSelection.apiModelId ||
                existing.openedPermissionMode === queryPolicy.permissionMode)
            ) {
              // The wake is already in flight on the process's model; this applies to later wakes.
              yield* applySelectionBeforeWake(existing, continuationSelection);
            }
            return { querySession: existing, snapshot: undefined };
          }
          // A changed folder list or a renewed token alone must not end background work, including a
          // finished task whose notification has not arrived yet; a later process picks them up.
          const queryPolicyKey =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !hasClaudeQueryEnded(existing) &&
            existing.queryPolicyKey !== openedQueryPolicyKey &&
            existing.backgroundWorkPolicyKey === backgroundWorkPolicyKey &&
            ((yield* liveProcessRunsBackgroundWork(existing)) ||
              (yield* owedWakeTasksForNativeThread(nativeThreadId)).length > 0)
              ? existing.queryPolicyKey
              : openedQueryPolicyKey;
          const promptSuggestionsSetting = yield* promptSuggestionsEnabled;
          const promptSuggestions = canSuggestPrompt(turnInput) && promptSuggestionsSetting;
          let replaceIdleProcess = false;
          if (
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing) &&
            // A pinned head already decides where a fresh process resumes.
            resumeSessionAt === undefined
          ) {
            // Decided before the transcript read: with no pending wakeup then, none can fire during it.
            const keepsWork =
              (yield* liveProcessRunsBackgroundWork(existing)) ||
              scheduledWakeupsByNativeThread.has(nativeThreadId) ||
              (yield* holdsBufferedWake(
                nativeThreadId,
                (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [],
              ));
            // The SDK fixes suggestions at launch. Resume with the new option only when no work
            // would be lost, and keep a warm query enabled across automated wakes while the setting is on.
            if (
              existing.options.promptSuggestions !== promptSuggestions &&
              (promptSuggestions || !promptSuggestionsSetting) &&
              !keepsWork &&
              !heldTurnNotificationsByNativeThread.has(nativeThreadId) &&
              !sessionCronsByNativeThread.has(nativeThreadId) &&
              goalsByNativeThread.get(nativeThreadId)?.status !== "active" &&
              (yield* owedWakeTasksForNativeThread(nativeThreadId)).length === 0 &&
              !(yield* existing.query.hasListeningServer)
            ) {
              replaceIdleProcess = true;
            } else if (yield* liveProcessMissedTranscriptMessages(existing)) {
              if (keepsWork) {
                yield* Effect.logWarning(
                  "orchestration-v2.claude-stale-process-kept-for-background-work",
                  { threadId: turnInput.threadId, nativeThreadId },
                );
              } else {
                replaceIdleProcess = true;
              }
            }
          }
          const reuseLaunchSettings =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing);
          const readLaunchSettings = readClaudeLaunchArgSettings({
            settings: adapterOptions.settings,
            cwd: turnInput.runtimePolicy.cwd,
            fileSystem,
            path,
          });
          let launchArgSettings = reuseLaunchSettings
            ? existing.launchArgSettings
            : yield* readLaunchSettings;
          let catalog = yield* routeModelCatalog(
            modelCatalog,
            turnInput.runtimePolicy.cwd,
            launchArgSettings,
          );
          let compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          if (
            adapterOptions.desktopSessionRunning &&
            (yield* adapterOptions.desktopSessionRunning(nativeThreadId))
          ) {
            return yield* new ClaudeDesktopSessionRunningError();
          }
          yield* awaitSelectionApply;
          // Once an update replaces the running CLI, a model other than the one
          // it started with moves to the new CLI unless background work is active.
          const startsUpdatedProgram =
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing) &&
            existing.startedWithApiModelId !== compiledSelection.apiModelId &&
            claudeProgramWasReplaced(existing.program, yield* readProgram) &&
            !(yield* liveProcessRunsBackgroundWork(existing)) &&
            !(yield* existing.query.hasListeningServer);
          const canReuse =
            !startsUpdatedProgram &&
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing) &&
            !replaceIdleProcess &&
            (existing.selection.queryIdentity === compiledSelection.queryIdentity ||
              (canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&
                (existing.selection.apiModelId === compiledSelection.apiModelId ||
                  existing.openedPermissionMode === queryPolicy.permissionMode)));
          // Switching off the gateway revokes the CLI's URLs without changing the configured commands.
          if (
            canReuse &&
            existing.selection.queryIdentity !== compiledSelection.queryIdentity &&
            !existing.query.lostStdioRoute?.()
          ) {
            // Claude Code refuses some switches, such as to a model the organization restricts.
            // The replacement process starts on the pick, and Claude Code settles the model there.
            yield* applySelectionLive(existing, compiledSelection).pipe(
              Effect.catchTags({
                ClaudeAgentSdkQueryRunnerError: (cause) =>
                  Effect.logWarning("orchestration-v2.claude-live-selection-refused", { cause }),
              }),
            );
          }
          if (
            canReuse &&
            !hasClaudeQueryEnded(existing) &&
            !existing.query.lostStdioRoute?.() &&
            existing.selection.queryIdentity === compiledSelection.queryIdentity
          ) {
            // A denied ExitPlanMode leaves Claude in plan mode. Restore only from plan:
            // Auto/default may reflect a policy restriction that forbids restoring bypass.
            if (existing.permissionMode === "plan" && existing.openedPermissionMode !== "plan") {
              existing.permissionMode = yield* existing.query
                .setPermissionMode(existing.openedPermissionMode)
                .pipe(
                  Effect.as(existing.openedPermissionMode),
                  Effect.catchTags({
                    ClaudeAgentSdkQueryRunnerError: (error) =>
                      existing.openedPermissionMode === "bypassPermissions"
                        ? existing.query
                            .setPermissionMode("default")
                            .pipe(Effect.as("default" as const))
                        : Effect.fail(error),
                  }),
                );
            }
            if (
              (yield* Ref.get(queryContext)) === existing &&
              !hasClaudeQueryEnded(existing) &&
              !existing.query.lostStdioRoute?.()
            ) {
              return { querySession: existing, snapshot: undefined };
            }
          }

          // Replacing this thread's process kills its background work, even with a new native identity.
          if (
            existing !== null &&
            (yield* Ref.get(queryContext)) === existing &&
            (existing.nativeThreadId === nativeThreadId ||
              existing.lastTurn?.input.threadId === turnInput.threadId) &&
            !hasClaudeQueryEnded(existing) &&
            ((yield* liveProcessRunsBackgroundWork(existing)) ||
              ((existing.query.lostStdioRoute?.() ||
                existing.mcpToolsFingerprint !== mcpSession?.tools?.fingerprint) &&
                (scheduledWakeupsByNativeThread.has(existing.nativeThreadId) ||
                  sessionCronsByNativeThread.has(existing.nativeThreadId) ||
                  heldTurnNotificationsByNativeThread.has(existing.nativeThreadId) ||
                  (yield* owedWakeTasksForNativeThread(existing.nativeThreadId)).length > 0)))
          ) {
            return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError();
          }

          if (reuseLaunchSettings) {
            launchArgSettings = yield* readLaunchSettings;
            catalog = yield* routeModelCatalog(
              modelCatalog,
              turnInput.runtimePolicy.cwd,
              launchArgSettings,
            );
            compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          }

          // Read before closing the live process so a bad path leaves it running.
          const [appendSystemPromptFileText, startupEnvSettings, claudeInChrome] =
            yield* Effect.all(
              [
                readClaudeAppendSystemPromptFile({
                  settings: adapterOptions.settings,
                  cwd: turnInput.runtimePolicy.cwd,
                  fileSystem,
                  path,
                }),
                resolveStartupSettings(turnInput.runtimePolicy.cwd, launchArgSettings),
                resolveClaudeInChrome(
                  mcpSession?.capabilities?.has("preview") === true,
                  turnInput.runtimePolicy.cwd,
                ),
              ],
              { concurrency: "unbounded" },
            );
          const { toolSearchOverride, allowMcpRetry, snapshot } = startupEnvSettings;
          const closingExisting =
            existing !== null && (yield* Ref.get(queryContext)) === existing ? existing : null;
          const closedExistingNativeThreadId =
            closingExisting !== null ? closingExisting.nativeThreadId : null;
          // While its exit waits to be handled, the work it lost has to be reported from here.
          const hasUnhandledExit = Effect.suspend(() =>
            closingExisting === null || !closingExisting.streamEnded || closingExisting.stopping
              ? Effect.succeed(false)
              : Effect.map(Deferred.isDone(closingExisting.closed), (handled) => !handled),
          );
          sessionEvents.forgetSessionAliases(nativeThreadId, closedExistingNativeThreadId);
          if (closingExisting !== null) {
            // A process that already exited was not stopped, so its subagents end as failed.
            if (!closingExisting.streamEnded) closingExisting.stopping = true;
            yield* closingExisting.query.close.pipe(Effect.ignore);
            if (closingExisting.nativeThreadId !== nativeThreadId) {
              yield* resetBackgroundTaskStateForNativeThreadProcess(
                closingExisting.nativeThreadId,
                {
                  status: "idle",
                  exitedUnexpectedly: yield* hasUnhandledExit,
                  dropWakes: true,
                },
              );
            }
          }

          const openedWithResume = (yield* Ref.get(openedNativeThreads)).has(nativeThreadId);
          // Idle release loses openedNativeThreads; persisted turns still require resume to avoid "already in use".
          const hasPersistedProviderTurn =
            turnInput.nativeThreadHasTurns ?? turnInput.providerTurnOrdinal > 1;
          const shouldResume =
            resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
          const sdkSettings = withThreadSkillSettings(
            launchArgSettings === undefined
              ? undefined
              : claudeSdkLaunchArgSettings(launchArgSettings),
            mcpOverrides.sdkSettings,
          );
          const queryOptions = makeClaudeQueryOptions({
            modelSelection: turnInput.modelSelection,
            modelCatalog: catalog,
            nativeThreadId,
            title: turnInput.appThread.title,
            resume: shouldResume,
            ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
            cwd: turnInput.runtimePolicy.cwd,
            ...(turnInput.runtimePolicy.workspace === undefined
              ? {}
              : { workspace: turnInput.runtimePolicy.workspace }),
            attachmentsDir,
            settings: adapterOptions.settings,
            promptSuggestions,
            ...(sdkSettings === undefined ? {} : { sdkSettings }),
            environment: claudeQueryEnvironment(
              {
                ...adapterOptions.environment,
                ...ProviderAdapter.runtimePolicyEnvironment(turnInput.runtimePolicy),
              },
              turnInput.appThread,
              turnInput.appThread.lineage.relationshipToParent === "subagent"
                ? yield* resolveSubagentPromptCacheTtl(turnInput.runtimePolicy.cwd, snapshot)
                : undefined,
              shouldResume,
            ),
            tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
            ...(mcpOverrides.allowedTools === undefined
              ? {}
              : { allowedTools: mcpOverrides.allowedTools }),
            ...(mcpOverrides.mcpServers === undefined
              ? {}
              : { mcpServers: mcpOverrides.mcpServers }),
            browserToolsAvailable: mcpSession?.capabilities?.has("preview") === true,
            deviceToolsAvailable: mcpSession?.capabilities?.has("device") === true,
            permissionMode: queryPolicy.permissionMode,
            ...(queryPolicy.allowDangerouslySkipPermissions === undefined
              ? {}
              : {
                  allowDangerouslySkipPermissions: queryPolicy.allowDangerouslySkipPermissions,
                }),
            canUseTool,
            onUserDialog,
            onElicitation,
            onStop,
            supportedDialogKinds: ["resume_return"],
            ...(appendSystemPromptFileText === undefined ? {} : { appendSystemPromptFileText }),
            ...(toolSearchOverride === undefined ? {} : { toolSearchOverride }),
            claudeInChrome,
          });
          if (shouldResume) {
            yield* adoptClaudeSessionTaskList({
              environment: adapterOptions.environment,
              cwd: turnInput.runtimePolicy.cwd,
              threadId: turnInput.threadId,
              resumedSessionId: nativeThreadId,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
          }
          const resolvedTurnCwd = yield* fileSystem
            .realPath(turnInput.runtimePolicy.cwd ?? ".")
            .pipe(Effect.orElseSucceed(() => turnInput.runtimePolicy.cwd));
          const now = yield* Clock.currentTimeMillis;
          for (const [key, until] of stalledMcpServers)
            if (until <= now) stalledMcpServers.delete(key);
          const canRetryMcp = allowMcpRetry && !hasMcpWait(turnInput.runtimePolicy.environment);
          // After MCP setup, restore the launch or resume label until Claude's first message.
          const openPhase = shouldResume ? "resume" : "launch";
          // Read right before opening so an update during startup counts too.
          const openQueryRuntime = reportStartupPhase(openPhase).pipe(
            Effect.andThen(readProgram),
            Effect.flatMap((program) =>
              queryRunner
                .open({
                  threadId: turnInput.threadId,
                  providerSessionId: input.providerSessionId,
                  options: queryOptions,
                  mcpSession,
                  ...(canRetryMcp &&
                    stalledMcpServers.size > 0 && {
                      forgetMcpTimeouts: () => stalledMcpServers.clear(),
                      retryMcpInBackground: (name) =>
                        stalledMcpServers.has(startupKey(queryOptions, program, name)),
                    }),
                  ...(turnInput.resume ? { resume: true } : {}),
                  onStartupPhase: (phase) => reportStartupPhase(phase ?? openPhase),
                })
                .pipe(
                  Effect.map((querySession) => ({ program, querySession })),
                  Effect.ensuring(Effect.suspend(() => reportStartupPhase(openPhase))),
                ),
            ),
          );
          // The SDK spawns the CLI when a query opens, so only the open waits for a provider update.
          const { program, querySession } = yield* (
            adapterOptions.installationGate === undefined
              ? openQueryRuntime
              : adapterOptions.installationGate.execute(adapterOptions.instanceId, openQueryRuntime)
          ).pipe(
            Effect.onError(() =>
              closedExistingNativeThreadId === nativeThreadId
                ? Effect.gen(function* () {
                    yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                      status: "idle",
                      exitedUnexpectedly: yield* hasUnhandledExit,
                      dropWakes: true,
                    });
                  })
                : Effect.void,
            ),
          );
          // Mark only successful opens; retries must not resume sessions that failed to create.
          if (
            adapterOptions.prepareDesktopHandoff &&
            turnInput.restartContinuationOfRunId === undefined &&
            isListedThreadLineage(turnInput.appThread.lineage) &&
            !isDelegatedAppThread(turnInput.appThread) &&
            turnInput.message.createdBy === "user" &&
            turnInput.message.creationSource === "web" &&
            turnInput.message.scheduledTaskId == null &&
            resolvedTurnCwd
          ) {
            yield* setDesktopHandoff(
              { threadId: turnInput.threadId, providerThreadId: turnInput.providerThread.id },
              { nativeId: nativeThreadId, cwd: resolvedTurnCwd },
            );
          } else if (desktopHandoffSession?.nativeId !== nativeThreadId) {
            desktopHandoff = undefined;
            desktopHandoffSession = undefined;
          }
          // A new session's spawn applied this turn's title. A resume keeps the session's stored
          // title, so the last applied one stays authoritative until a turn compares again.
          if (!shouldResume) {
            nativeSession(nativeThreadId).appliedTitle = turnInput.appThread.title;
          }
          for (const server of querySession.unavailableMcpServers ?? []) {
            yield* mcpSessions.reportStartup(
              turnInput.threadId,
              adapterOptions.instanceId,
              server,
              {
                canDisable: true,
              },
            );
          }
          yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "active",
            exitedUnexpectedly:
              closedExistingNativeThreadId === nativeThreadId && (yield* hasUnhandledExit),
          });
          const closed = yield* Deferred.make<void, never>();
          // A new process reads its own compaction point; the old one's is not carried over.
          autoCompactThresholds.delete(nativeThreadId);
          const context: ClaudeLiveQueryContext = {
            options: queryOptions,
            runtimePolicy: turnInput.runtimePolicy,
            queryPolicy,
            nativeThreadId,
            settingsCwd: turnInput.runtimePolicy.cwd,
            launchArgSettings,
            query: querySession,
            queryPolicyKey: openedQueryPolicyKey,
            backgroundWorkPolicyKey,
            mcpToolsFingerprint: mcpSession?.tools?.fingerprint,
            selection: compiledSelection,
            pendingSelection: undefined,
            program,
            startedWithApiModelId: compiledSelection.apiModelId,
            closed,
            lastTurn: null,
            promptEchoMode: "unknown",
            requestedPermissionMode: queryOptions.permissionMode,
            openedPermissionMode: queryOptions.permissionMode,
            resumed: shouldResume,
            receivedInit: false,
            endedTurn: false,
            unprovenInit: undefined,
            canRetryMcp,
            checkMcpStartup: false,
            capabilities: new Set(),
            claudeCodeVersion: undefined,
            resumesAtThinking: false,
            permissionMode: queryOptions.permissionMode,
            stopping: false,
            exitCause: undefined,
            streamEnded: false,
            handedOffSubagents: new Set(),
            subagentsFromEarlierProcesses: new Set(
              [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
                (subagent) => subagent.task.status === "running",
              ),
            ),
            modelLedger: shouldResume ? modelLedgers.get(nativeThreadId) : new Map(),
            taskOutputRoot:
              adapterOptions.taskOutputRoot ??
              claudeTaskOutputRoot(adapterOptions.environment, path, resolvedTurnCwd, hostPlatform),
            emittedMessageUuids: new Set(),
            transcriptPath: undefined,
          };
          // One step, so the replaced process cannot exit between the install and the handoff.
          yield* Ref.update(queryContext, (replaced) => {
            if (replaced !== null) {
              replaced.handedOffSubagents = new Set(
                [...context.subagentsFromEarlierProcesses].filter(
                  (subagent) => !replaced.subagentsFromEarlierProcesses.has(subagent),
                ),
              );
            }
            return context;
          });
          if (shouldResume) {
            yield* markOpenedNativeThread(nativeThreadId);
          }
          const newestTaskRuns = new Map<string, string>();
          yield* querySession.messages.pipe(
            Stream.runForEach((message) =>
              sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    message.type === "system" &&
                    (message.subtype === "task_started" ||
                      message.subtype === "task_progress" ||
                      message.subtype === "task_notification") &&
                    message.run_id !== undefined
                  ) {
                    // Run ids of one task sort in the order its runs opened, so an older one is late.
                    if (message.run_id < (newestTaskRuns.get(message.task_id) ?? "")) return;
                    newestTaskRuns.set(message.task_id, message.run_id);
                  }
                  let firstInit = false;
                  if (
                    (message.type === "assistant" || message.type === "user") &&
                    message.parent_tool_use_id === null &&
                    message.uuid !== undefined
                  ) {
                    context.emittedMessageUuids.add(message.uuid);
                  }
                  if (
                    !context.stopping &&
                    message.type === "system" &&
                    message.subtype === "init" &&
                    message.session_id.length > 0 &&
                    message.session_id !== context.nativeThreadId
                  ) {
                    yield* adoptNativeSessionId(context, message.session_id);
                  }
                  if (
                    !context.stopping &&
                    message.type === "system" &&
                    message.subtype === "init" &&
                    !context.receivedInit
                  ) {
                    firstInit = true;
                    context.openedPermissionMode =
                      message.permissionMode ?? context.openedPermissionMode;
                    context.receivedInit = true;
                    context.capabilities = new Set(message.capabilities ?? []);
                    context.claudeCodeVersion = message.claude_code_version;
                    context.resumesAtThinking =
                      message.claude_code_version !== undefined &&
                      compareSemverVersions(
                        message.claude_code_version,
                        CLAUDE_RESUMES_AT_THINKING_VERSION,
                      ) >= 0;
                    if (
                      shouldResume &&
                      !claudeResumeRestoresModelLedger(message.claude_code_version)
                    ) {
                      context.modelLedger = new Map();
                    }
                  }
                  if (message.type === "system" && message.subtype === "init") {
                    for (const server of message.mcp_servers ?? []) {
                      if (server.status === "connected") {
                        if (stalledMcpServers.size && queryOptions.mcpServers?.[server.name])
                          stalledMcpServers.delete(startupKey(queryOptions, program, server.name));
                        yield* mcpSessions.reportStartup(
                          turnInput.threadId,
                          adapterOptions.instanceId,
                          server.name,
                          null,
                        );
                      }
                    }
                    // Recorded frames from older CLIs can omit the list.
                    context.checkMcpStartup = (message.mcp_servers ?? []).some(
                      (server) =>
                        (server.status === "pending" ||
                          server.status === "needs-auth" ||
                          // A server Liverary relays fails when Liverary must sign it in again.
                          server.status === "failed") &&
                        // claude.ai connectors the user never connected need a sign-in too.
                        !server.name.startsWith("claude.ai "),
                    );
                  }
                  if (
                    message.type === "system" &&
                    (message.subtype === "init" || message.subtype === "status") &&
                    message.permissionMode !== undefined
                  ) {
                    context.permissionMode = message.permissionMode;
                  }
                  if (message.type === "result") {
                    const ledger = claudeModelLedger(message.modelUsage);
                    const growth = claudeLedgerDelta(context.modelLedger, ledger);
                    if (growth !== undefined) resultLedgerUsage.set(message, growth);
                    // A ledger that went backwards cannot anchor the next turn's growth.
                    context.modelLedger =
                      growth === undefined && context.modelLedger !== undefined
                        ? undefined
                        : ledger;
                    // A stopping process's late result must not replace its successor's anchor.
                    if (!context.stopping) {
                      if (context.modelLedger === undefined)
                        modelLedgers.delete(context.nativeThreadId);
                      else modelLedgers.set(context.nativeThreadId, context.modelLedger);
                    }
                    for (const [model, window] of claudeReportedContextWindows(
                      message.modelUsage,
                    )) {
                      if (reportedContextWindows.get(model) === window) continue;
                      reportedContextWindows.set(model, window);
                      resultsReportingNewContextWindow.add(message);
                    }
                  }
                  const isInit = message.type === "system" && message.subtype === "init";
                  const reportedCwd = turnInput.runtimePolicy.cwd;
                  if (firstInit) {
                    const live =
                      !context.stopping && (yield* Ref.get(queryContext))?.query === querySession;
                    if (live) {
                      yield* markOpenedNativeThread(context.nativeThreadId);
                      if (reportedCwd !== null && adapterOptions.onSessionInit) {
                        yield* adapterOptions.onSessionInit(reportedCwd);
                      }
                    }
                  }
                  // A new process reports subagents lost in a crash as stopped, as if Liverary had asked.
                  if (
                    message.type === "system" &&
                    (message.subtype === "task_started" ||
                      message.subtype === "task_notification") &&
                    crashedSubagentIds.delete(message.task_id) &&
                    message.subtype === "task_notification" &&
                    message.status === "stopped"
                  ) {
                    return;
                  }
                  // Tracked as frames arrive: handling can hold a start back, or replay an old one.
                  if (message.type === "system" && message.subtype === "task_started") {
                    if (message.is_backgrounded === false && !isClaudeNonSubagentTask(message)) {
                      foregroundLaunchedSubagentTaskIds.add(message.task_id);
                    } else {
                      foregroundLaunchedSubagentTaskIds.delete(message.task_id);
                    }
                  } else if (message.type === "system" && message.subtype === "task_notification") {
                    foregroundLaunchedSubagentTaskIds.delete(message.task_id);
                  }
                  yield* handleSdkMessage({ query: querySession, message });
                  if (message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message)) {
                    context.endedTurn = true;
                    context.unprovenInit = undefined;
                  }
                  if (isInit) {
                    const turn = yield* Ref.get(activeTurn);
                    if (turn !== null) yield* announceAutoFallback(turn, context);
                  }
                }),
              ),
            ),
            // Before the exit waits for the lock or a transcript, a new process can already report them.
            Effect.ensuring(
              Effect.sync(() => {
                if (context.stopping) return;
                for (const [taskId, { task }] of Ref.getUnsafe(sessionSubagentsByTaskId)) {
                  if (task.status === "running") crashedSubagentIds.add(taskId);
                }
              }),
            ),
            Effect.exit,
            Effect.tap(() => Effect.sync(() => (context.streamEnded = true))),
            Effect.flatMap(
              Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
                if (exit._tag === "Failure") {
                  context.exitCause = exit.cause;
                  if (isClaudeConversationNotFound(exit.cause)) {
                    missingNativeThreads.add(context.nativeThreadId);
                  }
                }
                const heldContext = yield* Ref.get(activeTurn);
                if (
                  (yield* Ref.get(queryContext))?.query === querySession &&
                  heldContext !== null &&
                  heldContext.heldRootFrames.length > 0
                ) {
                  yield* releaseHeldRootFrames(heldContext);
                }
                const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
                  current?.query === querySession ? [true, null] : [false, current],
                );
                if (ownsLiveQuery) {
                  yield* finalizeActiveTurnAfterQueryExit(
                    context,
                    exit._tag === "Failure" ? exit.cause : undefined,
                  );
                  yield* endSubagentCallsOfClosedQuery(
                    context.nativeThreadId,
                    context.stopping ? "interrupted" : "failed",
                  );
                } else {
                  yield* endSubagentsOfReplacedQuery(context);
                }
                // A continuation can still be replaying buffered frames, which may include its result.
              }, sdkMessageLock.withPermits(1)),
            ),
            Effect.ensuring(Deferred.succeed(closed, undefined)),
            Effect.forkIn(sessionScope),
          );
          return { querySession: context, snapshot };
        });

        const startTurn = Effect.fn("ClaudeAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
            const turnCatalog = yield* loadModelCatalog;
            modelCatalog = turnCatalog;
            const startedAt = yield* DateTime.now;
            const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
            const nativeTurnId = `turn:${turnInput.attemptId}`;
            // Use fresh uuids: native sessions can outlive this database, and Claude skips previously recorded prompts.
            const promptUuid = isClaudeProviderContinuationTurn(turnInput)
              ? null
              : yield* random.uuidV4().pipe(
                  Effect.filterOrFail(isClaudePromptUuid),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Failed to allocate a Claude prompt uuid.",
                        payload: cause,
                      }),
                  ),
                );
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CLAUDE_PROVIDER,
              nativeTurnId,
            });
            const providerTurnOrdinal = turnInput.providerTurnOrdinal;
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }
            const previousQuery = yield* Ref.get(queryContext);
            if (previousQuery?.streamEnded) {
              // Handling the exit can wait on sdkMessageLock; if that is stuck, go on without it.
              yield* Deferred.await(previousQuery.closed).pipe(Effect.timeoutOption("10 seconds"));
            }
            yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
              const updated = new Map(current);
              updated.set(nativeThreadId, {
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
              });
              return updated;
            });
            // A queued turn's snapshot can predate another task's exit.
            const owedWakeTasks = yield* owedWakeTasksForNativeThread(nativeThreadId);
            yield* rememberProviderThread(
              owedWakeTasks.length === 0
                ? turnInput.providerThread
                : {
                    ...turnInput.providerThread,
                    pendingBackgroundTasks: [
                      ...(turnInput.providerThread.pendingBackgroundTasks ?? []),
                      ...owedWakeTasks.filter(
                        (task) =>
                          !(turnInput.providerThread.pendingBackgroundTasks ?? []).some(
                            (current) => current.taskId === task.taskId,
                          ),
                      ),
                    ],
                  },
            );
            if (!goalsByNativeThread.has(nativeThreadId)) {
              goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
            }
            const attachmentBudget = sessionEvents.restoreNativeMetadata(
              nativeThreadId,
              turnInput.providerThread.nativeMetadata,
            );
            // Plain prompts can launch Claude while skill discovery runs; promotion still needs the
            // installed names cached before the turn begins accepting steers.
            const loadTurnSkills = userInvocableSkills(turnInput.runtimePolicy.cwd).pipe(
              Effect.tap((loaded) =>
                Effect.sync(() => {
                  runningTurnSkills.set(turnInput.providerThread.id, {
                    providerTurnId,
                    skills: loaded,
                  });
                }),
              ),
            );
            const needsSkillsBeforeMessage =
              promptUuid !== null &&
              !turnInput.resume &&
              (turnInput.message.attachments.length > 0 ||
                hasClaudeSkillMention(turnInput.message.text));
            const [skills, queryPolicy] = yield* Effect.all(
              [
                needsSkillsBeforeMessage ? loadTurnSkills : Effect.undefined,
                queryPolicyForTurn(turnInput),
              ],
              { concurrency: "unbounded" },
            );
            const attachmentReservation = yield* reserveClaudeAttachmentBudget(
              attachmentBudget,
              persistAttachmentBudget(nativeThreadId),
            );
            const promptText = applyClaudePromptEffortPrefix(
              turnInput.message.text,
              compileClaudeModelSelection(turnInput.modelSelection, turnCatalog).promptEffort,
            );
            const appContext = turnInput.appContext ?? [];
            const delivered = nativeSession(nativeThreadId).deliveredAppContext;
            const prompt =
              promptUuid === null
                ? null
                : turnInput.resume
                  ? {
                      type: "user" as const,
                      message: {
                        role: "user" as const,
                        content: [{ type: "text" as const, text: CLAUDE_RESUME_PROMPT }],
                      },
                      parent_tool_use_id: null,
                      uuid: promptUuid,
                    }
                  : yield* makeClaudeUserMessageWithAttachments({
                      text: promptText,
                      // Mentions in inline handoff history are history, not this turn's skill.
                      ...(turnInput.inlineContextLength === undefined
                        ? {}
                        : {
                            skillMentionsFrom:
                              promptText.length -
                              turnInput.message.text.slice(turnInput.inlineContextLength).trimEnd()
                                .length,
                          }),
                      attachments: turnInput.message.attachments,
                      attachmentsDir,
                      fileSystem,
                      attachmentReservation,
                      ...(skills === undefined ? {} : { skills }),
                      uuid: promptUuid,
                    }).pipe(
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Effect.provideService(Path.Path, path),
                    );
            const { message: userMessage, appContextOffered } =
              prompt === null || turnInput.resume
                ? { message: prompt, appContextOffered: undefined }
                : withClaudeAppContext(prompt, appContext, delivered, attachmentReservation);
            const [{ querySession, snapshot }] = yield* Effect.all(
              [
                openQuery(turnInput, nativeThreadId, queryPolicy),
                promptUuid !== null && !needsSkillsBeforeMessage ? loadTurnSkills : Effect.void,
              ],
              { concurrency: "unbounded" },
            );
            yield* applySessionTitle(
              querySession.query,
              querySession.nativeThreadId,
              turnInput.appThread.title,
            );
            const autoCompactWindow = yield* resolveAutoCompactWindow(
              querySession.settingsCwd,
              turnInput.modelSelection,
              querySession.launchArgSettings,
              snapshot,
            );
            const context: ActiveClaudeTurnContext = {
              input:
                querySession.nativeThreadId === nativeThreadId
                  ? turnInput
                  : {
                      ...turnInput,
                      providerThread: adoptProviderThread(
                        turnInput.providerThread,
                        querySession.nativeThreadId,
                      ),
                    },
              modelCatalog: turnCatalog,
              contextUsage: makeClaudeContextUsage(autoCompactWindow),
              canPrepareCompaction: yield* Deferred.make<boolean>(),
              queryPolicy: querySession.queryPolicy,
              nativeThreadId: querySession.nativeThreadId,
              nativeTurnId,
              nativeMessageCursor: null,
              resumableEntryUuid: promptUuid ?? undefined,
              providerTurnId,
              providerTurnOrdinal,
              startedAt,
              itemOrdinals: new Map(),
              planIds: new Map(),
              assistant: makeClaudeAssistantStream({
                turnId: nativeTurnId,
                fallbackNativeItemId: `assistant:${turnInput.runId}`,
                text: assistantDeltas,
                thinking: reasoningDeltas,
                resolveOrdinal: (itemId) => resolveItemOrdinal(context, itemId),
                emitUpdate: (nativeItemId, text) =>
                  emitAssistantTextArtifacts({ context, nativeItemId, text }),
              }),
              toolCalls: new Map(),
              streamToolBlocks: new Map(),
              compaction: null,
              ignoredTaskIds: new Set(),
              announcedUsageLimits: new Set(),
              authenticationFailureMessage: undefined,
              rateLimitResetTimes: new Map(),
              latestAssistantRateLimit: null,
              compactionFailure: null,
              nativeSessionTitle: null,
              steeredSegmentUsage: [],
              steersClosed: false,
              steeredLedgerUsage: { inputTokens: 0, outputTokens: 0 },
              rootModels: new Set(),
              subagentsByTaskId: new Map(),
              subagentsByToolUseId: new Map(),
              promptUuid,
              promptEcho:
                isClaudeProviderContinuationTurn(turnInput) || turnInput.resume
                  ? "confirmed"
                  : "pending",
              promptStarted: false,
              nativeWakeStarted: false,
              gatedFramesBeforeEcho: 0,
              heldRootFrames: [],
              pendingSteers: new Map(),
              steerUuids: new Set(),
              steerBackgroundMoves: new Map(),
              unresolvedToolUseBatches: new Map(),
              heldResult: undefined,
              executedModel: undefined,
              fastRequested: querySession.selection.settings.fastMode === true,
              fastModeReplySpeed: undefined,
              fastModeRefusal: undefined,
            };
            if (!context.fastRequested) {
              announcedFastModeNotices.delete(querySession.nativeThreadId);
            }
            if (
              !(yield* backgroundCompactionEnabled) ||
              (querySession.query.claimBackgroundCompaction !== undefined &&
                !(yield* querySession.query.claimBackgroundCompaction))
            ) {
              yield* Deferred.succeed(context.canPrepareCompaction, false);
            }
            const attachTurn = Effect.gen(function* () {
              // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
              yield* Ref.set(activeTurn, context);
              const attached = yield* Ref.modify(queryContext, (current) => {
                if (
                  current?.query !== querySession.query ||
                  // A continuation sends nothing, so it can still replay what an ended process left.
                  (promptUuid === null ? querySession.stopping : hasClaudeQueryEnded(querySession))
                ) {
                  return [false, current];
                }
                if (context.nativeThreadId !== querySession.nativeThreadId) {
                  adoptTurnNativeSession(context, querySession.nativeThreadId);
                }
                querySession.lastTurn = context;
                // A continuation takes over the turn its process may have started.
                if (promptUuid === null && querySession.unprovenInit !== undefined) {
                  context.nativeWakeStarted = true;
                }
                querySession.unprovenInit = undefined;
                return [true, current];
              });
              if (!attached) {
                yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
                  ...(querySession.exitCause === undefined
                    ? {}
                    : { cause: querySession.exitCause }),
                });
              }
              if (
                !isClaudeProviderContinuationTurn(turnInput) &&
                permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) ===
                  "bypassPermissions" &&
                context.queryPolicy.permissionMode !== "bypassPermissions" &&
                !announcedBypassDowngrades.has(turnInput.threadId)
              ) {
                announcedBypassDowngrades.add(turnInput.threadId);
                if (announcedBypassDowngrades.size > 1000) {
                  const oldest = announcedBypassDowngrades.values().next().value;
                  if (oldest !== undefined) announcedBypassDowngrades.delete(oldest);
                }
                const nativeItemId = `bypass-policy-downgrade:${context.providerTurnId}`;
                const notice =
                  "Liverary could not confirm Claude bypass permissions here, so Full access is running with approval checks.";
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt,
                    completedAt: startedAt,
                    updatedAt: startedAt,
                  },
                });
              }
              // An init that arrived before this turn attached, as on a reused session.
              yield* announceAutoFallback(context, querySession);
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: providerTurnPayload({
                  context,
                  status: "running",
                  completedAt: null,
                }),
              });
              announcedTurn = context;
              yield* announceTurnChange;
            });
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              attachmentReservation.commit();
              if (appContextOffered !== undefined) {
                context.appContextOffered = appContextOffered;
              }
            };
            const offerUserMessage =
              userMessage === null
                ? Effect.void
                : Effect.suspend(() => startUserTurnForWakeReports(context.nativeThreadId)).pipe(
                    Effect.andThen(
                      Effect.uninterruptibleMask((restore) =>
                        restore(querySession.query.offer(userMessage, commitOffer)).pipe(
                          Effect.tap(() => Effect.sync(commitOffer)),
                        ),
                      ),
                    ),
                  );
            if (userMessage !== null && !turnInput.resume) {
              yield* turnInput.onPromptOffer ?? Effect.void;
              yield* attachTurn;
              yield* emitProviderEvent({
                type: "user_message.bound",
                driver: CLAUDE_PROVIDER,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                providerThreadId: turnInput.providerThread.id,
                messageId: turnInput.message.messageId,
                nativeItemId: userMessage.uuid!,
              });
              yield* offerUserMessage;
              return;
            }
            // Transcript reads suspend replay; hold SDK frames until the buffer is applied to preserve order.
            yield* sdkMessageLock.withPermits(1)(
              Effect.gen(function* () {
                yield* attachTurn;
                const nativeThreadId = context.nativeThreadId;
                const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
                const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
                // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
                // buffered behind the Monitor event is left for a continuation of its own.
                const ownEndIndex =
                  latch?.monitorEvent === true && latch.end !== undefined
                    ? buffered.indexOf(latch.end)
                    : -1;
                const leavesLaterWake =
                  ownEndIndex !== -1 &&
                  (yield* holdsBufferedWake(nativeThreadId, buffered.slice(ownEndIndex + 1)));
                const drained = leavesLaterWake ? buffered.slice(0, ownEndIndex + 1) : buffered;
                yield* Ref.update(requestedContinuations, (current) => {
                  const updated = new Map(current);
                  updated.delete(nativeThreadId);
                  return updated;
                });
                // The subagent wakes this continuation owed are now its run's work.
                const subagents = yield* Ref.get(sessionSubagentsByTaskId);
                if (
                  (yield* sessionEvents.lastProviderThread(
                    nativeThreadId,
                  ))?.pendingBackgroundTasks?.some((task) => subagents.has(task.taskId))
                ) {
                  yield* emitRosterUpdate(nativeThreadId, context);
                }
                // A root frame clears the absorbed marker, so behind a split it is the later wake's
                // and stays; the split wake was absorbed when its end is not a result.
                const wakeAbsorbed = leavesLaterWake
                  ? latch?.end?.type !== "result"
                  : (yield* Ref.get(absorbedWakes)).has(nativeThreadId);
                if (!leavesLaterWake) yield* forgetAbsorbedWake(nativeThreadId);
                if (drained.length === 0) {
                  if (turnInput.resume || context.nativeWakeStarted) return;
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  return;
                }
                // Replay the settling result last to avoid rebuffering later frames. A completed turn's result must not settle a newer running turn.
                const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
                const tailResult = drained[lastResultIndex];
                const newerTurnRunning =
                  tailResult?.type === "result" &&
                  !tailResult.is_error &&
                  terminalStatusFromResult(tailResult) === "completed" &&
                  drained
                    .slice(lastResultIndex + 1)
                    .some((entry) => isClaudeTurnStartMessage(entry));
                // The CLI can append empty task successes after a failure. Filter
                // those for replay without changing the raw-tail successor guard.
                const replayResultIndex = drained.findLastIndex(
                  (entry) =>
                    entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
                );
                const settlingResult = newerTurnRunning
                  ? undefined
                  : drained[replayResultIndex === -1 ? lastResultIndex : replayResultIndex];
                const opaqueReplayTombstones = taskIdSetForNativeThread(
                  yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
                  nativeThreadId,
                );
                const hasOpaqueTaskNotification = drained.some(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    opaqueReplayTombstones.has(entry.task_id),
                );
                for (const entry of drained) {
                  if (
                    !(yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages.includes(entry)
                  ) {
                    continue;
                  }
                  if (entry.type !== "result") {
                    yield* handleSdkMessage({ query: querySession.query, message: entry });
                  } else if (entry !== settlingResult) {
                    // Its turn is part of this run: keep its usage and release the notice it answered.
                    context.heldResult = entry;
                    absorbHeldResult(context);
                    yield* releaseHeldTurnNotifications(
                      nativeThreadId,
                      entry,
                      context.providerTurnId,
                    );
                  }
                  yield* Ref.update(wakeBuffers, (current) => {
                    const buffered = current.get(nativeThreadId);
                    if (buffered === undefined) return current;
                    const index = buffered.messages.indexOf(entry);
                    if (index === -1) return current;
                    const messages = [
                      ...buffered.messages.slice(0, index),
                      ...buffered.messages.slice(index + 1),
                    ];
                    const next = new Map(current);
                    if (messages.length === 0) next.delete(nativeThreadId);
                    else next.set(nativeThreadId, { ...buffered, messages });
                    return next;
                  });
                }
                if (settlingResult !== undefined) {
                  yield* handleSdkMessage({ query: querySession.query, message: settlingResult });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                  return;
                }
                const wakeStart = drained.findLast((entry) => isClaudeRootTurnFrame(entry));
                const wakeSource =
                  wakeStart === undefined ? undefined : bufferedWakeSources.get(wakeStart);
                if (
                  wakeAbsorbed ||
                  (!context.nativeWakeStarted &&
                    (hasOpaqueTaskNotification || (querySession.streamEnded && !turnInput.resume)))
                ) {
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                } else if (
                  context.nativeWakeStarted &&
                  !turnInput.resume &&
                  wakeSource !== undefined &&
                  wakeSource !== querySession.query
                ) {
                  // The query that wrote this partial reply is gone and never sends its result.
                  // Settle replayed subagents here so finalize sends no stopTask to this query.
                  for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
                    if (
                      subagent.task.status !== "running" ||
                      subagent.task.runId !== context.input.runId
                    ) {
                      continue;
                    }
                    yield* updateClaudeSubagentNode({
                      context,
                      taskId,
                      status: "cancelled",
                      processExited: true,
                      onlyIfRunningInRun: context.input.runId,
                    });
                  }
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "interrupted", completedAt });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                } else if (!context.nativeWakeStarted && !turnInput.resume) {
                  // The process that reported this work is gone. Its replacement can only report the
                  // loss, which it does as it starts.
                  const reporterIsGone = drained.every((entry) => {
                    const source = bufferedWakeSources.get(entry);
                    return source !== undefined && source !== querySession.query;
                  });
                  yield* Effect.sleep(
                    reporterIsGone ? "10 seconds" : CLAUDE_WAKE_TURN_START_DEADLINE,
                  ).pipe(
                    Effect.andThen(
                      sdkMessageLock.withPermits(1)(
                        Effect.gen(function* () {
                          if (
                            (yield* Ref.get(activeTurn)) !== context ||
                            (yield* Ref.get(queryContext)) !== querySession ||
                            querySession.stopping ||
                            context.nativeWakeStarted ||
                            (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                          )
                            return;
                          yield* Effect.logWarning(
                            "orchestration-v2.claude-wake-turn-never-opened",
                            {
                              providerTurnId: context.providerTurnId,
                              nativeThreadId: context.nativeThreadId,
                            },
                          );
                          const completedAt = yield* DateTime.now;
                          yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                        }),
                      ),
                    ),
                    Effect.forkIn(sessionScope),
                  );
                }
              }),
            );
            if (userMessage !== null) {
              yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  if ((yield* Ref.get(activeTurn)) === context) yield* offerUserMessage;
                }),
              );
            }
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.onError(() =>
                Ref.get(activeTurn).pipe(
                  Effect.flatMap((turn) =>
                    turn === null ? reportStartupPhase(undefined) : Effect.void,
                  ),
                ),
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CLAUDE_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const interruptTurn = Effect.fn("ClaudeAdapter.interruptTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterInterruptInput) {
            const existing = yield* Ref.get(queryContext);
            const currentTurn = yield* Ref.get(activeTurn);
            const requestedNativeThreadId =
              turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
            const nativeThreadId =
              requestedNativeThreadId === null
                ? null
                : resolveAdoptedNativeThreadId(requestedNativeThreadId);
            if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
              if (nativeThreadId === null) return;
              if (existing === null || existing.nativeThreadId !== nativeThreadId) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
                return;
              }
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              const current = yield* Ref.get(queryContext);
              if (current === null || current.query === existing.query) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
              }
              return;
            }
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            yield* Ref.update(interruptedTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            const isClosed = Deferred.isDone(existing.closed).pipe(
              Effect.map((closed) => closed || existing.streamEnded),
            );
            if (!(yield* isClosed)) {
              yield* existing.query.interrupt.pipe(
                Effect.timeoutOption("10 seconds"),
                // Teardown can close the CLI between the check and the write.
                Effect.catch((error) =>
                  isClosed.pipe(
                    Effect.flatMap((closed) => (closed ? Effect.void : Effect.fail(error))),
                  ),
                ),
              );
              yield* existing.query.close.pipe(Effect.ignore);
            }
            const closed = yield* Deferred.await(existing.closed).pipe(
              Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            );
            if (Option.isSome(closed)) {
              return;
            }
            // The turn stays open: the CLI may still be working, and the user decides
            // whether to Force stop it.
            yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
              providerSessionId: input.providerSessionId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
            return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: CLAUDE_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
              timeoutMs: CLAUDE_STOP_CONFIRM_TIMEOUT_MS,
            });
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterInterruptTimeoutError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        const steerTurn = Effect.fn("ClaudeAdapter.steerTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterSteerInput) {
            modelCatalog = yield* loadModelCatalog;
            const existing = yield* Ref.get(queryContext);
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            // A skill expands only from a `/name` block, which Claude Code holds for a turn of its own,
            // so a steer naming one would sit unread until this turn ends. Declining runs it next.
            if (hasClaudeSkillMention(turnInput.message.text)) {
              const skills = yield* userInvocableSkills(currentTurn.input.runtimePolicy.cwd);
              if (planClaudeSkillDispatch(turnInput.message.text, skills) !== undefined) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }
            }
            // Claude echoes this uuid once it accepts the steer.
            const steerUuid = yield* random.uuidV4().pipe(
              Effect.filterOrFail(isClaudePromptUuid),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Failed to allocate a Claude prompt uuid.",
                    payload: cause,
                  }),
              ),
            );
            const attachmentReservation = yield* reserveClaudeAttachmentBudget(
              nativeSession(existing.nativeThreadId).attachmentBudget ??
                exhaustedClaudeAttachmentBudget(),
              persistAttachmentBudget(existing.nativeThreadId),
            );
            yield* awaitSelectionApply;
            // A selection sent with the steer applies to the running turn when the live process can switch to it.
            const steerSelection =
              turnInput.modelSelection === undefined
                ? undefined
                : compileClaudeModelSelection(
                    turnInput.modelSelection,
                    yield* routedCatalogFor(existing),
                  );
            const liveSteerSelection =
              steerSelection !== undefined &&
              existing.selection.queryIdentity !== steerSelection.queryIdentity &&
              canApplyClaudeSelectionLive(existing.selection, steerSelection) &&
              (existing.selection.apiModelId === steerSelection.apiModelId ||
                existing.openedPermissionMode === currentTurn.queryPolicy.permissionMode)
                ? steerSelection
                : undefined;
            const promptText = applyClaudePromptEffortPrefix(
              turnInput.message.text,
              (
                liveSteerSelection ??
                compileClaudeModelSelection(
                  currentTurn.input.modelSelection,
                  currentTurn.modelCatalog,
                )
              ).promptEffort,
            );
            const prompt = yield* makeClaudeUserMessageWithAttachments({
              text: promptText,
              attachments: turnInput.message.attachments,
              // "now" can interrupt a reply or a tool that cannot move to the background.
              priority: "next",
              uuid: steerUuid,
              attachmentsDir,
              fileSystem,
              attachmentReservation,
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Path.Path, path),
            );
            // Claude holds slash-prefixed prompts for a separate turn even at "next" priority.
            // A second slash in the first word identifies a path, so send it literally.
            const steerMessage: SDKUserMessage = /^\/[^\s/]*\//u.test(promptText)
              ? { ...prompt, client_composed: true }
              : prompt;
            // Notes this turn's prompt or an earlier steer already carried are not sent again.
            const appContext = turnInput.appContext ?? [];
            const seenAppContext =
              currentTurn.appContextOffered ??
              nativeSession(existing.nativeThreadId).deliveredAppContext;
            const { message: userMessage, appContextOffered } = withClaudeAppContext(
              steerMessage,
              appContext,
              seenAppContext,
              attachmentReservation,
            );
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const appContextBefore = currentTurn.appContextOffered;
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              attachmentReservation.commit();
              if (appContextOffered !== undefined) {
                currentTurn.appContextOffered = appContextOffered;
              }
            };
            if (liveSteerSelection !== undefined) {
              yield* applySelectionLive(existing, liveSteerSelection);
            }
            const messageId = turnInput.message.messageId;
            const requeuedIfUnread = turnInput.requeuedIfUnread === true;
            // The turn can end while the message is prepared or the selection changes, and Claude
            // would run a steer sent after that as a turn nobody asked for. Check, register and send
            // in one scheduler step, so an ending turn never settles a steer Claude did not get.
            const send = Effect.gen(function* () {
              if (
                (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
                (yield* Ref.get(queryContext)) !== existing ||
                existing.streamEnded ||
                currentTurn.steersClosed
              ) {
                // Its item is still pending, so it becomes the next turn even after a restart.
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }
              // Register before offering: Claude can start the steer and end the turn before offer returns.
              currentTurn.steerUuids.add(steerUuid);
              currentTurn.pendingSteers.set(steerUuid, {
                messageId,
                text: turnInput.message.text,
                requeuedIfUnread,
                direct:
                  turnInput.message.scheduledTaskId === undefined &&
                  turnInput.message.createdBy === "user" &&
                  (turnInput.message.creationSource === "web" ||
                    turnInput.message.creationSource === "mobile"),
                liveQuery: existing,
                attachmentReservation,
                appContextOffered,
                appContextBefore,
              });
              yield* Ref.update(steeredTurns, (current) => {
                const next = new Set(current);
                next.add(turnInput.providerTurnId);
                return next;
              });
              yield* emitSteerStatus(currentTurn, messageId, "pending");
              yield* existing.query.offer(userMessage, commitOffer);
            }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY));
            yield* Effect.uninterruptibleMask((restore) =>
              restore(send).pipe(Effect.tap(() => Effect.sync(commitOffer))),
            ).pipe(
              Effect.onError(() =>
                currentTurn.pendingSteers.delete(steerUuid)
                  ? // A steer Claude did not take was not read; a person's steer shows the failure.
                    emitSteerStatus(
                      currentTurn,
                      messageId,
                      requeuedIfUnread ? "cancelled" : "completed",
                    )
                  : Effect.void,
              ),
            );
            yield* scheduleSteerBackgroundMoves(currentTurn, existing);
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          const existing = yield* Ref.get(queryContext);
          if (existing !== null) {
            // Marked first so a concurrent Stop skips or tolerates writes to the closing CLI;
            // the scope interrupts the stream fiber, so it may never mark its query closed.
            yield* Deferred.succeed(existing.closed, undefined);
            yield* existing.query.close.pipe(Effect.ignore);
          }
          yield* Effect.yieldNow;
          yield* queryRunner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });

        const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const existing = yield* Ref.get(queryContext);
          if (
            existing === null ||
            existing.nativeThreadId !== resolveAdoptedNativeThreadId(nativeThreadId)
          ) {
            return;
          }

          existing.stopping = true;
          yield* existing.query.close.pipe(Effect.ignore);
          const closed = yield* Deferred.await(existing.closed).pipe(
            Effect.timeoutOption("10 seconds"),
          );
          if (Option.isSome(closed)) {
            return;
          }

          yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
            providerSessionId: input.providerSessionId,
            nativeThreadId,
          });
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === existing.query ? [true, null] : [false, current],
          );
          if (ownedLiveQuery) {
            yield* finalizeActiveTurnAfterQueryExit(existing);
            yield* endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
          } else {
            yield* endSubagentsOfReplacedQuery(existing);
          }
          yield* Deferred.succeed(existing.closed, undefined);
        });
        yield* Effect.addFinalizer(() => closeSession());

        // Metadata-only transcripts cannot be resumed or recreated; fail resumeThread to trigger a fresh session and handoff.
        const claudeTranscriptState = Effect.fn("ClaudeAdapter.claudeTranscriptState")(function* (
          nativeThreadId: string,
        ) {
          const projectsDir = yield* claudeProjectsDir;
          // Any message in any transcript copy means Claude may still resume it.
          let found = false;
          let unreadable = false;
          const projects = directoryCandidateNames(
            yield* fileSystem.readDirectoryEntries(projectsDir).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed([]),
              ),
            ),
          );
          for (const group of claudeProjectsOwnFirst(projects, session.cwd)) {
            const transcripts = yield* Effect.filter(
              group.map((project) => path.join(projectsDir, project, `${nativeThreadId}.jsonl`)),
              (transcript) => fileSystem.exists(transcript).pipe(Effect.orElseSucceed(() => false)),
              { concurrency: CLAUDE_PROJECT_SCAN_CONCURRENCY },
            );
            for (const transcriptPath of transcripts) {
              const conversationLine = yield* fileSystem
                .stream(transcriptPath)
                .pipe(
                  Stream.decodeText,
                  Stream.splitLines,
                  Stream.filter(isClaudeConversationLine),
                  Stream.runHead,
                  Effect.option,
                );
              if (Option.isNone(conversationLine)) {
                unreadable = true;
                continue;
              }
              if (Option.isSome(conversationLine.value)) {
                return "conversation" as const;
              }
              found = true;
            }
          }
          return unreadable
            ? ("unreadable" as const)
            : found
              ? ("empty" as const)
              : ("missing" as const);
        });

        // Untraced: the run's event stream calls this once per provider event.
        const hasPendingBackgroundWorkForThread = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
          options?: { readonly includeSubagents?: boolean },
        ) {
          const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (requestedNativeThreadId === undefined || requestedNativeThreadId === null) {
            return false;
          }
          const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
          if (options?.includeSubagents) {
            const live = yield* Ref.get(queryContext);
            if (
              live?.nativeThreadId === nativeThreadId &&
              !live.stopping &&
              (yield* liveProcessRunsBackgroundWork(live))
            )
              return true;
          }
          if (heldTurnNotificationsByNativeThread.has(nativeThreadId)) return true;
          return (
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).size > 0
          );
        });

        // Long sessions reach hundreds of MB, so a transcript is streamed and never held whole.
        const readTranscript = Effect.fn("ClaudeAdapter.readTranscript")(function* (
          nativeThreadId: string,
          options?: ClaudeTranscriptReadOptions,
        ) {
          const transcriptPath = yield* locateClaudeTranscript(nativeThreadId);
          if (transcriptPath === undefined) return undefined;
          const reader = claudeTranscriptReader(options);
          yield* fileSystem
            .stream(transcriptPath)
            .pipe(Stream.runForEach((chunk) => Effect.sync(() => reader.push(chunk))));
          return { path: transcriptPath, ...reader.end() };
        });

        // Rewrites the copy through a sibling file, so a failure leaves the copy as it was.
        const detachCopyTasks = Effect.fn("ClaudeAdapter.detachCopyTasks")(function* (
          copyPath: string,
          sourceSessionId: string,
        ) {
          const nextPath = `${copyPath}.${yield* random.uuidV4()}.tmp`;
          let changed = false;
          let output: Array<Uint8Array> = [];
          const detach = (bytes: Uint8Array) => {
            const line = new TextDecoder().decode(bytes);
            const detached = detachClaudeCompactionTask(line, sourceSessionId);
            if (detached === line) return bytes;
            changed = true;
            return Buffer.from(detached);
          };
          const lines = claudeTranscriptLines((bytes) => output.push(detach(bytes), NEWLINE));
          const write = (file: FileSystem.File) =>
            Effect.suspend(() => {
              const bytes = Buffer.concat(output);
              output = [];
              return file.writeAll(bytes);
            });
          const { mode } = yield* fileSystem.stat(copyPath);
          yield* Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const file = yield* fileSystem.open(nextPath, { flag: "wx", mode: mode & 0o777 });
                yield* fileSystem.stream(copyPath).pipe(
                  Stream.runForEach((chunk) => {
                    lines.push(chunk);
                    return write(file);
                  }),
                );
                output.push(detach(lines.end()));
                yield* write(file);
              }),
            );
            if (changed) yield* fileSystem.rename(nextPath, copyPath);
          }).pipe(
            Effect.ensuring(fileSystem.remove(nextPath, { force: true }).pipe(Effect.ignore)),
          );
        });

        const transcriptDigest = (transcriptPath: string) =>
          fileSystem.stream(transcriptPath).pipe(
            Stream.runFold(
              () => NodeCrypto.createHash("sha256"),
              (hash, chunk) => hash.update(chunk),
            ),
            Effect.map((hash) => hash.digest("hex")),
          );

        // A background compaction moves the thread to a copy whose entries have new ids, so a
        // cursor recorded before it names the source's entry; find the copy of it.
        const resolveCopiedCursor: (
          nativeThreadId: string,
          cursor: string,
          visited?: ReadonlySet<string>,
        ) => Effect.Effect<string | undefined> = Effect.fn("ClaudeAdapter.resolveCopiedCursor")(
          function* (nativeThreadId: string, cursor: string, visited = new Set<string>()) {
            if (visited.has(nativeThreadId)) return undefined;
            const seen = new Set(visited).add(nativeThreadId);
            const transcript = yield* readTranscript(nativeThreadId);
            if (transcript === undefined) return undefined;
            const found = claudeCursorInTranscript(transcript.entries, cursor);
            if (found.uuid !== undefined) return found.uuid;
            for (const source of found.sources) {
              const sourceCursor = yield* resolveCopiedCursor(source, cursor, seen);
              const copy =
                sourceCursor === undefined
                  ? undefined
                  : claudeCopyOf(transcript.entries, source, sourceCursor);
              if (copy !== undefined) return copy;
            }
            return undefined;
          },
          Effect.orElseSucceed(() => undefined),
        );

        const discardPreparedCompaction = Effect.fn("ClaudeAdapter.discardPreparedCompaction")(
          function* (prepared: ProviderAdapter.ProviderAdapterPreparedCompaction) {
            if (prepared.nativeThreadId === prepared.sourceNativeThreadId) return;
            const copy = yield* readTranscript(prepared.nativeThreadId);
            if (!copy || !isUnusedClaudeCompaction(copy.entries, prepared.cutPoint)) return;
            yield* fileSystem.remove(copy.path);
            yield* fileSystem.remove(copy.path.replace(/\.jsonl$/, ""), {
              recursive: true,
              force: true,
            });
          },
          (effect, prepared) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-prepared-compaction-discard-failed", {
                  nativeThreadId: prepared.nativeThreadId,
                  cause,
                }),
              ),
            ),
        );

        const backgroundCompactionError = (detail: string, cause?: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail,
            ...(cause === undefined ? {} : { cause }),
          });

        // A child of the session's scope, so closing the session also ends a copy's process.
        const scopedInSession = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.flatMap(Scope.fork(sessionScope), (scope) => effect.pipe(Scope.use(scope)));

        // Runs /compact on a fork in its own process, opened like the live one.
        const compactCopy = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          threadId: ThreadId,
          copyNativeThreadId: string,
        ) {
          const {
            sessionId: _sessionId,
            resume: _resume,
            resumeSessionAt: _resumeSessionAt,
            canUseTool: _canUseTool,
            onUserDialog: _onUserDialog,
            supportedDialogKinds: _supportedDialogKinds,
            onElicitation: _onElicitation,
            hooks: _hooks,
            effort: _effort,
            ...shared
          } = live.options;
          const query = yield* Effect.acquireRelease(
            queryRunner.open({
              threadId,
              providerSessionId: input.providerSessionId,
              untracked: true,
              options: {
                ...shared,
                settings: {
                  ...(typeof shared.settings === "object" ? shared.settings : {}),
                  precomputeCompactionEnabled: false,
                },
                model: live.selection.apiModelId,
                ...(live.selection.effort === undefined
                  ? {}
                  : { effort: live.selection.effort as NonNullable<ClaudeQueryOptions["effort"]> }),
                promptSuggestions: false,
                resume: copyNativeThreadId,
              },
            }),
            (opened) => opened.close.pipe(Effect.ignore),
          );
          yield* query.offer(makeClaudeUserMessage({ text: "/compact" }));
          const initial = {
            compacted: false,
            afterTokenCount: undefined as number | undefined,
            tokensAtCut: undefined as number | undefined,
            boundary: false,
            notified: false,
            settled: false,
          };
          const result = yield* query.messages.pipe(
            Stream.scan(
              () => initial,
              (state, message) => {
                if (message.type === "result") {
                  const compacted = message.subtype === "success" && !message.is_error;
                  // A copy that inherits a background job first answers its task notification
                  // in a turn of its own; /compact runs only after that turn's result.
                  const notificationTurn = state.notified && !state.boundary && compacted;
                  return { ...state, compacted, notified: false, settled: !notificationTurn };
                }
                if (message.type === "system" && message.subtype === "task_notification") {
                  return { ...state, notified: true };
                }
                if (message.type === "system" && message.subtype === "compact_boundary") {
                  const count = (tokens: unknown) =>
                    typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
                      ? Math.round(tokens)
                      : undefined;
                  return {
                    ...state,
                    compacted: false,
                    boundary: true,
                    afterTokenCount: count(message.compact_metadata.post_tokens),
                    // The copy before /compact is the source at the cut.
                    tokensAtCut: count(message.compact_metadata.pre_tokens),
                  };
                }
                return state;
              },
            ),
            Stream.takeUntil((state) => state.settled),
            Stream.runLast,
          );
          const { compacted, afterTokenCount, tokensAtCut } = Option.getOrElse(
            result,
            () => initial,
          );
          return { compacted, afterTokenCount, tokensAtCut, exited: query.exited };
        }, scopedInSession);

        const prepareCompaction = Effect.fn("ClaudeAdapter.prepareCompaction")(
          function* (prepareInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly modelSelection: ModelSelection;
          }) {
            const { providerThread } = prepareInput;
            const sourceNativeThreadId = yield* getNativeThreadId(providerThread);
            const live = yield* Ref.get(queryContext);
            const threadId = providerThread.appThreadId;
            if (
              threadId === null ||
              providerThread.nativeConversationHeadRef !== null ||
              resolveAdoptedNativeThreadId(sourceNativeThreadId) !== sourceNativeThreadId ||
              live === null ||
              live.stopping ||
              live.nativeThreadId !== sourceNativeThreadId
            ) {
              return yield* backgroundCompactionError(
                "Claude is not running this session, so it cannot compact a copy of it",
              );
            }
            // The SDK cannot adopt a fork during a tool loop. Reserve early, but run /compact
            // only once the turn settles without compacting, using Claude's latest complete cut.
            const turn = live.lastTurn;
            if (
              turn === null ||
              !(yield* Deferred.await(turn.canPrepareCompaction).pipe(
                Effect.timeout(CLAUDE_BACKGROUND_COMPACTION_TIMEOUT),
              )) ||
              adoptedCompactions.has(sourceNativeThreadId) ||
              // The copy could not be applied while it runs, so do not pay for the summary.
              (yield* live.query.hasListeningServer) ||
              live.lastTurn !== turn ||
              live.stopping ||
              (yield* Ref.get(queryContext)) !== live
            ) {
              return null;
            }
            // The CLI can stay open across edits. Recheck the original settings before forking.
            const { contents } = yield* readSettingsSnapshot(
              live.settingsCwd,
              live.launchArgSettings,
            );
            const preference = [
              live.launchArgSettings,
              ...contents.map((raw) => Option.getOrUndefined(decodeClaudeCompactSettings(raw))),
            ].find((entry) => typeof entry?.precomputeCompactionEnabled === "boolean");
            if (preference?.precomputeCompactionEnabled === false) return null;
            const selection = compileClaudeModelSelection(
              prepareInput.modelSelection,
              yield* routedCatalogFor(live),
            );
            if (
              live.pendingSelection !== undefined ||
              live.selection.queryIdentity !== selection.queryIdentity
            ) {
              return yield* backgroundCompactionError(
                "Claude runs this session with another model selection than the thread's",
              );
            }
            const source = yield* readTranscript(sourceNativeThreadId, { live: true });
            const cutPoint =
              source === undefined ? undefined : claudeCompactionCutPoint(source.entries);
            if (cutPoint === undefined) return null;
            const prepared = yield* Effect.acquireRelease(
              queryRunner
                .forkSession({
                  sessionId: sourceNativeThreadId,
                  options: { upToMessageId: cutPoint, title: CLAUDE_COMPACTION_TITLE },
                  environment: adapterOptions.environment,
                  threadId,
                  providerSessionId: input.providerSessionId,
                })
                .pipe(
                  Effect.map((forked) => ({
                    nativeThreadId: forked.sessionId,
                    sourceNativeThreadId,
                    cutPoint,
                  })),
                ),
              (copy, exit) =>
                Exit.isFailure(exit) ? discardPreparedCompaction(copy) : Effect.void,
            );
            if (prepared.nativeThreadId === sourceNativeThreadId) return null;
            if (source?.backgroundTasks) {
              const copy = yield* readTranscript(prepared.nativeThreadId);
              if (!copy || !isUnusedClaudeCompaction(copy.entries)) {
                return yield* backgroundCompactionError(
                  "Claude could not detach background tasks from the copy",
                );
              }
              yield* detachCopyTasks(copy.path, sourceNativeThreadId);
            }
            const compaction = yield* compactCopy(live, threadId, prepared.nativeThreadId).pipe(
              Effect.timeout(CLAUDE_BACKGROUND_COMPACTION_TIMEOUT),
            );
            if (!compaction.compacted) {
              return yield* backgroundCompactionError("Claude did not compact the copy");
            }
            // Closing the SDK stream can return while the CLI is still writing the summary.
            if (compaction.exited !== undefined)
              yield* compaction.exited.pipe(Effect.timeout("10 seconds"));
            // Without its size the copy cannot be shown to fit once the tail is added.
            if (compaction.afterTokenCount === undefined || compaction.tokensAtCut === undefined) {
              return yield* backgroundCompactionError("Claude did not report the copy's size");
            }
            return {
              ...prepared,
              afterTokenCount: compaction.afterTokenCount,
              tokensAtCut: compaction.tokensAtCut,
            };
          },
          (effect) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isProviderAdapterProtocolError(cause)
                  ? cause
                  : backgroundCompactionError(
                      "Claude could not compact a copy of the session",
                      cause,
                    ),
              ),
            ),
        );

        const applyPreparedCompaction = Effect.fn("ClaudeAdapter.applyPreparedCompaction")(
          function* (applyInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
          }) {
            const { providerThread, prepared } = applyInput;
            const sourceRef = providerThread.nativeThreadRef;
            const source = sourceRef?.nativeId;
            if (
              sourceRef === null ||
              source == null ||
              source !== prepared.sourceNativeThreadId ||
              providerThread.nativeConversationHeadRef !== null ||
              resolveAdoptedNativeThreadId(source) !== source
            ) {
              return null;
            }
            // Closing the source drops what its process still owes the agent, such as an idle
            // task outcome waiting for its wake turn.
            const sourceBusy = Effect.gen(function* () {
              return (
                (yield* Ref.get(activeTurn)) !== null ||
                scheduledWakeupsByNativeThread.has(source) ||
                sessionCronsByNativeThread.has(source) ||
                ((yield* Ref.get(wakeBuffers)).get(source)?.messages.length ?? 0) > 0 ||
                (yield* owedWakeTasksForNativeThread(source)).length > 0 ||
                (yield* hasPendingBackgroundWorkForThread(providerThread, {
                  includeSubagents: true,
                }))
              );
            });
            if (yield* sourceBusy) return null;
            const copyTranscript = yield* readTranscript(prepared.nativeThreadId, { digest: true });
            const copyEntries = copyTranscript?.entries;
            if (
              copyTranscript === undefined ||
              copyEntries === undefined ||
              !isUnusedClaudeCompaction(copyEntries)
            )
              return null;
            const readSource = (live: boolean) =>
              readTranscript(source, { live, keepAfter: prepared.cutPoint });
            const planTail = (
              sourceEntries: ReadonlyArray<object> | undefined,
              sourceLive = false,
            ) =>
              claudePreparedCompactionTail({
                source: sourceEntries,
                settledCursor: sourceLive
                  ? null
                  : settledTurnByNativeThread.get(source)?.nativeMessageCursor,
                copy: copyEntries,
                sourceSessionId: source,
                copySessionId: prepared.nativeThreadId,
                cutPoint: prepared.cutPoint,
              });
            const openSource = yield* readSource(true);
            if (openSource === undefined || planTail(openSource.entries, true) === undefined) {
              return null;
            }
            // Claude can still be writing the turn's last entries; only an exited process is done.
            const sourceProcess = yield* Ref.get(queryContext);
            if (
              sourceProcess?.nativeThreadId === source &&
              (yield* sourceProcess.query.hasListeningServer)
            ) {
              return null;
            }
            if (yield* sourceBusy) return null;
            yield* closeLiveQueryForNativeThread(source);
            if (
              sourceProcess?.nativeThreadId === source &&
              sourceProcess.query.exited !== undefined &&
              Option.isNone(
                yield* sourceProcess.query.exited.pipe(Effect.timeoutOption("10 seconds")),
              )
            ) {
              return null;
            }
            const sourceTranscript = yield* readSource(false);
            if (sourceTranscript === undefined) return null;
            const tail = planTail(sourceTranscript.entries);
            if (tail === undefined) return null;
            const uuids = yield* Effect.forEach(Array.from({ length: tail.size }), () =>
              random.uuidV4(),
            );
            let nextUuid = 0;
            const lines = tail.lines(() => uuids[nextUuid++]!);
            if ((yield* transcriptDigest(copyTranscript.path)) !== copyTranscript.digest)
              return null;
            if (lines.length > 0) {
              yield* fileSystem.writeFileString(
                copyTranscript.path,
                `${copyTranscript.endsWithNewline ? "" : "\n"}${lines.join("\n")}\n`,
                { flag: "a" },
              );
            }
            yield* Ref.update(openedNativeThreads, (current) =>
              new Set(current).add(prepared.nativeThreadId),
            );
            nativeSession(prepared.nativeThreadId).deliveredAppContext = new Map();
            adoptedCompactions.set(prepared.nativeThreadId, {});
            // The next turn must rename the fork to the thread title.
            const {
              claudeDeliveredAppContext: _delivered,
              title: _title,
              ...nativeMetadata
            } = providerThread.nativeMetadata ?? {};
            return {
              ...providerThread,
              nativeThreadRef: { ...sourceRef, nativeId: prepared.nativeThreadId },
              nativeMetadata:
                tail.retained !== undefined
                  ? {
                      ...nativeMetadata,
                      claudeAttachmentBudget: claudeRetainedBudget(tail.retained),
                    }
                  : providerThread.nativeMetadata === null
                    ? null
                    : nativeMetadata,
              updatedAt: yield* DateTime.now,
            } satisfies OrchestrationV2ProviderThread;
          },
          (effect, applyInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Could not move Claude provider thread ${applyInput.providerThread.id} to its compacted copy`,
                    cause,
                  }),
              ),
            ),
        );

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            return sessionEvents.providerSession;
          },
          get desktopHandoff() {
            return desktopHandoff;
          },
          getModelContextWindow: (selection) => claudeContextWindow(selection) ?? undefined,
          events: sessionEvents.events,
          backgroundTasksEndWithProcess: true,
          // Finished background work owes Claude a wake. From waking up to its first answer, only the
          // turn it asked for shows that Claude works.
          releaseOnNetworkChange: Effect.gen(function* () {
            const live = yield* Ref.get(queryContext);
            if (live?.lastTurn?.owesSubagentWake) return false;
            if (live && (yield* owedWakeTasksForNativeThread(live.nativeThreadId)).length > 0)
              return false;
            const requested = yield* Ref.get(requestedContinuations);
            return Array.from(requested.values()).every(({ retired }) => retired !== null);
          }),
          hasPendingBackgroundWork: Effect.gen(function* () {
            // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
            if (
              scheduledWakeupsByNativeThread.size > 0 ||
              sessionCronsByNativeThread.size > 0 ||
              heldTurnNotificationsByNativeThread.size > 0
            ) {
              return true;
            }
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              if (roster.size > 0) {
                return true;
              }
            }
            for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            const buffers = yield* Ref.get(wakeBuffers);
            for (const entry of buffers.values()) {
              if (
                entry.messages.some(
                  (message) =>
                    message.type === "user" ||
                    message.type === "assistant" ||
                    message.type === "result",
                )
              ) {
                return true;
              }
            }
            return false;
          }),
          hasPendingBackgroundWorkForThread,
          owesBackgroundWake: Effect.fnUntraced(function* (providerThread) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId == null) return false;
            const owed = yield* owedWakeTasksForNativeThread(
              resolveAdoptedNativeThreadId(nativeThreadId),
            );
            return owed.length > 0;
          }),
          ensureThread: Effect.fn("ClaudeAdapter.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = yield* queryRunner.allocateSessionId;
              if (threadInput.title !== undefined) {
                nativeSession(nativeThreadId).appliedTitle = threadInput.title;
              }
              const providerThread = makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId,
                ...(threadInput.title !== undefined
                  ? { nativeMetadata: { title: normalizeClaudeSessionTitle(threadInput.title) } }
                  : {}),
                now: createdAt,
              });
              yield* rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CLAUDE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("ClaudeAdapter.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly importedNativeSession?: boolean;
            }) {
              const nativeThreadId = threadInput.providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId !== undefined && nativeThreadId !== null) {
                const recordedTitle = threadInput.providerThread.nativeMetadata?.title;
                if (recordedTitle !== undefined && recordedTitle !== null) {
                  nativeSession(nativeThreadId).appliedTitle = recordedTitle;
                }
              }
              if (
                nativeThreadId !== undefined &&
                nativeThreadId !== null &&
                // A live process holds the conversation even before saving it.
                (yield* Ref.get(queryContext))?.nativeThreadId !== nativeThreadId
              ) {
                if (missingNativeThreads.has(nativeThreadId)) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude Code has no conversation ${nativeThreadId} to resume.`,
                  });
                }
                // An unreadable transcript leaves the resume to the CLI.
                const transcript = yield* claudeTranscriptState(nativeThreadId).pipe(
                  Effect.orElseSucceed(() => "unreadable" as const),
                );
                // This home (CLAUDE_CONFIG_DIR) has no such conversation, e.g. after a move to
                // another instance; failing hands the thread's history to a fresh session.
                if (
                  transcript === "empty" ||
                  transcript === "missing" ||
                  (transcript === "unreadable" && threadInput.importedNativeSession === true)
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
                  });
                }
                // A session imported from the terminal has history but no Liverary
                // provider turns; opening it with sessionId fails "already in use".
                if (transcript === "conversation") {
                  yield* Ref.update(openedNativeThreads, (current) =>
                    current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
                  );
                }
              }
              const updatedAt = yield* DateTime.now;
              const appliedTitle =
                nativeThreadId !== undefined && nativeThreadId !== null
                  ? nativeSession(nativeThreadId).appliedTitle
                  : undefined;
              const providerThread: OrchestrationV2ProviderThread = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                ...(appliedTitle !== undefined
                  ? {
                      nativeMetadata: {
                        ...threadInput.providerThread.nativeMetadata,
                        title: normalizeClaudeSessionTitle(appliedTitle),
                      },
                    }
                  : {}),
                updatedAt,
              };
              yield* rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn,
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          compactionRequiresUnpinnedHead: true,
          prepareCompaction,
          applyPreparedCompaction,
          discardPreparedCompaction,
          compactionThreshold: (nativeThreadId: string) =>
            backgroundCompactionEnabled.pipe(
              Effect.map((enabled) =>
                enabled ? autoCompactThresholds.get(nativeThreadId) : undefined,
              ),
            ),
          reportsSteerAcceptance: true,
          steerTurn,
          mcpApps: {
            listTools: Effect.fn("ClaudeAdapter.listMcpTools")(function* ({
              providerThread,
              server,
            }) {
              const { liveQuery, statuses } = yield* mcpAppServerStatuses(providerThread, server);
              const status = statuses.find((candidate) => candidate.name === server);
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.orElseSucceed(() => null),
              );
              const rulesMayCover =
                rules === null
                  ? () => true
                  : claudeRulesMayCoverMcpTool({
                      rules,
                      behaviors: ["ask", "deny"],
                      statuses,
                      server,
                    });
              return (status?.tools ?? []).map((tool) => claudeMcpToolForApps(tool, rulesMayCover));
            }),
            callTool: Effect.fn("ClaudeAdapter.callMcpTool")(function* (call) {
              const { liveQuery, statuses } = yield* mcpAppServerStatuses(
                call.providerThread,
                call.server,
              );
              const tool = claudeMcpToolName(call.server, call.tool);
              const sameName = (
                statuses.find((status) => status.name === call.server)?.tools ?? []
              ).filter((candidate) => claudeMcpToolName(call.server, candidate.name) === tool);
              // `refresh.weather` and `refresh_weather` reach Claude as one name, so the checked tool may not be the one run.
              if (sameName.length > 1) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Another tool on this MCP server has the same Claude tool name.",
                });
              }
              // mcp_call skips Claude's permission check, so its deny rules are applied here.
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CLAUDE_PROVIDER,
                      detail: `Claude's permission rules could not be read, so ${tool} was not called.`,
                      cause,
                    }),
                ),
              );
              const denied = claudeRulesMayCoverMcpTool({
                rules,
                behaviors: ["deny"],
                statuses,
                server: call.server,
              });
              if (denied(call.tool)) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `A Claude deny rule may cover ${tool}, so it was not called.`,
                });
              }
              return claudeMcpCallToolResult(
                yield* liveQuery.query
                  .callMcpTool({
                    tool,
                    arguments: call.arguments,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: CLAUDE_PROVIDER,
                          detail: "Claude MCP tool call failed.",
                          cause,
                        }),
                    ),
                  ),
              );
            }),
            readResource: Effect.fn("ClaudeAdapter.readMcpResource")(function* (read) {
              const { liveQuery } = yield* mcpAppServerStatuses(read.providerThread, read.server);
              return yield* liveQuery.query
                .readMcpResource({ server: read.server, uri: read.uri })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Claude MCP resource read failed.",
                        cause,
                      }),
                  ),
                );
            }),
          },
          applyModelSelection: Effect.fn("ClaudeAdapter.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            yield* awaitSelectionApply;
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return;
            const selection = compileClaudeModelSelection(
              modelSelection,
              yield* routedCatalogFor(live),
            );
            if (
              live.selection.queryIdentity === selection.queryIdentity ||
              !canApplyClaudeSelectionLive(live.selection, selection)
            ) {
              live.pendingSelection = undefined;
              return;
            }
            // A model change waits for the running turn to settle, so its run keeps one model.
            if (live.selection.apiModelId !== selection.apiModelId) {
              live.pendingSelection =
                live.openedPermissionMode === live.queryPolicy.permissionMode
                  ? selection
                  : undefined;
              return;
            }
            // A failed update clears the live identity, so the next turn applies the selection again.
            yield* applySelectionLive(live, selection).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
              ),
            );
          }),
          applyThreadTitle: Effect.fn("ClaudeAdapter.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return;
            yield* applySessionTitle(live.query, live.nativeThreadId, title);
          }),
          mcpSignIn: {
            start: Effect.fn("ClaudeAdapter.mcpSignIn.start")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* liveQueryForThread(providerThread);
              const authorizationUrl = yield* liveQuery.query.mcpAuthenticate(server).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line liverary/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Claude couldn't start the sign-in to ${server}.`,
                    }),
                ),
              );
              return { authorizationUrl };
            }),
            reconnect: Effect.fn("ClaudeAdapter.mcpSignIn.reconnect")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* liveQueryForThread(providerThread);
              yield* liveQuery.query.reconnectMcpServer(server).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line liverary/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    }),
                ),
              );
            }),
            complete: Effect.fn("ClaudeAdapter.mcpSignIn.complete")(function* ({
              providerThread,
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const liveQuery = yield* liveQueryForThread(providerThread);
              const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
                Effect.mapError(() => fail(`Claude couldn't finish the sign-in to ${server}.`)),
              );
              // A browser on this machine may already have finished it on Claude's own page.
              if (statuses.find((status) => status.name === server)?.status === "connected") {
                stalledMcpServers.delete(startupKey(liveQuery.options, liveQuery.program, server));
                return;
              }
              const pasted = yield* Effect.try({
                try: () => pastedUrl(callbackUrl).toString(),
                catch: () =>
                  fail("That isn't an address. Paste the whole address from your browser."),
              });
              yield* liveQuery.query
                .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      "Claude didn't accept that address. Paste the address your browser went to after you approved, or start again.",
                    ),
                  ),
                );
              // The CLI reconnects after its own callback page, but not after a pasted address.
              yield* liveQuery.query
                .reconnectMcpServer(server)
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    ),
                  ),
                );
            }),
          },
          stopTask: Effect.fn("ClaudeAdapter.stopTask")(function* ({ providerThread, taskId }) {
            const liveQuery = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
            if (
              liveQuery === undefined ||
              task === undefined ||
              task.task.threadId !== providerThread.appThreadId ||
              task.task.workflow === undefined ||
              task.task.status !== "running" ||
              liveQuery.subagentsFromEarlierProcesses.has(task)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "No running workflow task belongs to this provider thread",
              });
            }
            const stop = workflowStops.get(taskId) ?? {
              requestedAt: DateTime.toEpochMillis(yield* DateTime.now),
              failedBefore: failedClaudeWorkflowAttempts(task.task.workflow),
              accepted: false,
            };
            workflowStops.set(taskId, stop);
            yield* liveQuery.query.stopTask(taskId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Workflow stop request failed",
                    cause,
                  }),
              ),
              Effect.onError(() =>
                Effect.sync(() => {
                  // A reopened task may hold a later Stop by now; this rejection is not about that one.
                  if (!stop.accepted && workflowStops.get(taskId) === stop) {
                    workflowStops.delete(taskId);
                  }
                }),
              ),
            );
            stop.accepted = true;
          }),
          awaitBackgroundTasks: Effect.fn("ClaudeAdapter.awaitBackgroundTasks")(
            function* ({ providerThread, taskIds, awaited, needsUserAction }) {
              const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
              if (requestedNativeThreadId == null) return { matched: [] };
              const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
              const roster = rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              );
              const matched = [...new Set(taskIds)].filter((taskId) => roster.has(taskId));
              if (matched.length === 0) {
                const listed = yield* Ref.get(listedBackgroundTaskIds);
                if (taskIds.some((taskId) => listed.has(taskId))) {
                  return { matched, unmatchedKind: "finished" as const };
                }
                // A full history has dropped ids, so an absent one may still have been listed.
                return listed.size < LISTED_BACKGROUND_TASK_IDS_MAX
                  ? { matched, unmatchedKind: "never_listed" as const }
                  : { matched };
              }
              if (awaited) {
                yield* addTaskIdsToNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* clearTaskIdFromNativeThreadSet(
                    awaitedBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              if (awaited && needsUserAction === true) {
                yield* addTaskIdsToNativeThreadSet(
                  userActionBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* clearTaskIdFromNativeThreadSet(
                    userActionBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              const active = yield* Ref.get(activeTurn);
              yield* emitRosterUpdate(
                nativeThreadId,
                active?.nativeThreadId === nativeThreadId ? active : null,
              );
              if (!awaited) return { matched };
              // Marked above like any other, so a wait that needs the user shows once the main run ends.
              // But these tasks stop when their subagent ends its turn, so they cannot wake it.
              const wakes = matched.filter((taskId) => {
                const owner = roster.get(taskId)?.parentTaskId;
                return owner === undefined || !foregroundLaunchedSubagentTaskIds.has(owner);
              });
              return wakes.length > 0
                ? { matched: wakes }
                : { matched: wakes, unmatchedKind: "foreground_subagent" as const };
            },
            (effect) => sdkMessageLock.withPermits(1)(effect),
          ),
          interruptTurn,
          stopSubagent: Effect.fn("ClaudeAdapter.stopSubagent")(function* (input) {
            const existing = yield* Ref.get(queryContext);
            const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
            const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (subagent?.task.threadId !== input.providerThread.appThreadId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no known owning task to confirm its outcome.",
              });
            }
            if (
              input.requestedAt !== undefined &&
              subagent.task.startedAt !== null &&
              DateTime.toEpochMillis(subagent.task.startedAt) >
                DateTime.toEpochMillis(input.requestedAt)
            )
              return;
            const confirmed = subagent.confirmedOutcome;
            if (confirmed !== undefined) return confirmed;
            if (
              existing === null ||
              nativeThreadId == null ||
              existing.nativeThreadId !== resolveAdoptedNativeThreadId(nativeThreadId) ||
              existing.subagentsFromEarlierProcesses.has(subagent)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no live owning query with task stopping support.",
              });
            }
            const outcome =
              subagentStopOutcomes.get(input.nativeTaskId) ??
              (yield* Deferred.make<ProviderAdapter.ProviderAdapterSubagentOutcome>());
            subagentStopOutcomes.set(input.nativeTaskId, outcome);
            const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (
              recorded?.task.startedAt === subagent.task.startedAt &&
              recorded.confirmedOutcome !== undefined
            ) {
              if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                subagentStopOutcomes.delete(input.nativeTaskId);
              return recorded.confirmedOutcome;
            }
            const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
              Effect.andThen(Deferred.await(outcome)),
              Effect.timeout("2 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude subagent Stop was not confirmed by a native outcome.",
                    cause,
                  }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                    subagentStopOutcomes.delete(input.nativeTaskId);
                }),
              ),
            );
            const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            return current?.task.startedAt === subagent.task.startedAt
              ? confirmedOutcome
              : undefined;
          }),
          respondToRuntimeRequest: runtimeRequests.respondToRuntimeRequest,
          readThreadSnapshot: (snapshotInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause: "Claude V2 adapter does not implement snapshots.",
              }),
            ),
          rollbackThread: Effect.fn("ClaudeAdapter.rollbackThread")(
            function* (rollbackInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              // The rewound history may no longer hold the turns that carried app notes.
              nativeSession(resolveAdoptedNativeThreadId(nativeThreadId)).deliveredAppContext =
                new Map();
              const now = yield* DateTime.now;
              const recordedCursor = yield* resolveClaudeRollbackResumeSessionAt(rollbackInput);
              const resumeSessionAt =
                recordedCursor === null
                  ? null
                  : ((yield* resolveCopiedCursor(nativeThreadId, recordedCursor)) ??
                    recordedCursor);
              // A turn rollback without a cursor has nothing native to remove.
              if (rollbackInput.target.type === "thread_start" || resumeSessionAt !== null) {
                yield* undoRemovedAutoMemoryWrites({
                  nativeThreadId,
                  providerThread: rollbackInput.providerThread,
                  cursorUuid: resumeSessionAt,
                });
              }

              if (rollbackInput.target.type === "thread_start" && resumeSessionAt === null) {
                const resetNativeThreadId = yield* queryRunner.allocateSessionId;
                return {
                  providerThread: {
                    ...makeProviderThread({
                      idAllocator,
                      providerInstanceId: adapterOptions.instanceId,
                      appThreadId: rollbackInput.providerThread.appThreadId,
                      ...(rollbackInput.providerThread.ownerNodeId === null
                        ? {}
                        : { ownerNodeId: rollbackInput.providerThread.ownerNodeId }),
                      providerSessionId: input.providerSessionId,
                      nativeThreadId: resetNativeThreadId,
                      ...(rollbackInput.providerThread.forkedFrom === null
                        ? {}
                        : { forkedFrom: rollbackInput.providerThread.forkedFrom }),
                      now,
                    }),
                    handoffIds: rollbackInput.providerThread.handoffIds,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              const { claudeDeliveredAppContext: _delivered, ...nativeMetadata } =
                rollbackInput.providerThread.nativeMetadata ?? {};
              return {
                providerThread: {
                  ...rollbackInput.providerThread,
                  ...(rollbackInput.providerThread.nativeMetadata === null
                    ? {}
                    : { nativeMetadata }),
                  providerSessionId: input.providerSessionId,
                  nativeConversationHeadRef:
                    resumeSessionAt === null
                      ? null
                      : {
                          driver: CLAUDE_PROVIDER,
                          nativeId: resumeSessionAt,
                          strength: "weak" as const,
                        },
                  status: "idle" as const,
                  lastRunOrdinal: rollbackInput.target.appRunOrdinal,
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRollbackThreadError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                        driver: CLAUDE_PROVIDER,
                        providerThreadId: rollbackInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          forkThread: Effect.fn("ClaudeAdapter.forkThread")(
            function* (forkInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const sourceNativeThreadId = yield* getNativeThreadId(forkInput.sourceProviderThread);
              yield* closeLiveQueryForNativeThread(sourceNativeThreadId);
              const recordedCursor = yield* resolveClaudeForkUpToMessageId(forkInput);
              const upToMessageId =
                recordedCursor === undefined
                  ? undefined
                  : ((yield* resolveCopiedCursor(sourceNativeThreadId, recordedCursor)) ??
                    recordedCursor);
              // A moved project still has its transcript under the original cwd.
              // Let the SDK find the session by ID within this Claude home.
              const forkOptions: ForkSessionOptions =
                upToMessageId === undefined ? {} : { upToMessageId };
              const forked = yield* queryRunner.forkSession({
                sessionId: sourceNativeThreadId,
                options: forkOptions,
                environment: adapterOptions.environment,
                threadId: forkInput.targetThreadId,
                providerSessionId: input.providerSessionId,
              });
              yield* Ref.update(openedNativeThreads, (current) => {
                const updated = new Set(current);
                updated.add(forked.sessionId);
                return updated;
              });
              const now = yield* DateTime.now;
              // Native forks retain document/image history. Inherit full current
              // usage even at an earlier fork point; this is conservative.
              const claudeAttachmentBudget =
                forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                nativeThreadId: forked.sessionId,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                ...(forked.headMessageId === undefined && claudeAttachmentBudget === undefined
                  ? {}
                  : {
                      nativeMetadata: {
                        ...(forked.headMessageId === undefined
                          ? {}
                          : { forkHeadMessageId: forked.headMessageId }),
                        ...(claudeAttachmentBudget === undefined ? {} : { claudeAttachmentBudget }),
                      },
                    }),
                now,
              });
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };

        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export const createClaudeAdapter = Effect.fn("ClaudeAdapterDriver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterOptions,
      | "scopedLimitNames"
      | "onUsageLimits"
      | "onSessionInit"
      | "modelCatalog"
      | "routeModelCatalog"
      | "taskOutputRoot"
    > = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const baseEnvironment = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      hostEnvironment,
    );
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const home = yield* HostProcess.HomeDirectory;
    const binaryPath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, home),
      claudeEnvironment,
    );
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const ptyAdapter = yield* PtyAdapter.PtyAdapter;
    const script = isClaudeScript(binaryPath);
    const platform = yield* HostProcess.Platform;
    const supportsDesktop =
      platform === "darwin" ||
      (platform === "win32" && (yield* HostProcess.Architecture) === "x64");
    const executable = script ? yield* HostProcess.ExecutablePath : binaryPath;
    const run = (args: string[], cwd: string) =>
      spawnAndCollect(
        executable,
        ChildProcess.make(executable, script ? [binaryPath, ...args] : args, {
          cwd,
          env: script ? { ...claudeEnvironment, ELECTRON_RUN_AS_NODE: "1" } : claudeEnvironment,
          stdin: "ignore",
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.timeout("10 seconds"),
      );
    const eligibleProfile = (nativeId: string) =>
      canAdoptClaudeDesktopSession(nativeId, claudeEnvironment.CLAUDE_CONFIG_DIR).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    const prepareDesktopHandoff = Effect.fn("ClaudeAdapter.prepareDesktopHandoff")(
      function* (nativeId: string, cwd: string) {
        if (!(yield* eligibleProfile(nativeId))) return undefined;
        const help = yield* run(["--help"], cwd);
        if (help.code !== 0 || !/^\s*--desktop\b/m.test(help.stdout)) return undefined;
        const auth = yield* run(["auth", "status"], cwd);
        if (auth.code !== 0 || !isSignedInClaudeDesktopAccount(auth.stdout)) return undefined;
        return Effect.gen(function* () {
          if (!(yield* eligibleProfile(nativeId))) return;
          const trusted = yield* hasClaudeDesktopHandoffTrust(
            nativeId,
            cwd,
            claudeEnvironment.CLAUDE_CONFIG_DIR,
          ).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          const manualResume = { nativeSessionId: nativeId, cwd };
          if (!trusted) return manualResume;
          const args = ["--desktop", "--resume", nativeId];
          const opened = yield* runClaudeDesktopCommand({
            executable,
            args: script ? [binaryPath, ...args] : args,
            cwd,
            environment: script
              ? { ...claudeEnvironment, ELECTRON_RUN_AS_NODE: "1" }
              : claudeEnvironment,
          }).pipe(
            Effect.provideService(PtyAdapter.PtyAdapter, ptyAdapter),
            Effect.orElseSucceed(() => false),
          );
          if (!opened) {
            yield* Effect.logWarning("Claude Desktop handoff command failed");
            if (yield* eligibleProfile(nativeId)) return manualResume;
          }
        });
      },
      Effect.orElseSucceed(() => undefined),
    );
    return yield* makeClaudeAdapter({
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: claudeEnvironment,
      attachmentsDir: serverConfig.attachmentsDir,
      ...(supportsDesktop &&
      serverConfig.mode === "desktop" &&
      instanceId === "claudeAgent" &&
      path.resolve(serverConfig.baseDir) === path.join(home, ".liverary") &&
      (yield* resolveClaudeHomePath(config, claudeEnvironment)) === path.join(home, ".claude")
        ? { prepareDesktopHandoff }
        : {}),
      ...(supportsDesktop &&
      (yield* resolveClaudeHomePath(config, claudeEnvironment)) === path.join(home, ".claude")
        ? {
            desktopSessionRunning: (nativeId: string) =>
              isClaudeDesktopSessionRunning(nativeId, path.join(home, ".claude"), {
                isAlive: isProcessAlive,
                startedAtMs: (pid) =>
                  processStartedAtMs(pid, platform).pipe(
                    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                  ),
              }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
          }
        : {}),
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner,
      continuationRequests,
      installationGate,
      ...hooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);

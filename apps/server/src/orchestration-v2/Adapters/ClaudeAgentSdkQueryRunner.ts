import { isClaudeScript } from "./claudeProcess.ts";
import { makeProviderFailure } from "@liverary/provider-core/server/failure";
import * as ServerSettings from "../../serverSettings.ts";
import * as ServerConfig from "../../config.ts";
import { prepareClaudeStdio } from "./ClaudeStdio.ts";
import * as McpGateway from "../../mcp/McpGateway.ts";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- This synchronous Node callback uses the native crypto API.
import * as NodeCrypto from "node:crypto";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import { createScopeStopper } from "@liverary/shared/AgentScope";
import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { SpawnedProcess as ClaudeSpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { SpawnOptions as ClaudeSpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Settings as ClaudeSdkSettings } from "@anthropic-ai/claude-agent-sdk";
import { type ClaudeFlagSettings, CLAUDE_LIVERARY_MCP_SERVER } from "./ClaudeAdapterSupport.ts";
import {
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerError,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryOptions,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
  type ClaudeQueryRunnerLayerEnv,
} from "./ClaudeAdapterSupport.ts";
import { field, text } from "../unknownField.ts";
import { claudeTaskListId } from "./claudeTasks.ts";
import {
  type ForkSessionOptions,
  getSubagentMessages,
  query,
  type PermissionMode,
  type Query as ClaudeQuery,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@liverary/shared/HostProcess";
import { type OrchestrationV2ProviderSession, type ThreadId } from "@liverary/contracts";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";

import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";

import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { runClaudeHistoryOperation } from "../../provider/ClaudeHistory.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "@liverary/provider-core/server/ProviderEventLoggers";
import { providerProcessExitGuidance } from "@liverary/provider-core/server/failure";
import { CLAUDE_PROVIDER } from "./ClaudeAdapterSupport.ts";
import {
  makeClaudeProcessLauncher,
  spawnClaudeProcessGroup,
  CLAUDE_CLI_MARKER_ENV,
  CLAUDE_STDERR_TAIL_LENGTH,
  CLAUDE_STDERR_DRAIN_TIMEOUT,
} from "./claudeProcess.ts";

const CLAUDE_AGENT_SDK_QUERY_PROTOCOL = "claude-agent-sdk.query" as const;
// The SDK has no control-request deadline; the CLI waits up to 30 s per MCP server.
const CLAUDE_MCP_REGISTRATION_TIMEOUT = "90 seconds";
const CLAUDE_BOOT_TIMEOUT = "5 minutes";
// Claude Code's refusal of bypassPermissions as root, which it explains only on stderr.
const CLAUDE_ROOT_REFUSAL =
  "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
// Claude Code's answer to a --resume whose session store is gone, as a result error and on stderr.
const CLAUDE_CONVERSATION_NOT_FOUND = "No conversation found with session ID:";

export class ClaudeCodeRootRefusalError extends Schema.TaggedError<
  ClaudeCodeRootRefusalError,
  { readonly brand: unique symbol }
>()("ClaudeCodeRootRefusalError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Claude Code exited before it started: ${CLAUDE_ROOT_REFUSAL}`;
  }
}

export class ClaudeConversationNotFoundError extends Schema.TaggedError<
  ClaudeConversationNotFoundError,
  { readonly brand: unique symbol }
>()("ClaudeConversationNotFoundError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Claude Code could not find this conversation to resume. Send the message again to continue in a new Claude session with this thread's history.";
  }
}

export class ClaudeCodeStartupExitError extends Schema.TaggedError<
  ClaudeCodeStartupExitError,
  { readonly brand: unique symbol }
>()("ClaudeCodeStartupExitError", {
  status: Schema.String,
  guidance: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `${this.status} before it started. ${this.guidance}`;
  }
}

class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<
  ClaudeMcpRegistrationTimeoutError,
  { readonly brand: unique symbol }
>()("ClaudeMcpRegistrationTimeoutError", {
  phase: Schema.Literals(["initialize", "setMcpServers"]),
}) {
  override get message(): string {
    return this.phase === "initialize"
      ? "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs."
      : "Claude timed out while registering its MCP tools. Retry the turn; if it keeps failing, check Claude and the server logs.";
  }
}

const isClaudeAgentSdkQueryRunnerError = Schema.is(ClaudeAgentSdkQueryRunnerError);

export const isClaudeConversationNotFound = (
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
) => {
  const error = Cause.squash(cause);
  return (
    isClaudeAgentSdkQueryRunnerError(error) &&
    Predicate.isTagged(error.cause, "ClaudeConversationNotFoundError")
  );
};
const isClaudeMcpRegistrationTimeoutError = Schema.is(ClaudeMcpRegistrationTimeoutError);

export function queryRunnerError(cause: unknown, method: string): ClaudeAgentSdkQueryRunnerError {
  return isClaudeAgentSdkQueryRunnerError(cause)
    ? cause
    : new ClaudeAgentSdkQueryRunnerError({ cause, method });
}

const CLAUDE_PROCESS_EXIT_ERROR_CLASSES: ReadonlySet<unknown> = new Set([
  "process_killed_by_signal",
  "process_exited_nonzero",
]);

const CLAUDE_UNREQUESTED_STARTUP_RESULTS: ReadonlySet<string> = new Set([
  "config_file_invalid",
  "org_config_refused",
  "org_config_required_unavailable",
  "org_signin_ended",
  "resume_target_not_found",
  "sandbox_required_unavailable",
]);
function resultUserFacingError(result: SDKResultMessage): string | undefined {
  const errors = "errors" in result && Array.isArray(result.errors) ? result.errors : [];
  if (result.subtype === "success" && !result.is_error) {
    return undefined;
  }
  return errors.find(
    (error): error is string => typeof error === "string" && !error.startsWith("[ede_diagnostic]"),
  );
}

function claudeStartupFailure(message: SDKMessage): string | undefined {
  if (
    message.type !== "result" ||
    message.subtype === "success" ||
    message.startup_failure_reason === undefined ||
    CLAUDE_UNREQUESTED_STARTUP_RESULTS.has(message.startup_failure_reason)
  ) {
    return undefined;
  }
  const reason = resultUserFacingError(message);
  if (!reason) return undefined;
  if (message.startup_failure_reason === "proxy_invalid") {
    // Older Claude Code versions, 2.1.326 among them, quote the proxy value here, password included.
    const setting = /^Invalid proxy URL in (\w+):/.exec(reason)?.[1] ?? "The proxy setting";
    return `${setting} is not a valid proxy URL. Set it to a complete URL, such as http://proxy.example.com:8080, and percent-encode special characters in the user name or password.`;
  }
  return makeProviderFailure({ message: reason }).message;
}

// The SDK's exit Error appends Claude's stderr tail to `message`; `telemetryMessage` omits it.
function claudeProcessExit(
  sdkError: unknown,
): { readonly status: string; readonly code: string } | undefined {
  if (typeof sdkError !== "object" || sdkError === null) return undefined;
  const { errorClass, telemetryMessage } = sdkError as Record<string, unknown>;
  return typeof errorClass === "string" &&
    CLAUDE_PROCESS_EXIT_ERROR_CLASSES.has(errorClass) &&
    typeof telemetryMessage === "string"
    ? { status: telemetryMessage, code: errorClass }
    : undefined;
}

export function claudeProcessExitFailure(
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
): { readonly message: string; readonly code: string } | undefined {
  const error = Cause.squash(cause);
  const exit = claudeProcessExit(isClaudeAgentSdkQueryRunnerError(error) ? error.cause : error);
  return exit === undefined ? undefined : { message: `${exit.status}.`, code: exit.code };
}

function closeClaudeQuery(queryRuntime: ClaudeQuery) {
  return Effect.try({
    try: () => queryRuntime.close(),
    catch: (cause) => queryRunnerError(cause, "close"),
  });
}

// SDK 0.3.316 types `mcp_call` and `list_permission_rules` but has no Query method for them; its own readMcpResource sends control requests this way.
async function sendClaudeControlRequest(
  queryRuntime: ClaudeQuery,
  request: {
    readonly subtype:
      | "mcp_call"
      | "list_permission_rules"
      | "rename_session"
      | "mcp_authenticate"
      | "mcp_oauth_callback_url";
    readonly [key: string]: unknown;
  },
): Promise<unknown> {
  const send: unknown = Reflect.get(queryRuntime, "request");
  if (typeof send !== "function") {
    throw new Error(`This Claude Agent SDK cannot send ${request.subtype}.`);
  }
  const reply: unknown = await Reflect.apply(send, queryRuntime, [request]);
  return Predicate.isObject(reply) ? reply.response : undefined;
}

const decodeClaudeMcpAuthenticateReply = Schema.decodeUnknownEffect(
  Schema.Struct({
    authUrl: Schema.optional(Schema.String),
    requiresUserAction: Schema.optional(Schema.Boolean),
  }),
);

const ClaudePermissionRules = Schema.Struct({
  state: Schema.Struct({
    rules: Schema.Array(
      Schema.Struct({
        behavior: Schema.Literals(["allow", "deny", "ask"]),
        rule: Schema.String,
        notInEffect: Schema.optional(Schema.Boolean),
      }),
    ),
    errors: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
});
const decodeClaudePermissionRules = Schema.decodeUnknownEffect(ClaudePermissionRules);

// Iterate Query itself: the raw generator's return() queues behind a pending CLI read and deadlocks interruption.
export function claudeQueryMessages(queryRuntime: ClaudeQuery): AsyncIterable<SDKMessage, void> {
  return { [Symbol.asyncIterator]: () => queryRuntime };
}

export interface ClaudeAgentSdkLoggedQueryOptions {
  readonly model: ClaudeAgentSdkQueryOptions["model"];
  readonly tools: ClaudeAgentSdkQueryOptions["tools"];
  readonly permissionMode: ClaudeAgentSdkQueryOptions["permissionMode"];
  readonly sessionId?: string;
  readonly resume?: string;
  readonly resumeSessionAt?: ClaudeAgentSdkQueryOptions["resumeSessionAt"];
  readonly cwd?: ClaudeAgentSdkQueryOptions["cwd"];
  readonly allowedTools?: ClaudeAgentSdkQueryOptions["allowedTools"];
  readonly disallowedTools?: ClaudeAgentSdkQueryOptions["disallowedTools"];
  readonly settingKeys?: ReadonlyArray<string>;
  readonly effort?: ClaudeAgentSdkQueryOptions["effort"];
  readonly includePartialMessages?: true;
  readonly pathToClaudeCodeExecutable?: ClaudeAgentSdkQueryOptions["pathToClaudeCodeExecutable"];
  readonly hasExtraArgs?: true;
  readonly allowDangerouslySkipPermissions?: true;
  readonly hasCanUseTool?: true;
  readonly hasEnvironment?: true;
  readonly hasMcpServers?: true;
}

export type ClaudeAgentSdkProtocolLogEvent =
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.open";
        readonly options: ClaudeAgentSdkLoggedQueryOptions;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "prompt.offer";
        readonly message: SDKUserMessage;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_model";
        readonly model: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.apply_flag_settings";
        readonly settings: ClaudeFlagSettings;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_permission_mode";
        readonly mode: PermissionMode;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.rename_session";
        readonly title: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.stop_task";
        readonly taskId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.background_tasks";
        readonly toolUseId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.interrupt";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.close";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.fork";
        readonly sessionId: string;
        readonly options: ForkSessionOptions;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.forked";
        readonly sessionId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.lookup";
        readonly sessionId: string;
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.found";
        readonly toolUseId: string | null;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: SDKMessage;
    };

export type ClaudeAgentSdkProtocolLogger = (
  event: ClaudeAgentSdkProtocolLogEvent,
) => Effect.Effect<void>;

export function loggedClaudeQueryOptions(
  options: ClaudeAgentSdkQueryOptions,
): ClaudeAgentSdkLoggedQueryOptions {
  return {
    model: options.model,
    tools: options.tools,
    permissionMode: options.permissionMode,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.resumeSessionAt === undefined ? {} : { resumeSessionAt: options.resumeSessionAt }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.allowedTools === undefined ? {} : { allowedTools: options.allowedTools }),
    ...(options.disallowedTools === undefined ? {} : { disallowedTools: options.disallowedTools }),
    // Settings can carry the user's --settings values, such as an env block with credentials.
    ...(typeof options.settings === "object" && options.settings !== null
      ? { settingKeys: Object.keys(options.settings) }
      : {}),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.includePartialMessages === true ? { includePartialMessages: true } : {}),
    ...(options.pathToClaudeCodeExecutable === undefined
      ? {}
      : { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }),
    ...(options.extraArgs === undefined ? {} : { hasExtraArgs: true }),
    ...(options.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(options.canUseTool === undefined ? {} : { hasCanUseTool: true }),
    ...(options.env === undefined ? {} : { hasEnvironment: true }),
    ...(options.mcpServers === undefined ? {} : { hasMcpServers: true }),
  };
}

function makeClaudeAgentSdkProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): ClaudeAgentSdkProtocolLogger | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    return nativeEventLogger
      .write(
        {
          provider: CLAUDE_PROVIDER,
          protocol: CLAUDE_AGENT_SDK_QUERY_PROTOCOL,
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: boundProviderEventForLogging(event),
        },
        input.threadId,
      )
      .pipe(Effect.ignore);
  };
}

const decodeClaudeHistoryFork = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ sessionId: Schema.String, headMessageId: Schema.optionalKey(Schema.String) }),
  ),
);

const decodeClaudeHistoryMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        uuid: Schema.String,
        isQueuedCommand: Schema.optional(Schema.Unknown),
        message: Schema.Struct({ content: Schema.Unknown, model: Schema.optional(Schema.Unknown) }),
      }),
    ),
  ),
);

const decodeClaudeSubagentMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        parent_tool_use_id: Schema.NullOr(Schema.String),
        message: Schema.Unknown,
      }),
    ),
  ),
);
export interface ClaudeHistoryMessage {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly message: { readonly content: unknown; readonly model?: unknown };
}

// The placeholder reply the CLI records for a failed request.
function claudeHistoryEndsOnFailedRequest(messages: ReadonlyArray<ClaudeHistoryMessage>): boolean {
  const last = messages.at(-1);
  return last?.type === "assistant" && last.message.model === "<synthetic>";
}

// Claude's interactive reply-on-resume removes native abort rows before querying the saved history.
export function claudeMessagesBeforeTrailingAborts(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): number {
  let end = messages.length;
  let toolInterrupted = false;
  while (end > 0) {
    const message = messages[end - 1]!;
    const content = message.message.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (message.type !== "user" || !Array.isArray(blocks) || blocks.length === 0) break;
    const stop = blocks.every(
      (block: unknown) =>
        Predicate.isObject(block) &&
        block.type === "text" &&
        (block.text === "[Request interrupted by user]" ||
          block.text === "[Request interrupted by user for tool use]"),
    );
    if (stop) {
      toolInterrupted ||= blocks.some(
        (block: unknown) =>
          Predicate.isObject(block) && block.text === "[Request interrupted by user for tool use]",
      );
      end--;
      continue;
    }
    if (
      toolInterrupted &&
      blocks.every(
        (block: unknown) =>
          Predicate.isObject(block) &&
          block.type === "tool_result" &&
          block.is_error === true &&
          typeof block.content === "string" &&
          block.content.startsWith("The user doesn't want to proceed with this tool use."),
      )
    ) {
      end--;
      continue;
    }
    break;
  }
  return end;
}

export function claudeResumeSessionAt(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): string | undefined {
  let end = claudeMessagesBeforeTrailingAborts(messages);
  if (end === messages.length) return undefined;
  // A steer taken mid-turn is stored only as a queued_command attachment, so the CLI cannot resume at it.
  while (end > 0 && messages[end - 1]!.isQueuedCommand === true) end--;
  return messages[end - 1]?.uuid;
}

// Claude Code's --resume failure: the query exits right after it, so it is never a wake.
export function isClaudeConversationNotFoundResult(message: SDKMessage): boolean {
  return (
    message.type === "result" &&
    message.subtype !== "success" &&
    message.errors.some((error) => error.startsWith(CLAUDE_CONVERSATION_NOT_FOUND))
  );
}

const claudeConfigDirOf = (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
) => path.resolve(environment.CLAUDE_CONFIG_DIR ?? path.join(homeDirectory, ".claude"));

// The SDK reads CLAUDE_CONFIG_DIR from process.env. Read other Claude homes in the history
// worker so concurrent providers keep the server's environment.
const sharesServerClaudeHome = Effect.fnUntraced(function* (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
) {
  const homeDirectory = yield* HostProcess.HomeDirectory;
  return (
    claudeConfigDirOf(path, environment, homeDirectory) ===
    claudeConfigDirOf(path, yield* HostProcess.Environment, homeDirectory)
  );
});
const forkClaudeSessionInWorker = Effect.fn("forkClaudeSessionInWorker")(function* (
  input: ClaudeAgentSdkSessionForkInput,
) {
  return yield* runClaudeHistoryOperation({ ...input, method: "forkSession" }).pipe(
    Effect.flatMap(decodeClaudeHistoryFork),
  );
});

const CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

// query() warns when canUseTool meets bypassPermissions or bare allowedTools. Liverary installs
// canUseTool in every mode on purpose (AskUserQuestion, ask rules), so it is per-session noise.
function withoutClaudeCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options.code === CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING) {
      return;
    }
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

export interface ClaudeAgentSdkBindings {
  readonly query?: typeof query;
}

export const makeClaudeQueryRunner = (
  sdk: ClaudeAgentSdkBindings = {},
): Effect.Effect<ClaudeAgentSdkQueryRunnerShape, never, ClaudeQueryRunnerLayerEnv> => {
  const sdkQuery = sdk.query ?? query;
  return Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
    const gateway = Option.getOrUndefined(yield* Effect.serviceOption(McpGateway.McpGateway));
    const state = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
    const settings = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    );
    const catalogDirectory = state && path.join(state.stateDir, "mcp-catalogs");
    const {
      agentScope,
      providerProcesses,
      platform,
      runFork,
      launchChild,
      portDiscovery,
      trackDescendants,
    } = yield* makeClaudeProcessLauncher();
    const hostEnvironment = yield* HostProcess.Environment;
    /** Closed CLIs by session. Until it has exited, a CLI can still write its transcript. */
    const closing = new Map<string, Promise<void>>();
    const noteClosing = (sessionId: string, exit: Promise<void>) => {
      closing.set(sessionId, exit);
      void exit.then(() => closing.get(sessionId) === exit && closing.delete(sessionId));
    };

    // The open span below is the tracing boundary for both attempts.
    const openQuery = Effect.fnUntraced(function* (input: ClaudeAgentSdkQueryOpenInput) {
      let sessionId = input.options.resume ?? input.options.sessionId ?? "";
      const lastExit = closing.get(sessionId);
      if (lastExit !== undefined) {
        const exit = yield* Effect.promise(() => lastExit).pipe(Effect.timeoutOption("10 seconds"));
        if (Option.isNone(exit)) {
          if (closing.get(sessionId) === lastExit) closing.delete(sessionId);
          yield* Effect.logWarning("orchestration-v2.claude-exit-timeout", { sessionId });
        }
      }
      const protocolLogger = makeClaudeAgentSdkProtocolLogger({
        nativeEventLogger,
        threadId: input.threadId,
        providerSessionId: input.providerSessionId,
      });
      const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
        protocolLogger === undefined ? Effect.void : protocolLogger(event);
      // A failed open shuts down its queue before retrying, so the old CLI cannot take the prompt.
      const promptQueue = yield* Queue.unbounded<SDKUserMessage>();
      const prompt = Stream.fromQueue(promptQueue).pipe(
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );
      // Send MCP credentials over stdin to keep them out of SDK argv and inherited command environments.
      const { mcpServers: originalServers, ...sdkOptions } = input.options;
      // Jobs the agent starts inherit the thread, so port discovery can attribute their servers.
      let resumeSessionAt = sdkOptions.resumeSessionAt;
      let endsOnFailedRequest = false;
      if (input.resume && sdkOptions.resume !== undefined) {
        const messages = yield* runClaudeHistoryOperation({
          method: "getSessionMessages",
          sessionId: sdkOptions.resume,
          options: sdkOptions.cwd === undefined ? {} : { dir: sdkOptions.cwd },
          environment: sdkOptions.env ?? hostEnvironment,
        }).pipe(
          Effect.flatMap(decodeClaudeHistoryMessages),
          Effect.mapError((cause) => queryRunnerError(cause, "getSessionMessages")),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Path.Path, path),
        );
        const boundary =
          resumeSessionAt === undefined
            ? messages.length
            : messages.findIndex((message) => message.uuid === resumeSessionAt) + 1;
        const history = messages.slice(0, boundary);
        endsOnFailedRequest = claudeHistoryEndsOnFailedRequest(history);
        resumeSessionAt = claudeResumeSessionAt(history) ?? resumeSessionAt;
      }
      const queryOptions = {
        ...sdkOptions,
        ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
        env: {
          ...(sdkOptions.env ?? hostEnvironment),
          // The CLI would re-run a failed request by itself, then run the resume prompt as a second turn.
          ...(input.resume && !endsOnFailedRequest
            ? {
                CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
                CLAUDE_CODE_RESUME_REASON: "user_resume",
              }
            : {}),
          [PortScanner.AGENT_THREAD_ENV]: input.threadId,
          CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
          // Claude keys task lists by session, so /clear would start an empty one.
          CLAUDE_CODE_TASK_LIST_ID: claudeTaskListId(
            sdkOptions.env ?? hostEnvironment,
            input.threadId,
          ),
        },
      };
      // The SDK can prepend a scope wrapper to native binaries; script entries run through node.
      const binaryPath = queryOptions.pathToClaudeCodeExecutable;
      const launch =
        binaryPath === undefined || isClaudeScript(binaryPath)
          ? undefined
          : yield* agentScope.wrap({
              command: binaryPath,
              args: [],
              name: "claude",
              threadId: input.untracked ? undefined : input.threadId,
              env: queryOptions.env,
            });
      const options =
        launch === undefined || launch.args.length === 0
          ? queryOptions
          : {
              ...queryOptions,
              pathToClaudeCodeExecutable: launch.command,
              executableArgs: [...launch.args, ...(queryOptions.executableArgs ?? [])],
            };
      const unit = launch?.unit;
      let startedStdio = false;
      const stopper = createScopeStopper(agentScope, unit);
      const stopScope =
        unit === undefined
          ? undefined
          : (sigkill: boolean) => {
              // Let MCP children handle EOF and SIGINT before stopping the whole scope.
              runFork(stopper.stop(sigkill, startedStdio ? "2 seconds" : undefined));
            };
      // Only a CLI that fails before its first message explains itself on
      // stderr. The known root refusal becomes a curated failure; any other
      // stderr can hold private text, so it stays out of turn failures.
      let stderrTail = "";
      let stderrClosed: Promise<void> = Promise.resolve();
      let answered = false;
      let conversationMissing = false;
      let startupFailure: string | undefined;
      const appendStderr = (text: string) => {
        if (answered) return;
        stderrTail = (stderrTail + text).slice(-CLAUDE_STDERR_TAIL_LENGTH);
      };
      let descendants: ReturnType<typeof trackDescendants> | undefined;
      const cliId = NodeCrypto.randomUUID();
      const spawnProcess =
        options.spawnClaudeCodeProcess ??
        ((spawnOptions: ClaudeSpawnOptions) => {
          // Node can report "exit" before it has read the stderr the CLI wrote.
          let stderrDone = () => {};
          stderrClosed = new Promise((resolve) => (stderrDone = resolve));
          if (platform !== "win32") {
            const child = spawnClaudeProcessGroup(
              unit === undefined
                ? {
                    ...spawnOptions,
                    env: { ...spawnOptions.env, [CLAUDE_CLI_MARKER_ENV]: cliId },
                  }
                : spawnOptions,
              stopScope,
              appendStderr,
              stderrDone,
              providerProcesses.register,
              launchChild,
            );
            if (unit !== undefined) {
              const hold = (pid: number) => runFork(agentScope.hold(unit, pid));
              if (child.pid !== undefined) hold(child.pid);
              else child.once("spawn", () => child.pid !== undefined && hold(child.pid));
            } else {
              const track = (pid: number) => {
                const unregister = agentScope.processes?.register(
                  pid,
                  "claude",
                  input.untracked ? undefined : input.threadId,
                );
                if (unregister) child.once("exit", unregister);
                const tracker = trackDescendants(pid, `${CLAUDE_CLI_MARKER_ENV}=${cliId}`);
                descendants = tracker;
              };
              if (child.pid !== undefined) track(child.pid);
              else child.once("spawn", () => child.pid !== undefined && track(child.pid));
            }
            return child;
          }
          const child = SpawnWorker.spawnPiped(spawnOptions.command, spawnOptions.args, {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            signal: spawnOptions.signal,
            windowsHide: true,
          });
          if (unit !== undefined && stopScope !== undefined) {
            // The job holds what the CLI starts, including work whose shell has exited.
            const hold = (pid: number) => runFork(agentScope.hold(unit, pid));
            if (child.pid !== undefined) hold(child.pid);
            else child.once("spawn", () => child.pid !== undefined && hold(child.pid));
            child.once("exit", () => stopScope(false));
          }
          child.stderr.once("close", stderrDone);
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
            appendStderr(chunk);
            options.stderr?.(chunk);
          });
          return child;
        });
      let spawnedProcess: ClaudeSpawnedProcess | undefined;
      let processExited = false;
      let processExit: Promise<void> | undefined;
      let stopped = false;
      let closed = false;
      const cliPid = () =>
        spawnedProcess && "pid" in spawnedProcess && typeof spawnedProcess.pid === "number"
          ? spawnedProcess.pid
          : undefined;
      const session = input.mcpSession;
      const routes =
        session && gateway && (yield* gateway.stdio(input.threadId, session.providerSessionId));
      const current =
        routes &&
        settings &&
        (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined)));
      const stdio =
        routes && session && catalogDirectory && current && originalServers
          ? yield* prepareClaudeStdio({
              session,
              options: { ...queryOptions, mcpServers: originalServers },
              cliMarker: platform !== "win32" ? cliId : undefined,
              routes,
              directory: catalogDirectory,
              unit,
              spawn: launchChild,
              track: (pid) => {
                startedStdio = true;
                if (unit && platform === "win32") runFork(agentScope.hold(unit, pid));
                const unregister = agentScope.processes?.register(pid, "claude", input.threadId);
                descendants?.commands.add(pid);
                return () => {
                  descendants?.commands.delete(pid);
                  unregister?.();
                };
              },
              pid: cliPid,
              unscoped: (pid) => {
                const cli = cliPid();
                if (!cli || processExited) return;
                const tracker = (descendants ??= trackDescendants(
                  cli,
                  `${CLAUDE_CLI_MARKER_ENV}=${cliId}`,
                ));
                tracker.commands.add(pid);
                return () => tracker.commands.delete(pid);
              },
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            )
          : undefined;
      const mcpServers = stdio?.servers ?? originalServers;
      // --sdk-url forces even initialize delivery onto argv, including credentials.
      const background =
        input.retryMcpInBackground &&
        !Object.hasOwn(options.extraArgs ?? {}, "sdk-url") &&
        !options.executableArgs?.some((arg) => arg.startsWith("--sdk-url"))
          ? Object.entries(mcpServers ?? {}).filter(
              ([name]) => name !== CLAUDE_LIVERARY_MCP_SERVER && input.retryMcpInBackground?.(name),
            )
          : [];
      const closeStdio = Effect.sync(() => stdio?.close());
      const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions) => {
        const child = spawnProcess(spawnOptions);
        spawnedProcess = child;
        if (stdio) {
          child.once("error", stdio.close);
        }
        // A spawn that fails emits only "error".
        const releaseAgent = portDiscovery.trackAgent();
        child.on("error", releaseAgent);
        processExited = child.exitCode !== null || child.signalCode != null;
        let resolveProcessExit: (() => void) | undefined;
        processExit = new Promise<void>((resolve) => {
          if (processExited) resolve();
          else resolveProcessExit = resolve;
          // Without a pid it never started. An abort emits "error" too, and "exit" follows.
          child.once("error", () => cliPid() === undefined && resolve());
        });
        // Keep exit cleanup in one listener so the SDK's own exit listeners stay within Node's default limit.
        child.once("exit", () => {
          try {
            if (descendants) {
              // Stop polling the dead CLI's pid immediately, but give MCP helpers time to exit.
              descendants.retire();
              const stop = descendants.stop;
              runFork(startedStdio ? Effect.delay(stop, "2 seconds") : stop);
            }
          } catch {}
          try {
            stdio?.close();
          } catch {}
          try {
            releaseAgent();
          } catch {}
          if (resolveProcessExit) {
            processExited = true;
            resolveProcessExit();
          }
        });
        return child;
      };
      const queryRuntime = yield* Effect.uninterruptibleMask((restore) =>
        Effect.try({
          try: () =>
            withoutClaudeCanUseToolShadowedWarning(() =>
              sdkQuery({
                prompt,
                options: {
                  ...options,
                  ...(background.length > 0 && {
                    mcpServersDelivery: "initialize" as const,
                    mcpServers: Object.fromEntries(background),
                    // Use Claude's five-second startup wait as on resume. A positive
                    // STARTUP_WAIT_MS also delays each live message while a server is pending.
                    env: {
                      MCP_CONNECTION_NONBLOCKING: "0",
                      CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0",
                      ...options.env,
                    },
                  }),
                  spawnClaudeCodeProcess,
                },
              }),
            ),
          catch: (cause) => queryRunnerError(cause, "query"),
        }).pipe(
          Effect.tap((queryRuntime) =>
            restore(
              Effect.gen(function* () {
                if (mcpServers !== undefined) {
                  const timedOut = (phase: ClaudeMcpRegistrationTimeoutError["phase"]) => () =>
                    Effect.logWarning("orchestration-v2.claude-mcp-registration-timeout", {
                      threadId: input.threadId,
                      providerSessionId: input.providerSessionId,
                      phase,
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          queryRunnerError(new ClaudeMcpRegistrationTimeoutError({ phase }), phase),
                        ),
                      ),
                    );
                  // The SDK leaves query() boot unbounded, and it takes about a minute on a host
                  // with CPUs 12x oversubscribed, so it gets its own, longer deadline.
                  const initialized = yield* Effect.promise(() =>
                    queryRuntime.initializationResult().catch(() => undefined),
                  ).pipe(
                    Effect.timeoutOrElse({
                      duration: CLAUDE_BOOT_TIMEOUT,
                      orElse: timedOut("initialize"),
                    }),
                  );
                  const onStartupPhase = input.onStartupPhase ?? (() => Effect.void);
                  yield* onStartupPhase("mcp");
                  const foreground = { ...mcpServers };
                  if (initialized?.mcp_servers_applied) {
                    for (const [name] of background) delete foreground[name];
                  } else if (background.length) {
                    // A wrapper or downgrade can replace the CLI without changing its path.
                    input.forgetMcpTimeouts?.();
                  }
                  // Errors and mcp_status can echo headers; log only server names.
                  const failed = yield* Effect.tryPromise({
                    try: () => queryRuntime.setMcpServers(foreground),
                    catch: (cause) => queryRunnerError(cause, "setMcpServers"),
                  }).pipe(
                    Effect.map((result) => Object.keys(result.errors)),
                    Effect.orElseSucceed(() => Object.keys(foreground)),
                    Effect.timeoutOrElse({
                      duration: CLAUDE_MCP_REGISTRATION_TIMEOUT,
                      orElse: timedOut("setMcpServers"),
                    }),
                    // A timed-out registration reopens the CLI, which boots before it registers again.
                    Effect.ensuring(Effect.suspend(() => onStartupPhase(undefined))),
                  );
                  if (failed.length > 0) {
                    yield* Effect.logWarning("orchestration-v2.claude-mcp-servers-unavailable", {
                      threadId: input.threadId,
                      servers: failed,
                    });
                  }
                }
                yield* logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.open",
                    options: loggedClaudeQueryOptions(input.options),
                  },
                });
              }),
            ).pipe(
              Effect.onError(() =>
                Effect.sync(stopper.beginTeardown).pipe(
                  Effect.andThen(Queue.shutdown(promptQueue)),
                  // SDK disposal can return before process exit; await the owned child's exit before retrying.
                  Effect.andThen(
                    Effect.tryPromise({
                      try: async () => {
                        if (spawnedProcess !== undefined && !processExited) {
                          spawnedProcess.kill("SIGKILL");
                        }
                        await processExit;
                      },
                      catch: (cause) => queryRunnerError(cause, "close"),
                    }).pipe(Effect.timeout("10 seconds")),
                  ),
                  Effect.ensuring(
                    Effect.tryPromise({
                      try: () => queryRuntime[Symbol.asyncDispose](),
                      catch: (cause) => queryRunnerError(cause, "close"),
                    }).pipe(Effect.orDie),
                  ),
                  Effect.orDie,
                ),
              ),
            ),
          ),
          Effect.onError(() => closeStdio),
        ),
      );

      const failedStdio = () =>
        Array.from(routes?.values() ?? []).flatMap((route) => (route.failed() ? [route.name] : []));
      return {
        ...(stdio && { failedStdio, lostStdioRoute: stdio.lostStdioRoute }),
        retriedMcpServers: background.map(([name]) => name),
        messages: Stream.fromAsyncIterable(
          claudeQueryMessages(queryRuntime),
          (cause) => cause,
        ).pipe(
          Stream.filter((message) => {
            startupFailure ??= claudeStartupFailure(message);
            return startupFailure === undefined;
          }),
          Stream.catch((cause) =>
            Stream.fromEffect(
              Effect.gen(function* () {
                if (!answered) {
                  yield* Effect.promise(() => stderrClosed).pipe(
                    Effect.timeoutOption(CLAUDE_STDERR_DRAIN_TIMEOUT),
                  );
                }
                const refusedRoot = !answered && stderrTail.includes(CLAUDE_ROOT_REFUSAL);
                const startupExit =
                  startupFailure !== undefined
                    ? { status: "Claude Code exited" }
                    : answered
                      ? undefined
                      : claudeProcessExit(cause);
                if (startupExit !== undefined) {
                  // The turn failure omits this output, so the log is the only place it is kept.
                  yield* Effect.logWarning("orchestration-v2.claude-startup-exit", {
                    threadId: input.threadId,
                    status: startupExit.status,
                    stderr: stderrTail,
                  });
                }
                return yield* queryRunnerError(
                  refusedRoot
                    ? new ClaudeCodeRootRefusalError({ cause })
                    : conversationMissing ||
                        (!answered && stderrTail.includes(CLAUDE_CONVERSATION_NOT_FOUND))
                      ? new ClaudeConversationNotFoundError({ cause })
                      : startupExit !== undefined
                        ? new ClaudeCodeStartupExitError({
                            status: startupExit.status,
                            guidance: providerProcessExitGuidance(
                              `${stderrTail}\n${startupFailure ?? ""}`,
                              startupFailure ??
                                "Check that Claude Code starts in the project folder, then retry the turn.",
                            ),
                            cause,
                          })
                        : cause,
                  "fromAsyncIterable",
                );
              }),
            ),
          ),
          Stream.tap((message) =>
            Effect.sync(() => {
              answered = true;
              // `/clear` starts a new session in the same CLI.
              if (message.type === "system" && message.subtype === "init")
                sessionId = message.session_id || sessionId;
              if (isClaudeConversationNotFoundResult(message)) {
                conversationMissing = true;
              }
            }),
          ),
          // The result waits for the turn's last tree read, so a session closed on it keeps that job.
          Stream.tap((message) =>
            descendants === undefined
              ? Effect.void
              : message.type === "result"
                ? descendants.settle
                : message.type === "assistant"
                  ? Effect.sync(descendants.work)
                  : Effect.void,
          ),
          Stream.tap((message) =>
            logProtocolEvent({
              direction: "incoming",
              stage: "decoded",
              payload: message,
            }),
          ),
        ),
        offer: (message, onQueued) =>
          Effect.uninterruptibleMask((restore) =>
            restore(Queue.offer(promptQueue, message)).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  descendants?.work();
                  onQueued?.();
                }),
              ),
            ),
          ).pipe(
            Effect.asVoid,
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "prompt.offer",
                  message,
                },
              }),
            ),
          ),
        setModel: (model) =>
          Effect.tryPromise({
            try: () => queryRuntime.setModel(model),
            catch: (cause) => queryRunnerError(cause, "setModel"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.set_model",
                  model,
                },
              }),
            ),
          ),
        applyFlagSettings: (settings) =>
          Effect.tryPromise({
            try: () => queryRuntime.applyFlagSettings(settings),
            catch: (cause) => queryRunnerError(cause, "applyFlagSettings"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.apply_flag_settings",
                  settings,
                },
              }),
            ),
          ),
        setPermissionMode: (mode) =>
          Effect.tryPromise({
            try: () => queryRuntime.setPermissionMode(mode),
            catch: (cause) => queryRunnerError(cause, "setPermissionMode"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.set_permission_mode",
                  mode,
                },
              }),
            ),
          ),
        renameSession: (title) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "rename_session",
                title,
                source: "host",
              }),
            catch: (cause) => queryRunnerError(cause, "renameSession"),
          }).pipe(
            Effect.asVoid,
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.rename_session",
                  title,
                },
              }),
            ),
          ),
        stopTask: (taskId) =>
          Effect.tryPromise({
            try: () => queryRuntime.stopTask(taskId),
            catch: (cause) => queryRunnerError(cause, "stopTask"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "query.stop_task", taskId },
              }),
            ),
          ),
        backgroundTasks: (toolUseId) =>
          Effect.tryPromise({
            try: () => queryRuntime.backgroundTasks(toolUseId),
            catch: (cause) => queryRunnerError(cause, "backgroundTasks"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "query.background_tasks", toolUseId },
              }),
            ),
          ),
        hasListeningServer: portDiscovery.hasAgentServerForThreads(new Set([input.threadId])),
        mcpServerStatus: Effect.tryPromise({
          try: async () => {
            const statuses = await queryRuntime.mcpServerStatus();
            // Claude can still reach the HTTP route after the underlying command failed to start.
            if (!stdio) return statuses;
            const failed = failedStdio();
            return statuses.map((status) =>
              failed.includes(status.name) ? { ...status, status: "failed" as const } : status,
            );
          },
          catch: (cause) => queryRunnerError(cause, "mcpServerStatus"),
        }),
        readMcpResource: ({ server, uri }) =>
          Effect.tryPromise({
            try: () => queryRuntime.readMcpResource(server, uri),
            catch: (cause) => queryRunnerError(cause, "readMcpResource"),
          }),
        mcpAuthenticate: (server) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "mcp_authenticate",
                serverName: server,
              }),
            catch: (cause) => queryRunnerError(cause, "mcpAuthenticate"),
          }).pipe(
            Effect.flatMap(decodeClaudeMcpAuthenticateReply),
            Effect.map((reply) =>
              reply.requiresUserAction === true && reply.authUrl !== undefined
                ? reply.authUrl
                : null,
            ),
            Effect.mapError((cause) => queryRunnerError(cause, "mcpAuthenticate")),
          ),
        mcpSubmitOAuthCallbackUrl: ({ server, callbackUrl }) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "mcp_oauth_callback_url",
                serverName: server,
                callbackUrl,
              }),
            catch: (cause) => queryRunnerError(cause, "mcpSubmitOAuthCallbackUrl"),
          }).pipe(Effect.asVoid),
        reconnectMcpServer: Effect.fn("ClaudeAdapter.reconnectMcpServer")(function* (
          server: string,
        ) {
          for (const route of routes?.values() ?? []) {
            if (route.name === server) yield* route.reconnect;
          }
          return yield* Effect.tryPromise({
            try: () => queryRuntime.reconnectMcpServer(server),
            catch: (cause) => queryRunnerError(cause, "reconnectMcpServer"),
          });
        }),
        callMcpTool: (call) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "mcp_call",
                tool: call.tool,
                arguments: call.arguments,
                result_not_for_model: true,
              }),
            catch: (cause) => queryRunnerError(cause, "callMcpTool"),
          }),
        // getSettings exists at runtime but is missing from the SDK's Query type. Only let
        // Liverary prepare a paid summary after disabling Claude's own precompute for this query.
        claimBackgroundCompaction: yield* Effect.cached(
          Effect.tryPromise({
            try: async () => {
              const { getSettings } = queryRuntime as {
                getSettings?: () => Promise<{ effective: ClaudeSdkSettings }>;
              };
              if (!getSettings) return false;
              const { effective } = await getSettings.call(queryRuntime);
              if (effective.precomputeCompactionEnabled === false) return false;
              await queryRuntime.applyFlagSettings({ precomputeCompactionEnabled: false });
              return (
                (await getSettings.call(queryRuntime)).effective.precomputeCompactionEnabled ===
                false
              );
            },
            catch: (cause) => queryRunnerError(cause, "getSettings"),
          }).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => false),
          ),
        ),
        // The summary answers from the last response and local estimates, without API calls.
        autoCompactThreshold: Effect.tryPromise({
          try: () => queryRuntime.getContextUsage({ detail: "summary" }),
          catch: (cause) => queryRunnerError(cause, "getContextUsage"),
        }).pipe(
          Effect.map((usage) =>
            usage.isAutoCompactEnabled ? usage.autoCompactThreshold : undefined,
          ),
        ),
        listPermissionRules: Effect.tryPromise({
          try: () => sendClaudeControlRequest(queryRuntime, { subtype: "list_permission_rules" }),
          catch: (cause) => queryRunnerError(cause, "listPermissionRules"),
        }).pipe(
          Effect.flatMap(decodeClaudePermissionRules),
          // A settings file Claude couldn't parse was skipped, so its rules are missing from the list.
          Effect.filterOrFail(
            ({ state }) => (state.errors ?? []).length === 0,
            ({ state }) => new Error(`Claude skipped ${state.errors?.length} settings file(s)`),
          ),
          Effect.map(({ state }) => state.rules),
          Effect.mapError((cause) => queryRunnerError(cause, "listPermissionRules")),
        ),
        interrupt: Effect.tryPromise({
          try: () => {
            stopped = true;
            return queryRuntime.interrupt();
          },
          catch: (cause) => queryRunnerError(cause, "interrupt"),
        }).pipe(
          // Rejected, so the CLI goes on and a later close is no Stop.
          Effect.tapError(() => Effect.sync(() => (stopped = false))),
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.interrupt",
              },
            }),
          ),
        ),
        // A job started since the last poll is recorded before the CLI is told to exit.
        close: Effect.suspend(() => {
          stopper.beginTeardown();
          // A Stop waits for its own CLI, and a forced Stop gives it up. The first close decides,
          // because the SDK then rejects every interrupt.
          if (processExit && sessionId && !stopped && !closed) noteClosing(sessionId, processExit);
          closed = true;
          return processExited || descendants === undefined ? Effect.void : descendants.refresh;
        }).pipe(
          Effect.andThen(Queue.shutdown(promptQueue)),
          Effect.andThen(closeStdio),
          Effect.andThen(closeClaudeQuery(queryRuntime)),
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.close",
              },
            }),
          ),
        ),
        exited: Effect.promise(() => processExit ?? Promise.resolve()),
      } satisfies ClaudeAgentSdkQuerySession;
    });

    const readSubagentMessages = Effect.fnUntraced(function* (
      input: ClaudeAgentSdkSubagentLookupInput,
      limit?: number,
    ) {
      const options = {
        ...(input.dir === null ? {} : { dir: input.dir }),
        ...(limit === undefined ? {} : { limit }),
      };
      if (yield* sharesServerClaudeHome(path, input.environment)) {
        return yield* Effect.tryPromise({
          try: () => getSubagentMessages(input.sessionId, input.agentId, options),
          catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
        });
      }
      return yield* runClaudeHistoryOperation({
        method: "getSubagentMessages",
        sessionId: input.sessionId,
        options: { ...options, agentId: input.agentId },
        environment: input.environment,
      }).pipe(
        Effect.flatMap(decodeClaudeSubagentMessages),
        Effect.mapError((cause) => queryRunnerError(cause, "getSubagentMessages")),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      );
    });

    return ClaudeAgentSdkQueryRunner.of({
      allocateSessionId: random.uuidV4(),
      open: Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (
        input: ClaudeAgentSdkQueryOpenInput,
      ) {
        // A fresh ID may already have a transcript, so a fresh session retries under a new ID;
        // the adapter adopts it from the init message, as it does after /clear.
        const reopen = Effect.fnUntraced(function* (retry: ClaudeAgentSdkQueryOpenInput) {
          const { resume, ...options } = retry.options;
          if (resume !== undefined) return yield* openQuery(retry);
          const sessionId = yield* random.uuidV4();
          return yield* openQuery({ ...retry, options: { ...options, sessionId } });
        });
        const servers = input.options.mcpServers ?? {};
        const userServers = Object.keys(servers).filter(
          (name) => name !== CLAUDE_LIVERARY_MCP_SERVER,
        );
        // Claude answers no request while it retries one server's connect, so which server
        // held registration twice is unknown; the last reopen keeps only Liverary's own server.
        const withoutUserServers = reopen({
          ...input,
          mcpSession: undefined,
          options: {
            ...input.options,
            mcpServers: Object.fromEntries(
              Object.entries(servers).filter(([name]) => name === CLAUDE_LIVERARY_MCP_SERVER),
            ),
          },
        }).pipe(
          Effect.map((session): ClaudeAgentSdkQuerySession => ({
            ...session,
            unavailableMcpServers: userServers,
          })),
        );
        return yield* openQuery(input).pipe(
          Effect.catchIf(
            (error) => isClaudeMcpRegistrationTimeoutError(error.cause),
            () =>
              reopen(input).pipe(
                Effect.catchIf(
                  (error) =>
                    userServers.length > 0 &&
                    isClaudeMcpRegistrationTimeoutError(error.cause) &&
                    error.cause.phase === "setMcpServers",
                  () => withoutUserServers,
                ),
              ),
          ),
        );
      }),
      forkSession: Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")(function* (
        input: ClaudeAgentSdkSessionForkInput,
      ) {
        const protocolLogger = makeClaudeAgentSdkProtocolLogger({
          nativeEventLogger,
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        });
        const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
          protocolLogger === undefined ? Effect.void : protocolLogger(event);
        yield* logProtocolEvent({
          direction: "outgoing",
          stage: "decoded",
          payload: {
            type: "session.fork",
            sessionId: input.sessionId,
            options: input.options,
          },
        });
        // The SDK reads the whole transcript, hundreds of MB in long sessions, so it runs in
        // the history worker for every Claude home.
        const result = yield* forkClaudeSessionInWorker(input).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Path.Path, path),
          Effect.mapError((cause) => queryRunnerError(cause, "forkSession")),
        );
        yield* logProtocolEvent({
          direction: "incoming",
          stage: "decoded",
          payload: {
            type: "session.forked",
            sessionId: result.sessionId,
          },
        });
        return result;
      }),
      subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
        function* (input: ClaudeAgentSdkSubagentLookupInput) {
          const protocolLogger = makeClaudeAgentSdkProtocolLogger({
            nativeEventLogger,
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
          });
          const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
            protocolLogger === undefined ? Effect.void : protocolLogger(event);
          yield* logProtocolEvent({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              type: "subagent.lookup",
              sessionId: input.sessionId,
              agentId: input.agentId,
            },
          });
          const messages = yield* readSubagentMessages(input, 1);
          const toolUseId = messages[0]?.parent_tool_use_id ?? null;
          yield* logProtocolEvent({
            direction: "incoming",
            stage: "decoded",
            payload: { type: "subagent.found", toolUseId },
          });
          return toolUseId;
        },
      ),
      subagentModel: Effect.fn("ClaudeAgentSdkQueryRunner.subagentModel")(function* (
        input: ClaudeAgentSdkSubagentLookupInput,
      ) {
        const messages = yield* readSubagentMessages(input);
        return (
          messages
            .toReversed()
            .flatMap((message) =>
              message.type === "assistant" ? [text(field(message.message, "model"))] : [],
            )
            .find((model) => model !== undefined) ?? null
        );
      }),
      assertComplete: Effect.void,
    });
  });
};

export const makeLayerQueryRunner = (sdk: ClaudeAgentSdkBindings = {}) =>
  Layer.effect(ClaudeAgentSdkQueryRunner, makeClaudeQueryRunner(sdk));

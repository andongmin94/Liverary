import { field, text } from "../unknownField.ts";
import { claudeTaskListId } from "./claudeTasks.ts";
import {
  forkSession as forkClaudeSession,
  type ForkSessionOptions,
  type ForkSessionResult,
  getSessionMessages,
  getSubagentMessages,
  type McpServerStatus as ClaudeMcpServerStatus,
  query,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type Query as ClaudeQuery,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { type OrchestrationV2ProviderSession, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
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
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { providerProcessExitGuidance } from "@t3tools/provider-core/server/failure";
import { CLAUDE_PROVIDER } from "./claudeSessionEvents.ts";
import { makeClaudeProcessLauncher } from "./claudeProcess.ts";

const CLAUDE_AGENT_SDK_QUERY_PROTOCOL = "claude-agent-sdk.query" as const;
// The SDK has no control-request deadline; the CLI waits up to 30 s per MCP server.
const CLAUDE_MCP_REGISTRATION_TIMEOUT = "90 seconds";
const CLAUDE_BOOT_TIMEOUT = "5 minutes";
// Claude Code's refusal of bypassPermissions as root, which it explains only on stderr.
const CLAUDE_ROOT_REFUSAL =
  "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
// Claude Code's answer to a --resume whose session store is gone, as a result error and on stderr.
const CLAUDE_CONVERSATION_NOT_FOUND = "No conversation found with session ID:";

export type ClaudeAgentSdkThreadIdentity =
  | {
      readonly sessionId: string;
      readonly resume?: never;
    }
  | {
      readonly sessionId?: never;
      readonly resume: string;
    };

export type ClaudeAgentSdkQueryOptions = Omit<
  ClaudeQueryOptions,
  "maxTurns" | "model" | "permissionMode" | "resume" | "sessionId" | "tools"
> & {
  readonly model: string;
  readonly tools: NonNullable<ClaudeQueryOptions["tools"]>;
  readonly permissionMode: NonNullable<ClaudeQueryOptions["permissionMode"]>;
} & ClaudeAgentSdkThreadIdentity;

export interface ClaudeAgentSdkQueryOpenInput {
  readonly resume?: true;
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly threadId: ThreadId;
  /** A helper process beside the thread's agent: Force stop and OOM reports keep the agent's. */
  readonly untracked?: true;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  /** Reports the step the CLI is on before the turn can start, such as `mcp`; `undefined` ends it. */
  readonly onStartupPhase?: (phase: string | undefined) => Effect.Effect<void>;
}

export interface ClaudeAgentSdkQuerySession {
  readonly messages: Stream.Stream<SDKMessage, ClaudeAgentSdkQueryRunnerError>;
  /** Where Claude auto-compacts this session, or undefined with auto-compaction off. */
  readonly autoCompactThreshold?: Effect.Effect<number | undefined, ClaudeAgentSdkQueryRunnerError>;
  /** Completes once the CLI process has exited, after its last transcript write. */
  readonly exited?: Effect.Effect<void>;
  readonly offer: (
    message: SDKUserMessage,
    onQueued?: () => void,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setModel: (model: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly applyFlagSettings: (
    settings: ClaudeFlagSettings,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly setPermissionMode: (
    mode: PermissionMode,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly renameSession: (title: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly stopTask: (taskId: string) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly backgroundTasks: (
    toolUseId: string,
  ) => Effect.Effect<boolean, ClaudeAgentSdkQueryRunnerError>;
  readonly mcpServerStatus: Effect.Effect<
    ReadonlyArray<ClaudeMcpServerStatus>,
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly readMcpResource: (input: {
    readonly server: string;
    readonly uri: string;
  }) => Effect.Effect<
    { readonly contents: ReadonlyArray<unknown> },
    ClaudeAgentSdkQueryRunnerError
  >;
  /** Starts an MCP server's sign-in. The CLI never opens a browser; null means none is needed. */
  readonly mcpAuthenticate: (
    server: string,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  /** Finishes it with the address the browser was sent to; the CLI checks its state. */
  readonly mcpSubmitOAuthCallbackUrl: (input: {
    readonly server: string;
    readonly callbackUrl: string;
  }) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly reconnectMcpServer: (
    server: string,
  ) => Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  /** Runs an MCP tool without a model turn and returns the server's raw `CallToolResult`. */
  readonly callMcpTool: (input: {
    readonly tool: string;
    readonly arguments: Record<string, unknown>;
  }) => Effect.Effect<unknown, ClaudeAgentSdkQueryRunnerError>;
  readonly listPermissionRules: Effect.Effect<
    ReadonlyArray<ClaudePermissionRule>,
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly interrupt: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
  readonly close: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
}

export type ClaudeFlagSettings = Parameters<ClaudeQuery["applyFlagSettings"]>[0];

export class ClaudeAgentSdkQueryRunnerError extends Schema.TaggedError<
  ClaudeAgentSdkQueryRunnerError,
  { readonly brand: unique symbol }
>()("ClaudeAgentSdkQueryRunnerError", {
  method: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Claude Agent SDK query failed.";
  }
}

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

export interface ClaudeAgentSdkQueryRunnerShape {
  readonly allocateSessionId: Effect.Effect<string, ClaudeAgentSdkQueryRunnerError>;
  readonly open: (
    input: ClaudeAgentSdkQueryOpenInput,
  ) => Effect.Effect<ClaudeAgentSdkQuerySession, ClaudeAgentSdkQueryRunnerError>;
  readonly forkSession: (
    input: ClaudeAgentSdkSessionForkInput,
  ) => Effect.Effect<
    ForkSessionResult & { readonly headMessageId?: string },
    ClaudeAgentSdkQueryRunnerError
  >;
  readonly subagentLaunchToolUseId: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  /** The model a subagent's transcript says it ran on. */
  readonly subagentModel: (
    input: ClaudeAgentSdkSubagentLookupInput,
  ) => Effect.Effect<string | null, ClaudeAgentSdkQueryRunnerError>;
  readonly assertComplete: Effect.Effect<void, ClaudeAgentSdkQueryRunnerError>;
}

export class ClaudeAgentSdkQueryRunner extends Context.Service<
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerShape
>()("liverary-server/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner") {}

export interface ClaudeAgentSdkSessionForkInput {
  readonly sessionId: string;
  readonly options: ForkSessionOptions;
  readonly environment: NodeJS.ProcessEnv;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}

export interface ClaudeAgentSdkSubagentLookupInput {
  readonly sessionId: string;
  readonly agentId: string;
  readonly dir: string | null;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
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
export type ClaudePermissionRule = (typeof ClaudePermissionRules.Type)["state"]["rules"][number];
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

export const layerQueryRunner: Layer.Layer<
  ClaudeAgentSdkQueryRunner,
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | SecureRandom.SecureRandom
  | Path.Path
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Layer.effect(
  ClaudeAgentSdkQueryRunner,
  Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
    const prepareProcess = yield* makeClaudeProcessLauncher();
    const hostEnvironment = yield* HostProcess.Environment;
    // The open span below is the tracing boundary for both attempts.
    const openQuery = Effect.fnUntraced(function* (input: ClaudeAgentSdkQueryOpenInput) {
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
      const { mcpServers, ...sdkOptions } = input.options;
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
          // Claude keys task lists by session, so /clear would start an empty one.
          CLAUDE_CODE_TASK_LIST_ID: claudeTaskListId(
            sdkOptions.env ?? hostEnvironment,
            input.threadId,
          ),
        },
      };
      const cli = yield* prepareProcess(queryOptions, input.untracked ? undefined : input.threadId);
      let conversationMissing = false;
      const queryRuntime = yield* Effect.uninterruptibleMask((restore) =>
        Effect.try({
          try: () =>
            withoutClaudeCanUseToolShadowedWarning(() =>
              query({
                prompt,
                options: cli.options,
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
                  yield* Effect.promise(() =>
                    queryRuntime.initializationResult().catch(() => undefined),
                  ).pipe(
                    Effect.timeoutOrElse({
                      duration: CLAUDE_BOOT_TIMEOUT,
                      orElse: timedOut("initialize"),
                    }),
                  );
                  const onStartupPhase = input.onStartupPhase ?? (() => Effect.void);
                  yield* onStartupPhase("mcp");
                  // Errors and mcp_status can echo headers; log only server names.
                  const failed = yield* Effect.tryPromise({
                    try: () => queryRuntime.setMcpServers(mcpServers),
                    catch: (cause) => queryRunnerError(cause, "setMcpServers"),
                  }).pipe(
                    Effect.map((result) => Object.keys(result.errors)),
                    Effect.orElseSucceed(() => Object.keys(mcpServers)),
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
                Queue.shutdown(promptQueue).pipe(
                  // SDK disposal can return before process exit; await the owned child's exit before retrying.
                  Effect.andThen(
                    Effect.tryPromise({
                      try: cli.killAndWait,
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
        ),
      );

      return {
        messages: Stream.fromAsyncIterable(
          claudeQueryMessages(queryRuntime),
          (cause) => cause,
        ).pipe(
          Stream.catch((cause) =>
            Stream.fromEffect(
              Effect.gen(function* () {
                const stderr = yield* cli.startupStderr;
                const refusedRoot = stderr?.includes(CLAUDE_ROOT_REFUSAL);
                const startupExit = stderr === undefined ? undefined : claudeProcessExit(cause);
                if (startupExit !== undefined) {
                  // Startup diagnostics may contain credentials or paths. Keep only the exit class and status.
                  yield* Effect.logWarning("orchestration-v2.claude-startup-exit", {
                    threadId: input.threadId,
                    status: startupExit.status,
                    code: startupExit.code,
                  });
                }
                return yield* queryRunnerError(
                  refusedRoot
                    ? new ClaudeCodeRootRefusalError({ cause })
                    : conversationMissing || stderr?.includes(CLAUDE_CONVERSATION_NOT_FOUND)
                      ? new ClaudeConversationNotFoundError({ cause })
                      : startupExit !== undefined
                        ? new ClaudeCodeStartupExitError({
                            status: startupExit.status,
                            guidance: providerProcessExitGuidance(
                              stderr,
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
          Stream.tap((message) => {
            if (isClaudeConversationNotFoundResult(message)) conversationMissing = true;
            return cli.onMessage(message.type);
          }),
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
                  cli.work();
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
        mcpServerStatus: Effect.tryPromise({
          try: () => queryRuntime.mcpServerStatus(),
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
        reconnectMcpServer: (server) =>
          Effect.tryPromise({
            try: () => queryRuntime.reconnectMcpServer(server),
            catch: (cause) => queryRunnerError(cause, "reconnectMcpServer"),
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
        exited: cli.exited,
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
          try: () => queryRuntime.interrupt(),
          catch: (cause) => queryRunnerError(cause, "interrupt"),
        }).pipe(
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
        close: cli.refresh.pipe(
          Effect.andThen(Queue.shutdown(promptQueue)),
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
      } satisfies ClaudeAgentSdkQuerySession;
    });

    return ClaudeAgentSdkQueryRunner.of({
      allocateSessionId: random.uuidV4(),
      open: Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (
        input: ClaudeAgentSdkQueryOpenInput,
      ) {
        // A fresh ID may already have a transcript, so a fresh session retries under a new ID;
        // the adapter adopts it from the init message, as it does after /clear.
        return yield* openQuery(input).pipe(
          Effect.catchIf(
            (error) => isClaudeMcpRegistrationTimeoutError(error.cause),
            Effect.fnUntraced(function* () {
              const { resume, ...options } = input.options;
              if (resume !== undefined) return yield* openQuery(input);
              const sessionId = yield* random.uuidV4();
              return yield* openQuery({ ...input, options: { ...options, sessionId } });
            }),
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
        const hostEnvironment = yield* HostProcess.Environment;
        const homeDirectory = yield* HostProcess.HomeDirectory;
        const usesHostConfig =
          claudeConfigDirOf(path, input.environment, homeDirectory) ===
          claudeConfigDirOf(path, hostEnvironment, homeDirectory);
        const fork: Effect.Effect<
          ForkSessionResult & { readonly headMessageId?: string },
          unknown
        > = usesHostConfig
          ? Effect.tryPromise({
              try: () => forkClaudeSession(input.sessionId, input.options),
              catch: (cause) => queryRunnerError(cause, "forkSession"),
            })
          : forkClaudeSessionInWorker(input).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Path.Path, path),
            );
        const result = yield* fork.pipe(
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
        // The SDK remaps copied UUIDs. Capture the inherited head before the
        // fork's first run appends messages.
        const headMessageId = usesHostConfig
          ? yield* Effect.tryPromise({
              try: () =>
                getSessionMessages(
                  result.sessionId,
                  input.options.dir === undefined ? {} : { dir: input.options.dir },
                ),
              catch: (cause) => queryRunnerError(cause, "getSessionMessages"),
            }).pipe(
              Effect.map((messages) => messages.at(-1)?.uuid),
              Effect.orElseSucceed(() => undefined),
            )
          : result.headMessageId;
        return headMessageId === undefined ? result : { ...result, headMessageId };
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
          const messages = yield* Effect.tryPromise({
            try: () =>
              getSubagentMessages(input.sessionId, input.agentId, {
                ...(input.dir === null ? {} : { dir: input.dir }),
                limit: 1,
              }),
            catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
          });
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
        const messages = yield* Effect.tryPromise({
          try: () =>
            getSubagentMessages(
              input.sessionId,
              input.agentId,
              input.dir === null ? {} : { dir: input.dir },
            ),
          catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
        });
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
  }),
);

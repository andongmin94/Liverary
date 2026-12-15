import {
  type CanUseTool,
  type EffortLevel,
  type HookCallback,
  resolveSettings as resolveClaudeSettings,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  ClaudeSettings,
  mcpServerVariableRecord,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type ProviderRuntimeModeLimitReason,
  type ResolvedMcpServer,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  claudeLaunchArgDirectories,
  claudeLaunchArgParseOptions,
  claudeLaunchArgPluginDirectories,
} from "../../provider/Drivers/ClaudeSkills.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { type ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import {
  LIVERARY_BROWSER_TOOL_INSTRUCTIONS,
  LIVERARY_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  LIVERARY_ORCHESTRATION_INSTRUCTIONS,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  type ClaudeAgentSdkThreadIdentity,
  type ClaudeAgentSdkQueryOptions,
  type ClaudeFlagSettings,
  queryRunnerError,
} from "./ClaudeAgentSdkQueryRunner.ts";

export const CLAUDE_CODE_PRESET_TOOLS = {
  type: "preset",
  preset: "claude_code",
} satisfies NonNullable<ClaudeQueryOptions["tools"]>;

export type ClaudeAgentSdkQueryToolList = ReadonlyArray<string>;
export interface ClaudeAgentSdkQueryPresetTools {
  readonly type: "preset";
  readonly preset: "claude_code";
}
export type ClaudeAgentSdkQueryTools = ClaudeAgentSdkQueryToolList | ClaudeAgentSdkQueryPresetTools;

export const CLAUDE_READ_ONLY_ALLOWED_TOOLS = ["Read", "Glob", "Grep"] as const;

function claudeAgentSdkQueryToolsForSdk(
  tools: ClaudeAgentSdkQueryTools,
): NonNullable<ClaudeQueryOptions["tools"]> {
  if (isClaudeAgentSdkQueryToolList(tools)) {
    return [...tools];
  }
  return { type: tools.type, preset: tools.preset };
}

function isClaudeAgentSdkQueryToolList(
  tools: ClaudeAgentSdkQueryTools,
): tools is ClaudeAgentSdkQueryToolList {
  return Array.isArray(tools);
}

export class ClaudeAppendSystemPromptFileError extends Schema.TaggedError<
  ClaudeAppendSystemPromptFileError,
  { readonly brand: unique symbol }
>()("ClaudeAppendSystemPromptFileError", {
  path: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Claude could not read the --append-system-prompt-file launch argument at ${this.path}. Fix the path in the Claude launch arguments, then send the message again.`;
  }
}

export class ClaudeAppendSystemPromptMissingValueError extends Schema.TaggedError<
  ClaudeAppendSystemPromptMissingValueError,
  { readonly brand: unique symbol }
>()("ClaudeAppendSystemPromptMissingValueError", {
  flag: Schema.Literals(["--append-system-prompt", "--append-system-prompt-file"]),
}) {
  override get message(): string {
    return `The ${this.flag} launch argument has no ${this.flag === "--append-system-prompt" ? "text" : "file path"}. Add it after the flag in the Claude launch arguments, then send the message again.`;
  }
}

export class ClaudeSettingsLaunchArgError extends Schema.TaggedError<
  ClaudeSettingsLaunchArgError,
  { readonly brand: unique symbol }
>()("ClaudeSettingsLaunchArgError", {
  path: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Claude could not read the --settings launch argument${this.path === undefined ? "" : ` at ${this.path}`} as a JSON object. Fix it in the Claude launch arguments, then send the message again.`;
  }
}

/** Thinking requires a new process. Clearing effort also requires one to reload user settings instead of model defaults. */
export function canApplyClaudeSelectionLive(
  live: CompiledClaudeModelSelection,
  next: CompiledClaudeModelSelection,
): boolean {
  return (
    live.settings.alwaysThinkingEnabled === next.settings.alwaysThinkingEnabled &&
    (next.effort !== undefined || live.effort === undefined) &&
    live.pinnedAlias === next.pinnedAlias
  );
}

export function claudeLiveSelectionFlagSettings(
  selection: CompiledClaudeModelSelection,
): ClaudeFlagSettings {
  return {
    ...(selection.effort === undefined ? {} : { effortLevel: selection.effort as EffortLevel }),
    fastMode: selection.settings.fastMode ?? null,
    ultracode: selection.settings.ultracode ?? null,
  };
}

// A delegated child is its own SDK session, so Claude Code gives it the main-conversation cache
// TTL. When the user sets Claude's subagentPromptCacheTtl, the child follows it like a native
// subagent would. A resumed session's first request otherwise goes out before its MCP servers
// connect, and Claude Code tells the agent they disconnected. Explicit instance values still win.
export function claudeQueryEnvironment(
  environment: NodeJS.ProcessEnv,
  appThread: Pick<OrchestrationV2AppThread, "lineage">,
  subagentPromptCacheTtl: "5m" | "1h" | undefined,
  resume = false,
): NodeJS.ProcessEnv {
  const promptCacheTtl =
    appThread.lineage.relationshipToParent === "subagent" &&
    subagentPromptCacheTtl !== undefined &&
    environment.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined
      ? subagentPromptCacheTtl
      : undefined;
  const blockingMcpConnect = resume && environment.MCP_CONNECTION_NONBLOCKING === undefined;
  if (promptCacheTtl === undefined && !blockingMcpConnect) {
    return environment;
  }
  return {
    ...environment,
    ...(promptCacheTtl === undefined ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: promptCacheTtl }),
    ...(blockingMcpConnect ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
  };
}

// Claude Code defers most MCP tools behind ToolSearch, and the system prompt tells it when
// to reach for liverary_background_wait.
const CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS = `

### Background work you wait on

To wait for a background command or Monitor, call \`liverary_background_wait\` with \`taskIds: ["<id>"]\` before ending your turn. If only the user can end it (a sign-in), add \`needsUserAction: true\`. Do not mark work you leave running, or PRs.
`;

// Claude 5.1+ returns text written before a tool call as a progress update, which the API
// returns only as a summary.
const CLAUDE_SEND_TO_USER_INSTRUCTIONS = `
### Text the user must read mid-turn

Text you write before a tool call may reach the user only as a one-line summary. When the user must read something in full before your turn ends, such as a draft, a code block, or what a question you're about to ask refers to, send it with \`send_to_user\`. Put everything else in your final reply.
`;

// Native subagents start from their task, not this session's system prompt.
// Claude reads a CLAUDE.md that names a missing browser CLI as the user asking for it, and installs it.
const CLAUDE_BROWSER_INSTRUCTIONS = `${LIVERARY_BROWSER_TOOL_INSTRUCTIONS.trim()} A browser tool that project docs name but that is not installed is no reason to switch: use preview, and do not install it.`;
const subagentInstructions =
  (additionalContext: string): HookCallback =>
  () =>
    Promise.resolve({
      hookSpecificOutput: {
        hookEventName: "SubagentStart",
        additionalContext,
      },
    });

export function makeClaudeQueryOptions(input: {
  readonly modelSelection: ModelSelection;
  readonly modelCatalog?: ClaudeModelCatalog;
  readonly nativeThreadId: string;
  readonly title?: string;
  readonly resume: boolean;
  readonly resumeSessionAt?: string;
  readonly cwd: string | null;
  /** The thread's other folders: listed in the system prompt and granted as directories. */
  readonly workspace?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["workspace"];
  readonly attachmentsDir?: string;
  readonly settings?: ClaudeSettings;
  readonly promptSuggestions?: boolean;
  readonly sdkSettings?: string | ClaudeSdkSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  /** The thread's Liverary MCP session holds the `device` capability. */
  readonly deviceToolsAvailable?: boolean;
  /** The thread's Liverary MCP session holds the `preview` capability. */
  readonly browserToolsAvailable?: boolean;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly permissionMode?: PermissionMode;
  readonly canUseTool?: CanUseTool;
  readonly onUserDialog?: ClaudeQueryOptions["onUserDialog"];
  readonly onElicitation?: ClaudeQueryOptions["onElicitation"];
  readonly onStop?: HookCallback;
  readonly supportedDialogKinds?: ClaudeQueryOptions["supportedDialogKinds"];
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly appendSystemPromptFileText?: string;
  // Flag settings, because a user's settings.json env beats the process env in Claude Code.
  readonly toolSearchOverride?: "true";
}): ClaudeAgentSdkQueryOptions {
  const compiledSelection = compileClaudeModelSelection(input.modelSelection, input.modelCatalog);
  const {
    // claudeLaunchArgDirectories reads every --add-dir into additionalDirectories.
    "add-dir": _launchArgAddDir,
    // claudeLaunchArgPluginDirectories reads every --plugin-dir into plugins.
    "plugin-dir": launchArgPluginDir,
    "permission-mode": launchArgPermissionMode,
    "dangerously-skip-permissions": launchArgSkipPermissions,
    "append-system-prompt": launchArgAppendSystemPrompt,
    "append-system-prompt-file": _launchArgAppendSystemPromptFile,
    // The SDK replaces this flag with options.settings, so it arrives read as sdkSettings.
    settings: _launchArgSettings,
    ...extraArgs
  } = input.settings === undefined
    ? {}
    : parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // Claude Code overwrites its CLI append text with the SDK's initialize
  // appendSystemPrompt, so launch-argument text has to travel in that value.
  // The CLI puts file text before inline text and trims one trailing newline.
  const launchAppendSystemPrompt = [
    input.appendSystemPromptFileText?.replace(/\r?\n$/, ""),
    launchArgAppendSystemPrompt,
  ].filter((text): text is string => typeof text === "string" && text.length > 0);
  const requestThinkingSummaries =
    compiledSelection.settings.alwaysThinkingEnabled !== false &&
    extraArgs["thinking-display"] !== "omitted";
  if (requestThinkingSummaries && extraArgs["thinking-display"] === undefined) {
    extraArgs["thinking-display"] = "summarized";
  }
  const pluginDirectories =
    input.settings === undefined ? [] : claudeLaunchArgPluginDirectories(input.settings.launchArgs);
  // A bare --plugin-dir still reaches Claude, which reports the missing path.
  if (launchArgPluginDir === null) extraArgs["plugin-dir"] = null;
  const threadIdentity: ClaudeAgentSdkThreadIdentity = input.resume
    ? { resume: input.nativeThreadId }
    : { sessionId: input.nativeThreadId };
  const selectedTools = input.tools ?? CLAUDE_CODE_PRESET_TOOLS;
  const selectionSettings =
    Object.keys(compiledSelection.settings).length === 0
      ? undefined
      : (compiledSelection.settings as ClaudeSdkSettings);
  const querySettings =
    selectionSettings === undefined
      ? input.sdkSettings
      : typeof input.sdkSettings === "object" && input.sdkSettings !== null
        ? ({ ...input.sdkSettings, ...selectionSettings } as ClaudeSdkSettings)
        : selectionSettings;
  const autoCompactWindow =
    input.settings?.autoCompactWindow === undefined || input.settings.autoCompactWindow.length === 0
      ? undefined
      : input.settings.autoCompactWindow;
  const compactQuerySettings =
    autoCompactWindow === undefined
      ? querySettings
      : ({
          ...(typeof querySettings === "object" && querySettings !== null ? querySettings : {}),
          autoCompactWindow: Number(autoCompactWindow),
        } as ClaudeSdkSettings);
  // Claude Code expands a bare alias to its own model, so a custom model with an alias's name
  // pins the alias to itself.
  const aliasOverrideEnv =
    compiledSelection.pinnedAlias === undefined
      ? undefined
      : {
          [`ANTHROPIC_DEFAULT_${compiledSelection.pinnedAlias.toUpperCase()}_MODEL`]:
            compiledSelection.pinnedAlias,
        };
  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (input.toolSearchOverride === undefined &&
      aliasOverrideEnv === undefined &&
      autoCompactWindow === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            // Claude Code ranks this env var above the autoCompactWindow setting.
            ...(autoCompactWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow }),
            ...(input.toolSearchOverride === undefined
              ? {}
              : { ENABLE_TOOL_SEARCH: input.toolSearchOverride }),
          },
        } as ClaudeSdkSettings);
  const deviceInstructions = input.mcpServers !== undefined && input.deviceToolsAvailable === true;
  const browserInstructions =
    input.mcpServers !== undefined && input.browserToolsAvailable === true;
  const options: ClaudeAgentSdkQueryOptions = {
    model: compiledSelection.apiModelId,
    // Liverary names threads; a supplied title skips Claude's redundant naming request.
    ...(input.title === undefined ? {} : { title: input.title }),
    tools: claudeAgentSdkQueryToolsForSdk(selectedTools),
    permissionMode:
      (launchArgPermissionMode as PermissionMode | null | undefined) ??
      (launchArgSkipPermissions === null || launchArgSkipPermissions === "true"
        ? "bypassPermissions"
        : (input.permissionMode ?? "default")),
    includePartialMessages: true,
    promptSuggestions: input.promptSuggestions === true,
    ...(compiledSelection.effort === undefined
      ? {}
      : {
          effort: compiledSelection.effort as NonNullable<ClaudeQueryOptions["effort"]>,
        }),
    ...threadIdentity,
    ...(input.resumeSessionAt === undefined ? {} : { resumeSessionAt: input.resumeSessionAt }),
    ...(input.allowedTools === undefined ? {} : { allowedTools: [...input.allowedTools] }),
    ...(input.disallowedTools === undefined ? {} : { disallowedTools: [...input.disallowedTools] }),
    ...(input.canUseTool === undefined ? {} : { canUseTool: input.canUseTool }),
    ...(input.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(requestThinkingSummaries
      ? {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          settings:
            typeof effectiveQuerySettings === "string"
              ? effectiveQuerySettings
              : {
                  ...effectiveQuerySettings,
                  showThinkingSummaries: true,
                },
        }
      : effectiveQuerySettings === undefined
        ? {}
        : { settings: effectiveQuerySettings }),
    ...(input.onUserDialog === undefined ? {} : { onUserDialog: input.onUserDialog }),
    ...(input.onElicitation === undefined ? {} : { onElicitation: input.onElicitation }),
    ...(input.supportedDialogKinds === undefined
      ? {}
      : { supportedDialogKinds: input.supportedDialogKinds }),
    ...(input.settings?.binaryPath
      ? { pathToClaudeCodeExecutable: input.settings.binaryPath }
      : {}),
    ...(input.environment === undefined ? {} : { env: input.environment }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
    systemPrompt: {
      type: "preset" as const,
      preset: "claude_code" as const,
      append: [
        buildRuntimeInstructions({
          harness: "Claude Code",
          runtimePolicy: { cwd: input.cwd, workspace: input.workspace },
        }) +
          (input.mcpServers?.[CLAUDE_LIVERARY_MCP_SERVER] === undefined
            ? ""
            : LIVERARY_ORCHESTRATION_INSTRUCTIONS +
              CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS +
              CLAUDE_SEND_TO_USER_INSTRUCTIONS +
              (browserInstructions ? `\n${CLAUDE_BROWSER_INSTRUCTIONS}\n` : "") +
              (deviceInstructions
                ? `\n${LIVERARY_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH}\n`
                : "")),
        ...launchAppendSystemPrompt,
      ].join("\n\n"),
    },
    ...(deviceInstructions || browserInstructions || input.onStop !== undefined
      ? {
          hooks: {
            ...(deviceInstructions || browserInstructions
              ? {
                  SubagentStart: [
                    {
                      hooks: [
                        subagentInstructions(
                          [
                            ...(browserInstructions ? [CLAUDE_BROWSER_INSTRUCTIONS] : []),
                            ...(deviceInstructions
                              ? [LIVERARY_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH]
                              : []),
                          ].join("\n\n"),
                        ),
                      ],
                    },
                  ],
                }
              : {}),
            ...(input.onStop === undefined ? {} : { Stop: [{ hooks: [input.onStop] }] }),
          },
        }
      : {}),
    ...(pluginDirectories.length === 0
      ? {}
      : { plugins: pluginDirectories.map((path) => ({ type: "local" as const, path })) }),
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
  const additionalDirectories = [
    ...(input.cwd === null ? [] : [input.cwd]),
    ...(input.workspace?.extraRoots ?? []),
    ...(input.attachmentsDir === undefined ? [] : [input.attachmentsDir]),
    ...claudeLaunchArgDirectories(input.settings?.launchArgs),
  ];
  const withDirectories =
    additionalDirectories.length === 0 ? options : { ...options, additionalDirectories };
  return input.cwd === null ? withDirectories : { ...withDirectories, cwd: input.cwd };
}

/**
 * Checks the append launch arguments the way the Claude CLI would and reads the
 * file (leading ~ expanded) relative to the thread's cwd. makeClaudeQueryOptions
 * folds these flags out of extraArgs, so a value the CLI would have rejected has
 * to be rejected here or it silently disappears.
 */
export const readClaudeAppendSystemPromptFile = Effect.fnUntraced(function* (input: {
  readonly settings: ClaudeSettings | undefined;
  readonly cwd: string | null;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.settings === undefined) return undefined;
  const flags = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // parseCliArgs gives null for a flag with no following value. An explicit
  // `--append-system-prompt ""` is a value the CLI accepts, so it stays.
  if (flags["append-system-prompt"] === null) {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt",
    });
  }
  const file = flags["append-system-prompt-file"];
  if (file === undefined) return undefined;
  // `--append-system-prompt-file=` is "" and names no file either.
  if (file === null || file === "") {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt-file",
    });
  }
  const filePath = input.path.resolve(
    input.cwd ?? ".",
    expandHomePath(file, yield* HostProcess.HomeDirectory),
  );
  return yield* input.fileSystem
    .readFileString(filePath)
    .pipe(
      Effect.mapError((cause) => new ClaudeAppendSystemPromptFileError({ path: filePath, cause })),
    );
});

const decodeClaudeLaunchArgSettings = Schema.decodeUnknownEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);

/**
 * Reads the --settings launch argument: a value starting with a brace is inline
 * JSON, anything else is a file path that expands a leading ~ and is otherwise
 * relative to the thread's cwd (the project or its worktree).
 * makeClaudeQueryOptions merges the result beneath Liverary's own settings.
 */
export const readClaudeLaunchArgSettings = Effect.fn("ClaudeAdapterV2.readLaunchArgSettings")(
  function* (input: {
    readonly settings: ClaudeSettings | undefined;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    if (input.settings === undefined) return undefined;
    const value = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags
      .settings;
    if (value === undefined) return undefined;
    const trimmed = value?.trim() ?? "";
    if (trimmed.length === 0) return yield* new ClaudeSettingsLaunchArgError({});
    // The CLI also wants a closing brace, but then malformed JSON, secrets included, would
    // become the file path in the error message.
    if (trimmed.startsWith("{")) {
      return (yield* decodeClaudeLaunchArgSettings(trimmed).pipe(
        Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ cause })),
      )) as ClaudeSdkSettings;
    }
    const filePath = input.path.resolve(
      input.cwd ?? ".",
      expandHomePath(trimmed, yield* HostProcess.HomeDirectory),
    );
    return (yield* input.fileSystem.readFileString(filePath).pipe(
      Effect.flatMap(decodeClaudeLaunchArgSettings),
      Effect.mapError((cause) => new ClaudeSettingsLaunchArgError({ path: filePath, cause })),
    )) as ClaudeSdkSettings;
  },
);

export const CLAUDE_LIVERARY_MCP_TOOL_WILDCARD = "mcp__liverary__*";

// Keep in sync with OrchestratorToolkit Tool.Readonly annotations; ClaudeAdapterV2.test.ts checks this.
export const CLAUDE_READ_ONLY_LIVERARY_MCP_ALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__liverary__orchestrator_capabilities",
  "mcp__liverary__list_scheduled_tasks",
  "mcp__liverary__liverary_background_wait",
  "mcp__liverary__liverary_thread_list",
  "mcp__liverary__liverary_thread_wait",
  "mcp__liverary__liverary_worktree_status",
  "mcp__liverary__liverary_worktree_list",
  "mcp__liverary__liverary_project_list",
  "mcp__liverary__liverary_project_read",
  "mcp__liverary__liverary_thread_search",
  "mcp__liverary__liverary_preview_list",
  "mcp__liverary__liverary_environment_read",
  "mcp__liverary__liverary_environment_links",
  "mcp__liverary__liverary_mcp_servers_read",
  "mcp__liverary__liverary_theme_read",
  "mcp__liverary__html_preview",
  "mcp__liverary__html_render",
  "mcp__liverary__send_to_user",
  "mcp__liverary__liverary_submit_output",
];

// The name this adapter registers Liverary's MCP server under, and so the one Claude gives for it.
export const CLAUDE_LIVERARY_MCP_SERVER = "liverary";

// request_secret can wait an hour; exceed Claude's default 60 s timeout.
export const CLAUDE_LIVERARY_MCP_TOOL_TIMEOUT_MS = 65 * 60 * 1_000;

// allowedTools pre-approves calls; tools controls availability. Pre-approve Liverary tools for headless modes,
// limited to annotated read-only tools in read-only sandboxes.

export function claudeMcpQueryOverrides(input: {
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly readOnlySandbox: boolean;
  readonly allowedTools?: ReadonlyArray<string>;
}): {
  readonly allowedTools?: ReadonlyArray<string>;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly sdkSettings?: ClaudeSdkSettings;
} {
  const session = input.mcpSession;
  if (session === undefined) {
    return input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools };
  }
  const tools = session.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  const mcpAllowedTools = input.readOnlySandbox
    ? CLAUDE_READ_ONLY_LIVERARY_MCP_ALLOWED_TOOLS
    : [CLAUDE_LIVERARY_MCP_TOOL_WILDCARD];
  // The user's servers are not pre-approved: full access already skips the
  // prompt, so an allow rule would only bypass the modes that ask to approve.
  return {
    allowedTools: Array.from(new Set([...(input.allowedTools ?? []), ...mcpAllowedTools])),
    mcpServers: {
      ...claudeUserMcpServers(tools.servers),
      [CLAUDE_LIVERARY_MCP_SERVER]: {
        type: "http",
        url: session.endpoint,
        headers: {
          Authorization: session.authorizationHeader,
        },
        timeout: CLAUDE_LIVERARY_MCP_TOOL_TIMEOUT_MS,
      },
    },
    ...claudeToolSwitchSettings(tools),
  };
}

function claudeToolSwitchSettings(tools: McpProviderSession.McpProviderSessionTools) {
  const serversOff = tools.disabledAgentMcpServers ?? [];
  if (tools.disabledSkills.length === 0 && serversOff.length === 0) return {};
  return {
    sdkSettings: {
      // The flag-settings layer outranks the user's and project's
      // settings files, so an "off" here hides the skill from both the
      // model and the slash menu whatever those files say.
      ...(tools.disabledSkills.length === 0
        ? {}
        : {
            skillOverrides: Object.fromEntries(
              tools.disabledSkills.map((name) => [name, "off" as const]),
            ),
          }),
      // Claude merges this list from every settings source, so a server from `.claude.json`, a
      // repository's `.mcp.json` or a plugin stays out without editing that file.
      ...(serversOff.length === 0
        ? {}
        : { deniedMcpServers: serversOff.map((serverName) => ({ serverName })) }),
    } satisfies ClaudeSdkSettings,
  };
}

function claudeUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
): NonNullable<ClaudeQueryOptions["mcpServers"]> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.transport.type === "stdio"
        ? {
            type: "stdio" as const,
            command: server.transport.command,
            args: [...server.transport.args],
            env: mcpServerVariableRecord(server.transport.env),
          }
        : claudeHttpMcpServer(server.transport),
    ]),
  );
}

type ClaudeHttpMcpServer = Extract<
  NonNullable<ClaudeQueryOptions["mcpServers"]>[string],
  { type: "http" }
>;

/**
 * The CLI reads a pre-registered OAuth client from `oauth` (`claude mcp add --client-id` writes
 * the same shape), though the SDK's config type does not list it yet.
 */
function claudeHttpMcpServer(transport: Extract<ResolvedMcpServer["transport"], { type: "http" }>) {
  const { oauth } = transport;
  return {
    type: "http" as const,
    url: transport.url,
    headers: mcpServerVariableRecord(transport.headers),
    ...(oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: oauth.clientId,
            ...(oauth.clientSecret?.value ? { clientSecret: oauth.clientSecret.value } : {}),
          },
        }),
  } as ClaudeHttpMcpServer;
}

const ClaudeRuntimeSandboxPolicyKind = Schema.Struct({
  type: Schema.Literals(["dangerFullAccess", "externalSandbox", "readOnly", "workspaceWrite"]),
});
type ClaudeRuntimeSandboxPolicy = typeof ClaudeRuntimeSandboxPolicyKind.Type;
type ClaudeRuntimeSandboxPolicyKindName = ClaudeRuntimeSandboxPolicy["type"];
const isClaudeRuntimeSandboxPolicyKind = Schema.is(ClaudeRuntimeSandboxPolicyKind);

const ClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.Struct({
  type: Schema.Literal("readOnly"),
  access: Schema.Struct({
    type: Schema.Literal("fullAccess"),
  }),
});
const isClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.is(
  ClaudeRuntimeReadOnlyFullAccessSandboxPolicy,
);

export function sandboxPolicyKindForClaudeRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): ClaudeRuntimeSandboxPolicyKindName | undefined {
  return runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeSandboxPolicyKind(runtimePolicy.sandboxPolicy)
    ? runtimePolicy.sandboxPolicy.type
    : undefined;
}

function readOnlyPolicyAllowsGlobalReads(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): boolean {
  return (
    runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeReadOnlyFullAccessSandboxPolicy(runtimePolicy.sandboxPolicy)
  );
}

export function permissionModeForClaudeRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): PermissionMode {
  if (runtimePolicy.interactionMode === "plan") {
    return "plan";
  }
  if (runtimePolicy.approvalPolicy === "never") {
    switch (sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy)) {
      case "readOnly":
        return "dontAsk";
      case "dangerFullAccess":
      case "externalSandbox":
        return "bypassPermissions";
      case "workspaceWrite":
      case undefined:
        return runtimePolicy.runtimeMode === "approval-required"
          ? "dontAsk"
          : runtimePolicy.runtimeMode === "auto-accept-edits"
            ? "acceptEdits"
            : "bypassPermissions";
    }
  }
  if (runtimePolicy.approvalPolicy !== undefined && runtimePolicy.approvalPolicy !== "never") {
    return "default";
  }

  switch (sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy)) {
    case "readOnly":
      return "dontAsk";
    case "dangerFullAccess":
      return runtimePolicy.runtimeMode === "approval-required" ? "default" : "bypassPermissions";
    case "externalSandbox":
    case "workspaceWrite":
    case undefined:
      break;
  }

  switch (runtimePolicy.runtimeMode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
  }
}

export interface ClaudeRuntimeQueryPolicy {
  readonly permissionMode: PermissionMode;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly allowDangerouslySkipPermissions?: true;
  readonly installPermissionCallback: boolean;
}

export interface ClaudeBypassAvailability {
  readonly bypassDisabled: boolean;
  readonly autoDisabled: boolean;
  /** The settings that turn auto mode off; the broadest one when several do. */
  readonly autoDisabledBy?: ProviderRuntimeModeLimitReason;
}

const CLAUDE_BYPASS_FULLY_AVAILABLE: ClaudeBypassAvailability = {
  bypassDisabled: false,
  autoDisabled: false,
};

export function claudeRuntimeQueryPolicyForRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  availability: ClaudeBypassAvailability = CLAUDE_BYPASS_FULLY_AVAILABLE,
): ClaudeRuntimeQueryPolicy {
  const requestedMode = permissionModeForClaudeRuntimePolicy(runtimePolicy);
  const downgraded = requestedMode === "bypassPermissions" && availability.bypassDisabled;
  const permissionMode = downgraded
    ? availability.autoDisabled
      ? "default"
      : "auto"
    : requestedMode;
  const readOnlyTools =
    sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy) === "readOnly"
      ? CLAUDE_READ_ONLY_ALLOWED_TOOLS
      : undefined;
  const allowedTools =
    readOnlyTools !== undefined && readOnlyPolicyAllowsGlobalReads(runtimePolicy)
      ? readOnlyTools
      : undefined;
  // acceptEdits approves edits before the callback; the callback must ask for everything else.
  // Auto sends back what its review leaves open, and every tool where Claude cannot run in Auto.
  const installPermissionCallback =
    downgraded ||
    permissionMode === "auto" ||
    (runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" ||
        runtimePolicy.runtimeMode === "auto-accept-edits"
      : runtimePolicy.approvalPolicy !== "never");

  if (permissionMode === "plan") {
    return {
      permissionMode,
      ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      // Claude routes Plan-mode writes to the callback even in Auto or Full access.
      installPermissionCallback: true,
    };
  }

  return {
    permissionMode,
    ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    installPermissionCallback,
  };
}

const ClaudeBypassSettings = Schema.StructWithRest(
  Schema.Struct({
    disableAutoMode: Schema.optionalKey(Schema.Literals(["disable", false])),
    permissions: Schema.optionalKey(
      Schema.StructWithRest(
        Schema.Struct({
          disableBypassPermissionsMode: Schema.optionalKey(Schema.Literals(["disable", false])),
          disableAutoMode: Schema.optionalKey(Schema.Literals(["disable", false])),
        }),
        [Schema.Record(Schema.String, Schema.Unknown)],
      ),
    ),
  }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);
const decodeClaudeBypassSettings = Schema.decodeUnknownEffect(
  fromLenientJson(ClaudeBypassSettings),
);
const decodeClaudeLaunchArgBypassSettings = Schema.decodeUnknownEffect(ClaudeBypassSettings);

function claudeSdkBypassSettings(settings: typeof ClaudeBypassSettings.Type) {
  const { disableAutoMode, permissions, ...rest } = settings;
  const {
    disableBypassPermissionsMode,
    disableAutoMode: nestedAutoMode,
    ...permissionRest
  } = permissions ?? {};
  return {
    ...rest,
    ...(disableAutoMode === "disable" ? { disableAutoMode } : {}),
    ...(permissions
      ? {
          permissions: {
            ...permissionRest,
            ...(disableBypassPermissionsMode === "disable" ? { disableBypassPermissionsMode } : {}),
            ...(nestedAutoMode === "disable" ? { disableAutoMode: nestedAutoMode } : {}),
          },
        }
      : {}),
  };
}

// --settings travels to the SDK as options.settings, whose type only allows "disable".
// Shapes the schema rejects keep their current pass-through; resolveBypassAvailability
// already treats them as a bypass failure.
const decodeClaudeLaunchArgBypassSettingsOption = Schema.decodeUnknownOption(ClaudeBypassSettings);
export function claudeSdkLaunchArgSettings(settings: ClaudeSdkSettings): ClaudeSdkSettings {
  const decoded = decodeClaudeLaunchArgBypassSettingsOption(settings);
  return Option.isNone(decoded)
    ? settings
    : (claudeSdkBypassSettings(decoded.value) as ClaudeSdkSettings);
}

/** --settings with the thread's skill switches on top: a skill either one turns off stays off. */
export function withThreadSkillSettings(
  launch: ClaudeSdkSettings | undefined,
  thread: ClaudeSdkSettings | undefined,
): ClaudeSdkSettings | undefined {
  if (launch === undefined || thread === undefined) return launch ?? thread;
  return {
    ...launch,
    ...thread,
    skillOverrides: { ...launch.skillOverrides, ...thread.skillOverrides },
    ...(launch.deniedMcpServers === undefined && thread.deniedMcpServers === undefined
      ? {}
      : {
          deniedMcpServers: [
            ...(launch.deniedMcpServers ?? []),
            ...(thread.deniedMcpServers ?? []),
          ],
        }),
  };
}

function claudeBypassAvailability(
  settings: typeof ClaudeBypassSettings.Type,
): ClaudeBypassAvailability {
  return {
    bypassDisabled: settings.permissions?.disableBypassPermissionsMode === "disable",
    autoDisabled:
      settings.disableAutoMode === "disable" || settings.permissions?.disableAutoMode === "disable",
  };
}

const CLAUDE_AUTO_DISABLED_BY_ORDER = [
  "managed-settings",
  "user-settings",
  "project-settings",
] as const satisfies ReadonlyArray<ProviderRuntimeModeLimitReason>;

/**
 * Which of Claude's permission modes its settings turn off for `cwd`, read from the settings
 * files without starting Claude. A setting cannot say what Claude decides at start-up, so a mode
 * reported available here can still be refused.
 */
export const resolveClaudeModeAvailability = Effect.fn("ClaudeAdapterV2.resolveModeAvailability")(
  function* (input: {
    readonly settings: ClaudeSettings;
    readonly homePath: string;
    /** The SDK's user source is the host's home, so a custom one is read here. */
    readonly customHome: boolean;
    readonly cwd: string | null;
    readonly fileSystem: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    const { fileSystem, path, homePath, customHome, cwd } = input;
    const readBypassSettings = (filePath: string) =>
      fileSystem.readFileString(filePath).pipe(
        Effect.flatMap(decodeClaudeBypassSettings),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed({})),
      );
    // resolveSettings does not initialize remote-cache eligibility in the SDK host.
    // Keep the payload intact so the SDK also honors managedSourcesBehavior.
    const remote = yield* readBypassSettings(path.join(homePath, "remote-settings.json"));
    const home = customHome ? yield* readBypassSettings(path.join(homePath, "settings.json")) : {};
    const resolved = yield* Effect.tryPromise({
      try: () =>
        resolveClaudeSettings({
          ...(cwd === null ? {} : { cwd }),
          settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          serverManagedSettings: claudeSdkBypassSettings(remote),
        }),
      catch: (cause) => queryRunnerError(cause, "resolveSettings"),
    });
    const launchArgSettings = yield* readClaudeLaunchArgSettings({
      settings: input.settings,
      cwd,
      fileSystem,
      path,
    });
    const launch = yield* decodeClaudeLaunchArgBypassSettings(launchArgSettings ?? {});
    const sources = [resolved.effective, home, remote, launch].map(claudeBypassAvailability);
    const autoDisabledBy = new Set<ProviderRuntimeModeLimitReason>();
    if (claudeBypassAvailability(remote).autoDisabled) autoDisabledBy.add("managed-settings");
    // Liverary's own launch arguments and a custom Claude home are the person's, like user settings.
    if ([home, launch].some((source) => claudeBypassAvailability(source).autoDisabled)) {
      autoDisabledBy.add("user-settings");
    }
    for (const { source, settings } of resolved.sources) {
      if (!claudeBypassAvailability(settings).autoDisabled) continue;
      autoDisabledBy.add(
        source === "managed"
          ? "managed-settings"
          : source === "user"
            ? "user-settings"
            : source === "project" || source === "local"
              ? "project-settings"
              : "settings",
      );
    }
    const autoDisabled = sources.some((source) => source.autoDisabled);
    return {
      bypassDisabled: sources.some((source) => source.bypassDisabled),
      autoDisabled,
      ...(autoDisabled
        ? {
            autoDisabledBy:
              CLAUDE_AUTO_DISABLED_BY_ORDER.find((reason) => autoDisabledBy.has(reason)) ??
              ("settings" as const),
          }
        : {}),
    } satisfies ClaudeBypassAvailability;
  },
);

/**
 * What a thread shows when it was asked for Auto and Claude is not running in it. The row shows
 * one line, so the consequence and the reason come first.
 */
export function claudeAutoModeUnavailableNotice(
  reason: ProviderRuntimeModeLimitReason | undefined,
): string {
  const switchMode = "Switch this thread to Supervised or Auto-accept edits";
  switch (reason) {
    case "managed-settings":
      return `Asking about each action: your organization's Claude settings turn auto mode off. ${switchMode}.`;
    case "user-settings":
      return `Asking about each action: your Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "project-settings":
      return `Asking about each action: this project's Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "settings":
      return `Asking about each action: Claude's settings turn auto mode off. ${switchMode}, or change the setting.`;
    case undefined:
      return `Asking about each action: Claude's auto mode is unavailable here, and Claude did not say why. Some models have none. ${switchMode}, or try another model.`;
  }
}

function claudeRuntimeQueryPolicyKey(policy: ClaudeRuntimeQueryPolicy): string {
  return JSON.stringify({
    permissionMode: policy.permissionMode,
    tools: policy.tools,
    allowedTools: policy.allowedTools,
    allowDangerouslySkipPermissions: policy.allowDangerouslySkipPermissions,
    installPermissionCallback: policy.installPermissionCallback,
  });
}

// Live-query reuse must include MCP pre-approvals, which can differ for the same policy key.
export function claudeEffectiveQueryPolicyKey(
  queryPolicy: ClaudeRuntimeQueryPolicy,
  mcpOverrides: {
    readonly allowedTools?: ReadonlyArray<string>;
    readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
    readonly sdkSettings?: ClaudeSdkSettings;
  },
  // Folders are fixed when a query starts, so a changed list needs a new one.
  workspace?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["workspace"],
): string {
  return JSON.stringify({
    workspace,
    runtimePolicy: claudeRuntimeQueryPolicyKey({
      ...queryPolicy,
      ...(mcpOverrides.allowedTools === undefined
        ? {}
        : { allowedTools: mcpOverrides.allowedTools }),
    }),
    mcpServers: mcpOverrides.mcpServers,
    // Skill switches load at process start, so a change reopens the query.
    sdkSettings: mcpOverrides.sdkSettings,
  });
}

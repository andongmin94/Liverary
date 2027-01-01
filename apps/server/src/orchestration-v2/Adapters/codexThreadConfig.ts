import { mcpServerVariableRecord, type ResolvedMcpServer } from "@liverary/contracts/agentTools";
import type { ThreadId } from "@liverary/contracts/baseSchemas";
import type * as Schema from "effect/Schema";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as McpProviderSession from "@liverary/provider-core/server/mcpSession";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";

/** MCP startup grace in milliseconds; the 1 s default excludes cold npx/uvx servers from the first model request. */
export const CODEX_THREAD_CONFIG = {
  "tools.update_plan.enabled": true,
  mcp_optional_startup_grace_ms: 10_000,
  // Tool calls stop waiting on the detailed reasoning summary. Codex applies it only to its
  // built-in OpenAI provider and sends each summary section whole, not as token deltas.
  "features.concurrent_reasoning_summaries": true,
} as const;

// Without this feature Codex ignores tools/list_changed, so a thread keeps the MCP tools it started
// with. It is under development, so Codex would warn about it on every thread.
const CODEX_MCP_TOOL_REFRESH_CONFIG = {
  "features.mcp_tool_list_changed": true,
  suppress_unstable_features_warning: true,
} as const;

// Codex compacts beside the turn and swaps the result in at a step boundary, keeping what came
// after its cut. It decides when to start and drops a result the thread has moved past. The
// feature is under development, so Codex would warn about it on every thread.
const CODEX_BACKGROUND_COMPACTION_CONFIG = {
  "features.async_compaction": true,
  suppress_unstable_features_warning: true,
} as const;

// Codex starts compacting at 65% of the context window and has to stop the turn for it at 90%.
// Starting at 85% compacts about as rarely as the 90% limit and still finishes beside the turn;
// at 90% it would never run in the background. Codex 0.162 and the first 0.163 prereleases fail
// to load a thread whose feature is a table.
const CODEX_LATE_BACKGROUND_COMPACTION_CONFIG = {
  ...CODEX_BACKGROUND_COMPACTION_CONFIG,
  "features.async_compaction": { enabled: true, model_async_compact_threshold_percent: 85 },
} as const;

// request_secret can wait an hour; keep Codex's MCP timeout above that.
const CODEX_LIVERARY_MCP_TOOL_TIMEOUT_SEC = 65 * 60;
export const CODEX_LIVERARY_MCP_SERVER = "liverary";
// Holds Liverary tools Codex must call directly, never from Code Mode. Calls arrive as
// `liverary-direct.<tool>`; liveraryMcpToolPresentation.ts must keep resolving that form.
export const CODEX_LIVERARY_DIRECT_MCP_SERVER = "liverary-direct";
// The names this adapter registers Liverary's MCP server under, and so the ones Codex gives for it.
export const CODEX_LIVERARY_MCP_SERVERS: ReadonlySet<string> = new Set([
  CODEX_LIVERARY_MCP_SERVER,
  CODEX_LIVERARY_DIRECT_MCP_SERVER,
]);
const CODEX_DIRECT_ONLY_LIVERARY_TOOLS = [...McpProviderSession.CODEX_DIRECT_ONLY_LIVERARY_TOOLS];

/**
 * A command and its arguments, one per line, where a package runner starts the Playwright or Chrome
 * DevTools MCP server itself: only flags without a value stand before the package. A gateway that
 * gets the package as an argument, or as the value of an option, is another server.
 */
const BROWSER_MCP_START =
  /^(?:.*[\\/])?(?:npx|bunx|(?:pnpm|yarn)\ndlx|npm\nexec)\n(?:(?:-y|--yes|-q|--quiet|--bun|--)\n)*(?:@playwright\/mcp|chrome-devtools-mcp)(?:@[\w.^~-]+)?(?:\n|$)/;
/**
 * Codex saves a server's tool list under its env and then starts it only when an agent calls it,
 * but a thread's id in the env hides that list from every other thread. These two never read the
 * id. All others keep it: servers made for Liverary read it, and it ties a dev server that one of
 * them starts to its thread.
 */
const isBrowserMcpServer = (server: { readonly command?: unknown; readonly args?: unknown }) =>
  Array.isArray(server.args) &&
  BROWSER_MCP_START.test(
    [String(server.command).replace(/\.(?:cmd|exe)$/, ""), ...server.args].join("\n"),
  );

/** One number per thread. Entries are never removed, so no number is given twice. */
const browserThreads = new Map<ThreadId, number>();
/**
 * Keeps a browser server private to its thread, as the id does for the others. Codex shares a
 * server that speaks MCP 2026-07-28 between threads with equal settings for it. The start limit
 * counts for that, but not for the saved list, so each thread adds its number in microseconds to
 * the limit its config sets, or to Codex's 30 seconds.
 */
const ownStartLimit = (threadId: ThreadId, seconds = 30) => {
  const number = browserThreads.get(threadId) ?? browserThreads.size + 1;
  browserThreads.set(threadId, number);
  return seconds + number / 1e6;
};

export interface CodexMcpServerNames {
  /** The stdio servers, the ones Codex starts per thread. */
  readonly stdio: ReadonlyArray<string>;
  /** The browser servers, with the start limit in seconds that their config sets. */
  readonly browsers?: ReadonlyMap<string, number | undefined>;
  /** Every server, the ones a per-name override can reach. */
  readonly all: ReadonlyArray<string>;
  /**
   * The config was read and leaves `model_auto_compact_token_limit` unset. Codex stops the turn
   * to compact at that limit, so a background start above it would never run.
   */
  readonly defaultCompactLimit: boolean;
}

export const NO_CODEX_MCP_SERVER_NAMES: CodexMcpServerNames = {
  stdio: [],
  all: [],
  defaultCompactLimit: false,
};

/** Names of the MCP servers in a `config/read` config. */
export function codexMcpServerNames(config: {
  readonly mcp_servers?: unknown;
  readonly model_auto_compact_token_limit?: number | null;
}): CodexMcpServerNames {
  const defaultCompactLimit = config.model_auto_compact_token_limit == null;
  const mcpServers = config.mcp_servers;
  if (mcpServers === null || typeof mcpServers !== "object")
    return { ...NO_CODEX_MCP_SERVER_NAMES, defaultCompactLimit };
  // Codex splits config override keys on every dot.
  const entries = Object.entries(mcpServers).filter(
    ([name, server]) => !name.includes(".") && server !== null && typeof server === "object",
  );
  return {
    stdio: entries
      .filter(([, server]) => typeof Reflect.get(server, "command") === "string")
      .map(([name]) => name),
    browsers: new Map(
      entries
        .filter(([, server]) => isBrowserMcpServer(server))
        .map(([name, server]) => [
          name,
          Reflect.get(server, "startup_timeout_sec") ??
            (Reflect.get(server, "startup_timeout_ms") / 1000 || undefined),
        ]),
    ),
    all: entries.map(([name]) => name),
    defaultCompactLimit,
  };
}

export function codexThreadRuntimeParams(input: {
  readonly threadId: ThreadId | null;
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly mcpServerNames?: CodexMcpServerNames;
  readonly modelSelection?: { readonly model: string };
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly reasoningEffort?: string | undefined;
  readonly backgroundCompaction: boolean;
  readonly lateBackgroundCompaction: boolean;
  readonly mcpToolRefresh: boolean;
}): {
  readonly cwd?: string;
  readonly model?: string;
  readonly config: Readonly<Record<string, Schema.Json>>;
} {
  const { mcpSession, threadId } = input;
  const liveraryServer =
    mcpSession === undefined
      ? undefined
      : {
          url: mcpSession.endpoint,
          tool_timeout_sec: CODEX_LIVERARY_MCP_TOOL_TIMEOUT_SEC,
          http_headers: { Authorization: mcpSession.authorizationHeader },
        };
  const tools = mcpSession?.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  const mcpServerConfig: Record<string, Schema.Json> =
    liveraryServer === undefined
      ? {}
      : {
          // Override only Liverary's servers so launch-argument MCP servers survive;
          // the user's servers go in the same way, one key each.
          ...codexUserMcpServers(tools.servers, threadId, input.mcpServerNames),
          [`mcp_servers.${CODEX_LIVERARY_MCP_SERVER}`]: {
            ...liveraryServer,
            disabled_tools: CODEX_DIRECT_ONLY_LIVERARY_TOOLS,
          },
          // Code Mode runs a blocking wait or delegate wait as a nested call, and the model
          // keeps polling it. A second, direct-only registration makes it a plain tool call.
          [`mcp_servers.${CODEX_LIVERARY_DIRECT_MCP_SERVER}`]: {
            ...liveraryServer,
            http_headers: {
              ...liveraryServer.http_headers,
              [McpProviderSession.MCP_DIRECT_TOOLS_HEADER]: "1",
            },
            enabled_tools: CODEX_DIRECT_ONLY_LIVERARY_TOOLS,
            omit_tools_from: ["code_mode", "deferred"],
          },
        };
  return {
    ...(input.runtimePolicy?.cwd == null ? {} : { cwd: input.runtimePolicy.cwd }),
    ...(input.modelSelection === undefined ? {} : { model: input.modelSelection.model }),
    config: {
      ...CODEX_THREAD_CONFIG,
      ...(input.mcpToolRefresh ? CODEX_MCP_TOOL_REFRESH_CONFIG : {}),
      ...(!input.backgroundCompaction
        ? {}
        : input.lateBackgroundCompaction && input.mcpServerNames?.defaultCompactLimit === true
          ? CODEX_LATE_BACKGROUND_COMPACTION_CONFIG
          : CODEX_BACKGROUND_COMPACTION_CONFIG),
      ...(input.reasoningEffort === undefined
        ? {}
        : { model_reasoning_effort: input.reasoningEffort }),
      // One app-server serves many threads, so the id goes in per-thread shell config, not its env.
      ...(threadId === null
        ? {}
        : {
            [`shell_environment_policy.set.${PortScanner.AGENT_THREAD_ENV}`]: threadId,
            // The workspace's own variables, such as the GitHub login for its repository. Protocol
            // logging redacts keys that end in a secret's name, as `GH_TOKEN` does.
            ...Object.fromEntries(
              Object.entries(ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy)).map(
                ([name, value]) => [`shell_environment_policy.set.${name}`, value],
              ),
            ),
            // Codex starts the user's stdio MCP servers per thread, outside the shell policy.
            ...Object.fromEntries(
              (input.mcpServerNames?.stdio ?? [])
                // Codex can apply overlapping parent and child overrides in either order.
                .filter((name) => !Object.hasOwn(mcpServerConfig, `mcp_servers.${name}`))
                .flatMap((name) => [
                  input.mcpServerNames?.browsers?.has(name)
                    ? [
                        `mcp_servers.${name}.startup_timeout_sec`,
                        ownStartLimit(threadId, input.mcpServerNames.browsers.get(name)),
                      ]
                    : [`mcp_servers.${name}.env.${PortScanner.AGENT_THREAD_ENV}`, threadId],
                  // Codex gives each one a process group of its own; this tells its ports apart.
                  [`mcp_servers.${name}.env.${PortScanner.AGENT_MCP_SERVER_ENV}`, "1"],
                ]),
            ),
          }),
      ...mcpServerConfig,
      // A partial entry for a server Codex has no definition of fails the thread, so only the
      // names its config defines are switched off.
      ...Object.fromEntries(
        (tools.disabledAgentMcpServers ?? [])
          .filter(
            (name) =>
              (input.mcpServerNames?.all ?? []).includes(name) &&
              !Object.hasOwn(mcpServerConfig, `mcp_servers.${name}`),
          )
          .map((name) => [`mcp_servers.${name}.enabled`, false]),
      ),
      // Thread config is Codex's session-flags layer, which its skill rules
      // read alongside the user's config.toml; a later name rule wins.
      ...(tools.disabledSkills.length === 0
        ? {}
        : {
            skills: {
              config: tools.disabledSkills.map((name) => ({ name, enabled: false })),
            },
          }),
    },
  };
}

// What Codex passes on to a command server; it keeps the rest of its environment to itself.
// https://github.com/openai/codex/blob/main/codex-rs/rmcp-client/src/utils.rs
const CODEX_MCP_SERVER_VARIABLES =
  /^(?:HOME|LOGNAME|PATH|SHELL|USER|__CF_USER_TEXT_ENCODING|LANG|LC_ALL|TERM|TMPDIR|TZ|PATHEXT|COMSPEC|SYSTEMROOT|SYSTEMDRIVE|USERNAME|USERDOMAIN|USERPROFILE|HOMEDRIVE|HOMEPATH|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMW6432|PROGRAMDATA|LOCALAPPDATA|APPDATA|TEMP|TMP|POWERSHELL|PWSH)$/i;
export const codexMcpServerEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(([name]) => CODEX_MCP_SERVER_VARIABLES.test(name)),
  );

/** The user's MCP servers as `mcp_servers.<name>` keys, which leave other servers alone. */
function codexUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
  threadId: ThreadId | null,
  codexServers: CodexMcpServerNames | undefined,
): Record<string, Schema.Json> {
  // Codex refuses a command and a URL merged under one name, so its own entry wins there.
  const mergeable = servers.filter(
    ({ name, transport }) =>
      !codexServers?.all.includes(name) ||
      codexServers.stdio.includes(name) === (transport.type === "stdio"),
  );
  return Object.fromEntries(
    mergeable.map((server) => [
      `mcp_servers.${server.name}`,
      server.transport.type === "stdio"
        ? {
            command: server.transport.command,
            args: [...server.transport.args],
            env: {
              ...mcpServerVariableRecord(server.transport.env),
              ...(threadId === null
                ? {}
                : {
                    ...(isBrowserMcpServer(server.transport) && !server.eager
                      ? {}
                      : { [PortScanner.AGENT_THREAD_ENV]: threadId }),
                    [PortScanner.AGENT_MCP_SERVER_ENV]: "1",
                  }),
            },
            ...(threadId !== null && isBrowserMcpServer(server.transport) && !server.eager
              ? { startup_timeout_sec: ownStartLimit(threadId) }
              : {}),
          }
        : {
            url: server.transport.url,
            http_headers: mcpServerVariableRecord(server.transport.headers),
            ...(server.transport.oauth === undefined
              ? {}
              : {
                  oauth: {
                    client_id: server.transport.oauth.clientId,
                    ...(server.transport.oauth.clientSecret?.value
                      ? { client_secret: server.transport.oauth.clientSecret.value }
                      : {}),
                  },
                }),
          },
    ]),
  );
}

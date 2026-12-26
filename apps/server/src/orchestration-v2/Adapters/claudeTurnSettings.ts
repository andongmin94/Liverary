import {
  resolveSettings as resolveClaudeSettings,
  type Settings as ClaudeSdkSettings,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings, ModelSelection } from "@liverary/contracts";
import { fromLenientJson } from "@liverary/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { compileClaudeModelSelection } from "../../claudeModelOptions.ts";
import { claudeLocalSettingsDirectory } from "../../provider/Drivers/ClaudeHome.ts";
import { queryRunnerError } from "./ClaudeAgentSdkQueryRunner.ts";

const ClaudePromptCacheTtl = Schema.Literals(["5m", "1h"]);
const decodeClaudePromptCacheTtl = Schema.decodeUnknownOption(ClaudePromptCacheTtl);
// Claude Code's notice when the organization restricts the picked model; the SDK types omit it.
const decodeClaudeSubagentCacheSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ subagentPromptCacheTtl: Schema.optionalKey(ClaudePromptCacheTtl) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
export const decodeClaudeCompactSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({
      autoCompactEnabled: Schema.optionalKey(Schema.Unknown),
      precomputeCompactionEnabled: Schema.optionalKey(Schema.Unknown),
      autoCompactWindow: Schema.optionalKey(Schema.Unknown),
      modelSettings: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const decodeClaudeCompactWindow = Schema.decodeUnknownOption(Schema.Int);
const decodeClaudeEnvSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

// Claude Code's auto tool search sends every MCP schema in full while they fit under a share of the
// context window, which Liverary's tools do on 1M models. auto:0 already means on and auto:100 off.
function claudeToolSearchOverride(value: string | undefined): "true" | undefined {
  if (value === undefined) return undefined;
  if (value === "auto") return "true";
  if (!value.startsWith("auto:")) return undefined;
  const percent = parseClaudeInteger(value.slice("auto:".length));
  // Claude Code treats an unparsable auto:N as auto, and clamps N to 0..100.
  if (Number.isNaN(percent)) return "true";
  const clamped = Math.min(100, Math.max(0, percent));
  return clamped > 0 && clamped < 100 ? "true" : undefined;
}

// Claude Code 2.1.310's integer parsing for auto:N. Scientific notation counts only when it is an
// integer, grouped digits (1_000, 1,000, or 1 000) are joined, and anything else uses parseInt.
const CLAUDE_SCIENTIFIC_INTEGER = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const CLAUDE_GROUPED_INTEGER = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/;
function parseClaudeInteger(text: string): number {
  const value = text.trim();
  if (value.length <= 32 && CLAUDE_SCIENTIFIC_INTEGER.test(value)) {
    const number = Number(value);
    return Number.isInteger(number) ? number : Number.NaN;
  }
  if (value.length <= 32 && CLAUDE_GROUPED_INTEGER.test(value)) {
    return Number.parseInt(value.replace(/[_,\u00A0\u202F ]/g, ""), 10);
  }
  return Number.parseInt(value, 10);
}

// Claude Code's isEnvTruthy.
function isClaudeEnvTruthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

// Claude Code reads token-count env values like "400k" or "1M": trimmed, optional k/m multiplier.
const parseClaudeEnvTokenCount = (value: string) => {
  const trimmed = value.trim();
  const suffix = trimmed.slice(-1).toLowerCase();
  const multiplier = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
  return Number(multiplier === 1 ? trimmed : trimmed.slice(0, -1)) * multiplier;
};

export function makeClaudeTurnSettings({
  platform,
  resolveSettings,
  settings,
  environment,
  homePath,
  customHome,
  fileSystem,
  path,
}: {
  readonly platform: string;
  readonly resolveSettings: typeof resolveClaudeSettings;
  readonly settings: ClaudeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly homePath: string;
  readonly customHome: boolean;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  // Claude Code's own subagent TTL setting, in its precedence order. Unset or unreadable means
  // Anthropic's default applies.
  const resolveSubagentPromptCacheTtl = Effect.fn("ClaudeAdapter.resolveSubagentPromptCacheTtl")(
    function* (cwd: string | null, snapshot: SettingsSnapshot | undefined) {
      const fromEnvironment = decodeClaudePromptCacheTtl(
        environment.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL,
      );
      if (Option.isSome(fromEnvironment)) return fromEnvironment.value;
      const resolved = yield* Effect.tryPromise({
        try: () =>
          resolveSettings({
            ...(cwd === null ? {} : { cwd }),
            settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          }),
        catch: (cause) => queryRunnerError(cause, "resolveSettings"),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const home = customHome
        ? yield* (
            snapshot === undefined
              ? fileSystem.readFileString(path.join(homePath, "settings.json"))
              : Effect.succeed(snapshot.homeContent)
          ).pipe(
            Effect.flatMap(decodeClaudeSubagentCacheSettings),
            Effect.orElseSucceed(() => ({ subagentPromptCacheTtl: undefined })),
          )
        : undefined;
      return resolved?.effective.subagentPromptCacheTtl ?? home?.subagentPromptCacheTtl;
    },
  );

  const settingsFilesByPrecedence = Effect.fn("ClaudeAdapter.settingsFilesByPrecedence")(function* (
    cwd: string | null,
  ) {
    const localDirectory =
      cwd === null
        ? null
        : yield* claudeLocalSettingsDirectory(cwd).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
    return [
      ...(cwd === null || localDirectory === null
        ? []
        : [
            path.join(localDirectory, ".claude", "settings.local.json"),
            ...(localDirectory === cwd ? [] : [path.join(cwd, ".claude", "settings.local.json")]),
            path.join(cwd, ".claude", "settings.json"),
          ]),
      path.join(homePath, "settings.json"),
    ];
  });
  // Read a fresh snapshot per turn; settings can change while the SDK process stays alive.
  // Precedence: --settings > root local > cwd local > project > user > process environment.
  const readSettingsSnapshot = Effect.fn("ClaudeAdapter.readSettingsSnapshot")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const rawFiles = yield* Effect.forEach(
      yield* settingsFilesByPrecedence(cwd),
      (filePath) => fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined)),
      { concurrency: "unbounded" },
    );
    const contents = rawFiles.filter((raw): raw is string => raw !== undefined);
    const envSources = [
      launchArgSettings?.env,
      ...contents.map((raw) => Option.getOrUndefined(decodeClaudeEnvSettings(raw))?.env),
      environment,
    ];
    const readEnv = (name: string) => {
      for (const source of envSources) {
        const value = source?.[name];
        if (typeof value === "string") return value;
      }
      return undefined;
    };
    return { contents, readEnv, envSources, homeContent: rawFiles.at(-1) };
  });
  type SettingsSnapshot = Effect.Success<ReturnType<typeof readSettingsSnapshot>>;

  const mcpWaitVariables = [
    "MCP_TIMEOUT",
    "MCP_CONNECTION_NONBLOCKING",
    "MCP_CONNECT_TIMEOUT_MS",
    "CLAUDE_CODE_MCP_STARTUP_WAIT_MS",
  ];
  const hasMcpWait = (env: Readonly<Record<string, unknown>> | undefined) =>
    env !== undefined &&
    Object.keys(env).some(
      (name) =>
        env[name] !== undefined &&
        mcpWaitVariables.includes(platform === "win32" ? name.toUpperCase() : name),
    );
  const resolveStartupSettings = Effect.fn("ClaudeAdapter.resolveStartupSettings")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const snapshot = yield* readSettingsSnapshot(cwd, launchArgSettings);
    const { readEnv, envSources } = snapshot;
    return {
      toolSearchOverride: claudeToolSearchOverride(readEnv("ENABLE_TOOL_SEARCH")),
      snapshot,
      allowMcpRetry: !envSources.some(hasMcpWait),
    };
  });
  const resolveAutoCompactWindow = Effect.fn("ClaudeAdapter.resolveAutoCompactWindow")(function* (
    cwd: string | null,
    modelSelection: ModelSelection,
    launchArgSettings: ClaudeSdkSettings | undefined,
    snapshot: SettingsSnapshot | undefined,
  ) {
    const launchEnvString = (name: string) => {
      const value = launchArgSettings?.env?.[name];
      return typeof value === "string" ? value : undefined;
    };
    // Launch flags have highest precedence; return early without touching disk when compaction is off.
    if (
      isClaudeEnvTruthy(launchEnvString("DISABLE_COMPACT")) ||
      isClaudeEnvTruthy(launchEnvString("DISABLE_AUTO_COMPACT")) ||
      launchArgSettings?.autoCompactEnabled === false
    ) {
      return "";
    }
    const { contents, readEnv } = snapshot ?? (yield* readSettingsSnapshot(cwd, launchArgSettings));
    // With auto-compaction off Claude never compacts, so there is no threshold to report.
    if (
      isClaudeEnvTruthy(readEnv("DISABLE_COMPACT")) ||
      isClaudeEnvTruthy(readEnv("DISABLE_AUTO_COMPACT"))
    ) {
      return "";
    }
    const compactSources = [
      launchArgSettings,
      ...contents.map((raw) => Option.getOrUndefined(decodeClaudeCompactSettings(raw))),
    ];
    const explicitEnabled = compactSources.find(
      (entry) => typeof entry?.autoCompactEnabled === "boolean",
    );
    if (explicitEnabled?.autoCompactEnabled === false) return "";
    if (settings.autoCompactWindow !== "") return settings.autoCompactWindow;
    const validWindow = (value: unknown) => {
      const selected = Option.getOrUndefined(decodeClaudeCompactWindow(value));
      return typeof selected === "number" && selected >= 100_000 && selected <= 1_000_000
        ? String(selected)
        : undefined;
    };
    // Claude gives CLAUDE_CODE_AUTO_COMPACT_WINDOW precedence over the autoCompactWindow keys.
    const envValue = readEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    const envWindow =
      envValue === undefined ? undefined : validWindow(parseClaudeEnvTokenCount(envValue));
    if (envWindow !== undefined) return envWindow;
    const model = compileClaudeModelSelection(modelSelection).apiModelId.replace(/\[1m\]$/i, "");
    const windowFrom = (settings: unknown) => {
      if (typeof settings !== "object" || settings === null) return undefined;
      const models = Reflect.get(settings, "modelSettings");
      const modelSetting =
        typeof models === "object" && models !== null ? Reflect.get(models, model) : undefined;
      const modelWindow =
        typeof modelSetting === "object" && modelSetting !== null
          ? Reflect.get(modelSetting, "autoCompactWindow")
          : undefined;
      return modelWindow === "auto"
        ? ""
        : (validWindow(modelWindow) ?? validWindow(Reflect.get(settings, "autoCompactWindow")));
    };
    for (const entry of compactSources) {
      const value = windowFrom(entry);
      if (value !== undefined) return value;
    }
    return "";
  });
  return {
    readSettingsSnapshot,
    resolveSubagentPromptCacheTtl,
    resolveStartupSettings,
    hasMcpWait,
    resolveAutoCompactWindow,
  };
}

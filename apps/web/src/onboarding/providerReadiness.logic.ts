import { isProviderCheckPending } from "@liverary/client-runtime/state/provider-instance-display";
import type { ExecutionEnvironmentPlatformOs } from "@liverary/contracts/environment";
import type { ServerProvider } from "@liverary/contracts/server";
import { ClaudeSettings, CodexSettings, type ServerSettings } from "@liverary/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;

function quoteProviderBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (platform === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (platform === "windows") return `& '${binaryPath.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  if (platform === "darwin" || platform === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

export function getOnboardingProviderState(provider: ServerProvider | undefined) {
  if (provider === undefined) return "checking";
  if (!provider.enabled || provider.status === "disabled") return "disabled";
  if (isProviderCheckPending(provider)) return "checking";
  if (!provider.installed) return "install";
  if (provider.auth.status === "unauthenticated") return "signIn";
  if (provider.status === "ready") return "ready";
  return "attention";
}

// Claude Code and Codex sign in from a terminal command; Settings shows their standalone install.
const INSTALLABLE_DRIVERS = ["claudeAgent", "codex"] as const;

export type InstallableDriver = (typeof INSTALLABLE_DRIVERS)[number];

export function isInstallableDriver(driver: string): driver is InstallableDriver {
  return (INSTALLABLE_DRIVERS as ReadonlyArray<string>).includes(driver);
}

/** The terminal sign-in command for Claude Code and Codex; other agents have none. */
export function resolveOnboardingProviderLoginCommand(
  provider: ServerProvider,
  settings: ServerSettings,
  platform: ExecutionEnvironmentPlatformOs,
): string | null {
  if (!isInstallableDriver(provider.driver)) return null;
  const claude = provider.driver === "claudeAgent";
  const command = claude ? "claude" : "codex";
  const decodeSettings = claude ? decodeClaudeSettings : decodeCodexSettings;
  const config: Option.Option<{ readonly binaryPath: string }> = decodeSettings(
    settings.providerInstances[provider.instanceId]?.config ?? {},
  );
  const configuredPath = Option.getOrUndefined(config)?.binaryPath ?? command;
  const binaryPath =
    configuredPath === command ? (provider.resolvedBinaryPath ?? configuredPath) : configuredPath;
  return `${quoteProviderBinary(binaryPath, command, platform)} ${claude ? "auth login" : "login"}`;
}

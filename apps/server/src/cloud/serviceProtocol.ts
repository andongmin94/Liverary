import type { ServerSelfUpdateOutcome } from "@liverary/contracts/server";
import { isStableReleaseVersion } from "@liverary/shared/cliRelease";

// Protocol 4 launchers coordinate selection writes and reconcile the unit. A remote update
// replaces only the child, so an installed protocol-3 launcher stays until a local update or
// service install restarts the service.
export const SERVICE_LAUNCHER_PROTOCOL = 4 as const;
/** Launchers this runtime runs under. Protocol 3 has the same IPC and durable format, and
    refusing it stops every remote update until someone opens a shell on the host. */
export type SupportedLauncherProtocol = 3 | typeof SERVICE_LAUNCHER_PROTOCOL;
export const isSupportedLauncherProtocol = (
  protocol: unknown,
): protocol is SupportedLauncherProtocol =>
  protocol === 3 || protocol === SERVICE_LAUNCHER_PROTOCOL;
export const SERVICE_LAUNCHER_CONTEXT_ENV = "LIVERARY_SERVICE_LAUNCHER_CONTEXT";
export const SERVICE_ENV_FILE = "service.env";
export const SERVICE_STATE_FILE = "service-state.json";
/** Set by the unit or launch agent to its own file name, so the launcher can
    find the definition that started it. */
export const SERVICE_UNIT_ENV = "LIVERARY_BOOT_SERVICE_UNIT";
/** Written before explicit stop to distinguish shutdown from update handoff. */
export const SERVICE_STOP_MARKER_FILE = ".service-stopping";
/** Marks a repointed unit whose service still runs the old version; launcher startup clears it. */
export const SERVICE_RESTART_PENDING_FILE = ".restart-pending";
/** Held by a Windows launcher while it runs: Task Scheduler tracks only the task's console host. */
export const SERVICE_LAUNCHER_LOCK_FILE = "service-launcher.lock";
/** Held by a launcher while it has, or is about to start, a server: an SSH launch waits for that
    server instead of starting its own. Released while the launcher idles. */
export const SERVICE_SERVING_LOCK_FILE = "service-serving.lock";

/** Liverary services through {@link LAST_LEGACY_IDENTITY_VERSION} used these names for the above. */
const LEGACY_SERVICE_ENV_NAMES = {
  [SERVICE_LAUNCHER_CONTEXT_ENV]: "T3_SERVICE_LAUNCHER_CONTEXT",
  [SERVICE_UNIT_ENV]: "T3_BOOT_SERVICE_UNIT",
} as const;
const LEGACY_ENV_PREFIX = /^T3CODE_(?=.)/;

/**
 * Renames what a service installed through {@link LAST_LEGACY_IDENTITY_VERSION} started this
 * process with: its launcher stays in charge across remote updates. Other processes keep
 * `T3CODE_*` untouched, because there the variables belong to T3 Code.
 */
export function adoptLegacyServiceEnvironment(
  env: NodeJS.ProcessEnv,
  command: string | undefined,
): void {
  const startedByService =
    command === "__service-launcher" ||
    (command === "serve" &&
      env[LEGACY_SERVICE_ENV_NAMES[SERVICE_LAUNCHER_CONTEXT_ENV]] !== undefined);
  for (const [name, legacy] of Object.entries(LEGACY_SERVICE_ENV_NAMES)) {
    env[name] ??= env[legacy];
    if (env[name] === undefined) delete env[name];
    delete env[legacy];
  }
  if (!startedByService) return;
  for (const [legacy, value] of Object.entries(env)) {
    if (!LEGACY_ENV_PREFIX.test(legacy)) continue;
    env[legacy.replace(LEGACY_ENV_PREFIX, "LIVERARY_")] ??= value;
    delete env[legacy];
  }
}

/** Adds the old names for a server that only reads those, such as one an update rolls back to. */
export function serviceEnvironmentFor(env: NodeJS.ProcessEnv, version: string): NodeJS.ProcessEnv {
  if (compareExactServiceVersions(version, LAST_LEGACY_IDENTITY_VERSION) > 0) return env;
  const legacy: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("LIVERARY_")) legacy[name.replace("LIVERARY_", "T3CODE_")] = value;
  }
  for (const [name, old] of Object.entries(LEGACY_SERVICE_ENV_NAMES)) legacy[old] = env[name];
  return { ...env, ...legacy };
}

/** `service.env` text with its `T3CODE_*` entries renamed, so a saved LAN choice keeps applying. */
export const currentServiceEnvText = (contents: string): string =>
  contents.replace(/^(\s*(?:export\s+)?)T3CODE_(?=\w+\s*=)/gm, "$1LIVERARY_");

/** What one product registers its per-user background service as, on each platform. */
export interface ServiceIdentity {
  readonly systemdUnit: string;
  readonly launchdLabel: string;
  readonly plist: string;
  readonly taskDirectory: string;
  readonly taskFile: string;
  readonly taskPrefix: string;
}

const serviceIdentity = (name: string, launchdLabel: string): ServiceIdentity => ({
  systemdUnit: `${name}.service`,
  launchdLabel,
  plist: `${launchdLabel}.plist`,
  taskDirectory: name,
  taskFile: `${name}-task.xml`,
  taskPrefix: name,
});

// The `.service` suffix keeps the label distinct from the desktop app's bundle id, so launchd
// and TCC records never collide.
export const SERVICE_IDENTITY = serviceIdentity(
  "liverary",
  "io.github.andongmin94.liverary.service",
);
/** Liverary through {@link LAST_LEGACY_IDENTITY_VERSION} used these names, and T3 Code still does. */
export const LEGACY_SERVICE_IDENTITY = serviceIdentity("t3code", "com.t3tools.t3code.service");
/** The last release that only knows the legacy names. */
export const LAST_LEGACY_IDENTITY_VERSION = "2.3.1";

/** The identity a unit, plist or task file name belongs to. */
export const serviceIdentityOf = (unitName: string): ServiceIdentity =>
  [
    LEGACY_SERVICE_IDENTITY.systemdUnit,
    LEGACY_SERVICE_IDENTITY.plist,
    LEGACY_SERVICE_IDENTITY.taskFile,
  ].includes(unitName)
    ? LEGACY_SERVICE_IDENTITY
    : SERVICE_IDENTITY;

const unquoteSystemdValue = (raw: string) =>
  (raw.startsWith('"') && raw.endsWith('"')
    ? raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\\\", "\\")
    : raw
  ).replaceAll("%%", "%");

const unescapeXmlText = (value: string) =>
  value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

const unquoteWindowsArgument = (raw: string) =>
  unescapeXmlText(raw).replace(/(\\+)$/, (slashes) => slashes.slice(slashes.length / 2));

/** Whether Task Scheduler's copy of a task is disabled as a whole, not one of its triggers. */
export const serviceTaskIsDisabled = (taskXml: string): boolean =>
  /<Settings>[\s\S]*?<\/Settings>/.exec(taskXml)?.[0].includes("<Enabled>false</Enabled>") === true;

/** schtasks reads undeclared XML in the ANSI code page, but UTF-16LE with a BOM as written. */
export const encodeServiceTask = (taskXml: string): Uint8Array =>
  Buffer.from(`\uFEFF${taskXml}`, "utf16le");

/** A unit file's text: UTF-16LE task files have a BOM, other units (and older tasks) are UTF-8. */
export const decodeServiceUnit = (bytes: Uint8Array): string =>
  bytes[0] === 0xff && bytes[1] === 0xfe
    ? Buffer.from(bytes.buffer, bytes.byteOffset + 2, bytes.byteLength - 2).toString("utf16le")
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");

/** A task as Task Scheduler should hold it while its service must stay stopped. */
export const disabledServiceTask = (taskXml: string): string =>
  serviceTaskIsDisabled(taskXml)
    ? taskXml
    : taskXml.replace("  </Settings>", "    <Enabled>false</Enabled>\n  </Settings>");

export function serviceUnitEnvironmentValueOf(
  contents: string,
  name: "LIVERARY_HOME" | "LIVERARY_INSTALL_BIN_DIR",
): string | undefined {
  // Units written through {@link LAST_LEGACY_IDENTITY_VERSION} have the old names.
  const key = `(?:${name}|${name.replace("LIVERARY_", "T3CODE_")})`;
  const systemd = new RegExp(`^Environment=${key}=(.*)$`, "m").exec(contents)?.[1];
  if (systemd !== undefined) return unquoteSystemdValue(systemd.trim());
  const plist = new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(contents)?.[1];
  return plist === undefined ? undefined : unescapeXmlText(plist);
}

export function serviceUnitBaseDirOf(contents: string): string | undefined {
  const unix = serviceUnitEnvironmentValueOf(contents, "LIVERARY_HOME");
  if (unix !== undefined) return unix;
  const task = /<Arguments>[^<]* "--base-dir" "([^"]*)"/.exec(contents)?.[1];
  return task === undefined ? undefined : unquoteWindowsArgument(task);
}

/**
 * The user unit directory a systemd manager reads, from its UnitPath property. The persistent
 * control directory identifies the manager's config root despite UnitPath overrides.
 */
export function systemdUnitDirectoryOf(unitPath: ReadonlyArray<string>): string | undefined {
  const controlDirectory = unitPath.find(
    (directory) =>
      directory.startsWith("/") &&
      directory.endsWith("/systemd/user.control") &&
      unitPath.includes(directory.slice(0, -".control".length)),
  );
  return controlDirectory?.slice(0, -".control".length);
}

/** The file systemd or launchd appends the service's output to. */
export function serviceUnitLogPathOf(contents: string): string | undefined {
  const systemd = /^StandardOutput=append:(.*)$/m.exec(contents)?.[1];
  if (systemd !== undefined) return unquoteSystemdValue(systemd.trim());
  const plist = /<key>StandardOutPath<\/key>\s*<string>([^<]*)<\/string>/.exec(contents)?.[1];
  return plist === undefined ? undefined : unescapeXmlText(plist);
}

/** The executable an installed unit, plist, or task starts: the launcher's runtime. */
export function serviceUnitProgramOf(contents: string): string | undefined {
  const systemd = /^ExecStart=("(?:\\.|[^"\\])*"|\S+)/m.exec(contents)?.[1];
  if (systemd !== undefined) return unquoteSystemdValue(systemd);
  const plist = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(
    contents,
  )?.[1];
  if (plist !== undefined) return unescapeXmlText(plist);
  const task = /<Arguments>--headless "([^"]*)"/.exec(contents)?.[1];
  return task === undefined ? undefined : unquoteWindowsArgument(task);
}

/** Whether a unit under the legacy names runs Liverary's executable rather than T3 Code's. */
export function isLiveraryServiceUnit(contents: string): boolean {
  return /[\\/]runtime[\\/]versions[\\/][^\\/]+[\\/]liverary(?:\.exe)?$/i.test(
    serviceUnitProgramOf(contents) ?? "",
  );
}

export interface PendingServiceUpdate {
  readonly id: string;
  readonly fromVersion: string;
  readonly targetVersion: string;
  readonly dbPath: string;
  readonly status: "pending";
}

export type ServiceUpdateRecord = PendingServiceUpdate | ServerSelfUpdateOutcome;

export interface ServiceState {
  readonly protocol: typeof SERVICE_LAUNCHER_PROTOCOL;
  readonly activeVersion: string;
  readonly update?: ServiceUpdateRecord;
}

export interface ServiceLauncherContext {
  readonly protocol: SupportedLauncherProtocol;
  readonly childVersion: string;
  readonly update?: ServiceUpdateRecord;
  /** The launcher restarts its trial deadline on `migrating`. Absent means unknown: the first
      nightlies that do so, from 0.1.18-nightly.20261219.6465 on, do not say it. */
  readonly waitsForMigrations?: boolean;
}

export type ServiceLauncherChildMessage =
  | {
      readonly type: "request-update";
      readonly targetVersion: string;
      readonly dbPath: string;
    }
  | {
      readonly type: "prepared";
      readonly updateId: string;
    }
  | {
      /** The trial is still running migrations. Launchers that predate it ignore it. */
      readonly type: "migrating";
      readonly updateId: string;
    };

export type ServiceLauncherParentMessage =
  | {
      readonly type: "update-accepted";
      readonly updateId: string;
    }
  | {
      readonly type: "update-rejected";
      readonly reason: string;
    }
  | {
      readonly type: "committed";
      readonly updateId: string;
    }
  | {
      /** Shut down as on SIGTERM, which Windows cannot deliver. */
      readonly type: "stop";
    };

export const isExactServiceVersion = isStableReleaseVersion;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function decodeServiceUpdate(value: unknown): ServiceUpdateRecord | undefined {
  if (!isRecord(value)) return undefined;
  const { id, fromVersion, targetVersion, status } = value;
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
    typeof fromVersion !== "string" ||
    !isExactServiceVersion(fromVersion) ||
    typeof targetVersion !== "string" ||
    !isExactServiceVersion(targetVersion)
  ) {
    return undefined;
  }
  if (status === "pending") {
    return typeof value.dbPath === "string" && value.dbPath.trim() !== ""
      ? { id, fromVersion, targetVersion, dbPath: value.dbPath, status }
      : undefined;
  }
  if (
    (status === "committed" || status === "rolled-back" || status === "failed") &&
    (value.reason === undefined || (typeof value.reason === "string" && value.reason.trim() !== ""))
  ) {
    return {
      id,
      fromVersion,
      targetVersion,
      status,
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  }
  return undefined;
}

/** Orders exact versions. A version that is not X.Y.Z sorts below every one that is. */
export function compareExactServiceVersions(left: string, right: string): number {
  const exact = [left, right].map(isExactServiceVersion);
  if (!exact[0] || !exact[1]) return Number(exact[0]) - Number(exact[1]);
  const a = left.split(".").map(BigInt);
  const b = right.split(".").map(BigInt);
  for (let index = 0; index < 3; index += 1) {
    const x = a[index] ?? 0n;
    const y = b[index] ?? 0n;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

function decodeServiceState(value: unknown): ServiceState | undefined {
  if (!isRecord(value)) return undefined;
  const update = value.update === undefined ? undefined : decodeServiceUpdate(value.update);
  if (
    // A protocol-3 installer can select a protocol-4 runtime.
    !isSupportedLauncherProtocol(value.protocol) ||
    typeof value.activeVersion !== "string" ||
    !isExactServiceVersion(value.activeVersion) ||
    (value.update !== undefined && update === undefined) ||
    (update !== undefined &&
      compareExactServiceVersions(update.targetVersion, update.fromVersion) <= 0) ||
    (update?.status === "pending" && update.fromVersion !== value.activeVersion) ||
    (update?.status === "committed" && update.targetVersion !== value.activeVersion) ||
    ((update?.status === "rolled-back" || update?.status === "failed") &&
      update.fromVersion !== value.activeVersion)
  ) {
    return undefined;
  }
  return {
    protocol: SERVICE_LAUNCHER_PROTOCOL,
    activeVersion: value.activeVersion,
    ...(update === undefined ? {} : { update }),
  };
}

export function parseServiceState(value: string): ServiceState | undefined {
  try {
    return decodeServiceState(JSON.parse(value) as unknown);
  } catch {
    return undefined;
  }
}

export function parseLegacyServiceState(value: string) {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      !isRecord(parsed) ||
      Object.keys(parsed).length !== 2 ||
      parsed.protocol !== 2 ||
      typeof parsed.activeVersion !== "string" ||
      !isExactServiceVersion(parsed.activeVersion)
    ) {
      return undefined;
    }
    return { protocol: 2, activeVersion: parsed.activeVersion } as const;
  } catch {
    return undefined;
  }
}

export function serviceStateHasPendingUpdate(
  value: string,
  protocol?: SupportedLauncherProtocol,
): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return (
      isRecord(parsed) &&
      (protocol === undefined || parsed.protocol === protocol) &&
      isRecord(parsed.update) &&
      parsed.update.status === "pending"
    );
  } catch {
    return false;
  }
}

export function serviceStateActiveVersion(value: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) &&
      typeof parsed.activeVersion === "string" &&
      isExactServiceVersion(parsed.activeVersion)
      ? parsed.activeVersion
      : undefined;
  } catch {
    return undefined;
  }
}

export function decodeServiceLauncherContext(value: string): ServiceLauncherContext | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    !isSupportedLauncherProtocol(parsed.protocol) ||
    typeof parsed.childVersion !== "string" ||
    !isExactServiceVersion(parsed.childVersion)
  ) {
    return undefined;
  }
  const update = parsed.update === undefined ? undefined : decodeServiceUpdate(parsed.update);
  if (parsed.update !== undefined && update === undefined) return undefined;
  const selectedVersion =
    update?.status === "pending" || update?.status === "committed"
      ? update.targetVersion
      : update === undefined
        ? parsed.childVersion
        : update.fromVersion;
  if (parsed.childVersion !== selectedVersion) {
    return undefined;
  }
  return {
    protocol: parsed.protocol,
    childVersion: parsed.childVersion,
    ...(update === undefined ? {} : { update }),
    ...(parsed.waitsForMigrations === true ? { waitsForMigrations: true } : {}),
  };
}

export function decodeServiceLauncherChildMessage(
  value: unknown,
): ServiceLauncherChildMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.type === "request-update" &&
    typeof value.targetVersion === "string" &&
    typeof value.dbPath === "string"
  ) {
    return { type: value.type, targetVersion: value.targetVersion, dbPath: value.dbPath };
  }
  return (value.type === "prepared" || value.type === "migrating") &&
    typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}

export function decodeServiceLauncherParentMessage(
  value: unknown,
): ServiceLauncherParentMessage | undefined {
  if (!isRecord(value)) return undefined;
  if (value.type === "update-rejected" && typeof value.reason === "string") {
    return { type: value.type, reason: value.reason };
  }
  if (value.type === "update-accepted" && typeof value.updateId === "string") {
    return { type: value.type, updateId: value.updateId };
  }
  if (value.type === "stop") return { type: value.type };
  return value.type === "committed" && typeof value.updateId === "string"
    ? { type: value.type, updateId: value.updateId }
    : undefined;
}

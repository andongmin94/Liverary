import * as NodeUtil from "node:util";

import * as HostProcess from "@liverary/shared/HostProcess";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import type { PinnedRuntimeProgress } from "../cloud/pinnedRuntime.ts";
import * as ServiceProtection from "../cloud/serviceProtection.ts";
import {
  compareExactServiceVersions,
  currentServiceEnvText,
  SERVICE_ENV_FILE,
} from "../cloud/serviceProtocol.ts";
import { deriveServerPaths } from "../config.ts";
import { resolveBaseDir } from "../os-jank.ts";
import * as ProcessRunner from "../processRunner.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { resolveEntryPath, resolveHostCliHint } from "./invocation.ts";

export const resolveServiceLocation = Effect.fn("cli.service.resolveLocation")(function* (
  explicit: Option.Option<string>,
) {
  const envHome = yield* Config.String("LIVERARY_HOME").pipe(Config.option);
  const raw = Option.getOrUndefined(Option.orElse(explicit, () => envHome))?.trim();
  const baseDir = yield* resolveBaseDir(raw, "existing");
  const devUrl = yield* Config.URL("VITE_DEV_SERVER_URL").pipe(Config.option);
  const paths = yield* deriveServerPaths(baseDir, Option.getOrUndefined(devUrl), {
    baseDirIsExplicit: Boolean(raw),
  });
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const legacy = path.join(baseDir, "userdata");
  const logsDir =
    path.basename(paths.stateDir) === "data" &&
    !(yield* fs.exists(paths.stateDir)) &&
    (yield* fs.exists(legacy))
      ? path.join(legacy, "logs")
      : paths.logsDir;
  return { baseDir, logsDir };
});

export const layer = (config: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.unwrap(
    Effect.map(Effect.serviceOption(BootService.BootService), (existing) =>
      Option.match(existing, {
        onSome: (service) => Layer.succeed(BootService.BootService, service),
        onNone: () =>
          BootService.layer({
            baseDir: config.baseDir,
            logsDir: config.logsDir,
            cliVersion: packageJson.version,
          }).pipe(Layer.provide(ProcessRunner.layer)),
      }),
    ),
  );

export type ServiceReconcileResult =
  | {
      readonly changed: false;
      readonly status: BootService.BootServiceStatus;
    }
  | {
      readonly changed: true;
      readonly previouslyInstalled: boolean;
      readonly plan: BootService.BootServicePlan;
    };

// util.parseEnv takes any text before `=` as the key, so match it the same way
// or a quoted multiline value under an unusual key is read as separate lines.
const SERVICE_ENV_KEY = /^\s*(?:export\s+)?([^\s#=][^=]*)=/u;

/**
 * Sets or removes (`undefined`) entries in `service.env` text and keeps every
 * other line, including comments, as the user wrote it.
 */
export const upsertServiceEnv = (
  contents: string,
  entries: Readonly<Record<string, string | undefined>>,
): string => {
  const written = new Set<string>();
  const source = contents.split("\n");
  const lines: string[] = [];
  for (let index = 0, offset = 0; index < source.length;) {
    const line = source[index]!;
    const match = SERVICE_ENV_KEY.exec(line);
    let end = index + 1;
    if (match !== null) {
      // util.parseEnv lets a quoted value run to its closing quote across lines,
      // skipping only spaces, tabs and CRs before the opening quote.
      const rest = line.slice(match[0].length).replace(/^[ \t\r]+/u, "");
      const quote = rest[0];
      if ((quote === '"' || quote === "'" || quote === "`") && !rest.includes(quote, 1)) {
        const closing = contents.indexOf(quote, offset + line.length);
        if (closing !== -1) {
          end += contents.slice(offset + line.length, closing).split("\n").length - 1;
        }
      }
    }
    const span = source.slice(index, end);
    offset += span.reduce((length, part) => length + part.length + 1, 0);
    index = end;
    const key = match?.[1]?.trimEnd();
    if (key === undefined || !Object.hasOwn(entries, key)) {
      lines.push(span.join("\n"));
      continue;
    }
    const value = entries[key];
    if (value === undefined || written.has(key)) continue;
    written.add(key);
    lines.push(`${key}=${value}`);
  }
  while (lines.at(-1) === "") lines.pop();
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined && !written.has(key)) lines.push(`${key}=${value}`);
  }
  return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
};

/** `service.env` under `baseDir`, parsed as the service launcher parses it. */
export const readServiceEnv = Effect.fn("cli.service.read_env")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = (yield* Path.Path).join(baseDir, SERVICE_ENV_FILE);
  const contents = currentServiceEnvText(
    (yield* fs.exists(path)) ? yield* fs.readFileString(path) : "",
  );
  const entries = Object.entries(NodeUtil.parseEnv(contents)).flatMap(([key, value]) =>
    value === undefined ? [] : [[key, value] as const],
  );
  return { path, contents, entries: Object.fromEntries(entries) };
});

export const writeServiceEnv = Effect.fn("cli.service.write_env")(function* (
  baseDir: string,
  entries: Readonly<Record<string, string | undefined>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const current = yield* readServiceEnv(baseDir);
  const next = upsertServiceEnv(current.contents, entries);
  if (next === current.contents) return;
  yield* fs.makeDirectory(baseDir, { recursive: true });
  yield* fs.writeFileString(current.path, next);
});

export const reconcileService = Effect.fn("cli.service.reconcile")(function* (
  baseDir: string,
  options?: {
    readonly allowDowngrade?: boolean;
    readonly start?: boolean;
    readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
  },
) {
  const service = yield* BootService.BootService;
  const status = yield* service.status;
  // Before the downgrade check, which reads this home's state, not the service's.
  if (status.otherBaseDir !== undefined) {
    return yield* new BootService.BootServiceOtherBaseDirError({
      installedBaseDir: status.otherBaseDir,
      baseDir,
    });
  }
  if (status.installed && status.current) {
    return { changed: false, status } satisfies ServiceReconcileResult;
  }
  if (status.supported && !status.installed) {
    // A new service listens on this machine only, until `liverary up` opens the local network.
    const { entries } = yield* readServiceEnv(baseDir);
    if (entries.LIVERARY_LAN === undefined && entries.LIVERARY_HOST === undefined) {
      yield* writeServiceEnv(baseDir, { LIVERARY_LAN: "false" });
    }
  }
  if (
    status.installedVersion !== undefined &&
    options?.allowDowngrade !== true &&
    compareExactServiceVersions(packageJson.version, status.installedVersion) < 0
  ) {
    return yield* new BootService.BootServiceDowngradeRefusedError({
      installedVersion: status.installedVersion,
      targetVersion: packageJson.version,
    });
  }
  const plan = yield* service.install(options);
  return {
    changed: true,
    previouslyInstalled: status.installed,
    plan,
  } satisfies ServiceReconcileResult;
});

export function formatServiceChange(
  result: Extract<ServiceReconcileResult, { readonly changed: true }>,
): string {
  if (result.plan.handedOff === true) {
    return `Service update to Liverary CLI ${packageJson.version} queued. This session will disconnect.\nLog: ${result.plan.logPath}`;
  }
  return `Service ${result.previouslyInstalled ? "updated" : "installed"} · Liverary CLI ${packageJson.version}\nLog: ${result.plan.logPath}`;
}

const MEMORY_CONTROLLER_DISABLED =
  "the kernel's memory cgroup controller is disabled. Add `cgroup_enable=memory` to the kernel command line and reboot.";

function formatProtection(
  protection: ServiceProtection.ServiceProtectionState | undefined,
): ReadonlyArray<string> {
  if (protection === undefined) return [];
  return [
    !protection.memoryControllerAvailable
      ? `  Memory protection: unavailable, ${MEMORY_CONTROLLER_DISABLED}`
      : protection.unprotected === undefined
        ? `  Memory protection: on${protection.setByProtect ? " (liverary service protect)" : ""}`
        : `  Memory protection: off, ${protection.unprotected} grants none. Run \`liverary service protect\`.`,
    ...(protection.oomScoreAdj === undefined ? [] : [`  OOM score: ${protection.oomScoreAdj}`]),
  ];
}

function formatServiceStatus(
  status: BootService.BootServiceStatus,
  cliVersion: string,
  commands: { readonly install: string; readonly restart: string; readonly update: string },
  protection?: ServiceProtection.ServiceProtectionState,
): string {
  if (!status.supported) {
    return "Liverary service\n  Status: unavailable on this machine\n  Supported on: Linux with systemd, macOS with launchd, Windows with Task Scheduler";
  }
  if (!status.installed) {
    return `Liverary service\n  Status: not installed\n  Next: Run \`${commands.install}\`.`;
  }
  if (status.otherBaseDir !== undefined) {
    return [
      "Liverary service",
      "  Status: installed for another Liverary data directory",
      `  Base dir: ${status.otherBaseDir}`,
      `  Next: Pass \`${BootService.formatBootServiceBaseDirOption(status.otherBaseDir)}\` to manage it.`,
    ].join("\n");
  }
  const installedVersion = status.installedVersion ?? cliVersion;
  const systemdUnit = /[^\\/]+\.service$/.exec(status.unitPath)?.[0];
  const problems = (status.problems ?? []).map(
    (problem) =>
      `  [${problem}] ${BootService.formatBootServiceProblem(problem, commands, systemdUnit)}`,
  );
  if (
    !status.current &&
    status.installedVersion !== undefined &&
    compareExactServiceVersions(status.installedVersion, cliVersion) > 0
  ) {
    return [
      "Liverary service",
      `  Status: installed · Liverary CLI ${installedVersion} (newer than this Liverary CLI ${cliVersion})`,
      `  Unit: ${status.unitPath}`,
      `  Logs: ${status.logPath}`,
      ...formatProtection(protection),
      ...problems,
      `  Next: Run \`${commands.update}\` to match it, or pass \`--allow-downgrade\` to \`${commands.install}\` explicitly.`,
    ].join("\n");
  }
  return [
    "Liverary service",
    `  Status: ${status.current ? `installed · Liverary CLI ${installedVersion}` : "needs an update or repair"}`,
    `  Unit: ${status.unitPath}`,
    `  Logs: ${status.logPath}`,
    ...formatProtection(protection),
    ...problems,
    ...(status.current ? [] : [`  Next: Run \`${commands.install}\` to repair it.`]),
  ].join("\n");
}

const runServiceCommand = Effect.fn("cli.service.run")(function* <A, E, R>(
  flags: { readonly baseDir: Option.Option<string> },
  run: Effect.Effect<A, E, R>,
) {
  const location = yield* resolveServiceLocation(flags.baseDir);
  return yield* run.pipe(Effect.provide(layer(location)));
});

const serviceReconcileFlags = {
  ...projectLocationFlags,
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow replacing a newer installed service with this older CLI version."),
    Flag.withDefault(false),
  ),
};

const reconcileFromFlags = Effect.fn("cli.service.reconcileFromFlags")(function* (flags: {
  readonly baseDir: Option.Option<string>;
  readonly allowDowngrade: boolean;
}) {
  const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel);
  return yield* reconcileService(config.baseDir, { allowDowngrade: flags.allowDowngrade }).pipe(
    Effect.provide(layer(config)),
  );
});

const serviceInstallCommand = Command.make("install", serviceReconcileFlags).pipe(
  Command.withDescription(
    "Install Liverary as a background service for this user. `liverary up` also chooses how your other devices reach it.",
  ),
  Command.withHandler(
    Effect.fn("cli.service.install")(function* (flags) {
      const result = yield* reconcileFromFlags(flags);
      if (!result.changed) {
        yield* Console.log(
          `Liverary service is already installed with Liverary CLI ${packageJson.version} (${yield* resolveEntryPath}).`,
        );
        return;
      }
      yield* Console.log(formatServiceChange(result));
      if (!result.previouslyInstalled) {
        const upCommand = yield* resolveHostCliHint("up", flags.baseDir);
        yield* Console.log(`Run \`${upCommand}\` to choose how your other devices reach it.`);
      }
    }),
  ),
);

const serviceUpdateCommand = Command.make("update", serviceReconcileFlags).pipe(
  Command.withDescription("Deprecated. Run `liverary update` to move to a newer release."),
  Command.unlisted,
  Command.withHandler(
    Effect.fn("cli.service.update")(function* (flags) {
      yield* Console.log(
        "`liverary service update` is deprecated: run `liverary update` to move to a newer release, or `liverary service install` to repair the service. Repairing now.",
      );
      const result = yield* reconcileFromFlags(flags);
      if (!result.changed) {
        yield* Console.log(
          `Liverary service is already using Liverary CLI ${packageJson.version} (${yield* resolveEntryPath}).`,
        );
        return;
      }
      yield* Console.log(formatServiceChange(result));
    }),
  ),
);

const serviceRestartCommand = Command.make("restart", projectLocationFlags).pipe(
  Command.withDescription(
    "Restart the background service. Picks up a version installed by `liverary update` that was not restarted at the time.",
  ),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const service = yield* BootService.BootService;
        const status = yield* service.status;
        const outcome = yield* service.restart;
        const onVersion =
          status.installedVersion === undefined
            ? ""
            : ` on Liverary CLI ${status.installedVersion}`;
        yield* Console.log(
          outcome === "restarted"
            ? `Restarted the Liverary service${onVersion}.`
            : outcome === "queued"
              ? `Queued a restart of the Liverary service${onVersion}. This session runs inside the service and disconnects when it goes down.\nLogs: ${status.logPath}`
              : status.otherBaseDir !== undefined
                ? `The Liverary service serves ${status.otherBaseDir}, so it was not restarted. Pass \`${BootService.formatBootServiceBaseDirOption(status.otherBaseDir)}\` to restart it.`
                : status.installed
                  ? `A Liverary service definition was found, but its Liverary home could not be determined, so it was not restarted. Check ${status.unitPath}.`
                  : "Liverary service is not installed.",
        );
      }),
    ),
  ),
);

const serviceUninstallCommand = Command.make("uninstall", projectLocationFlags).pipe(
  Command.withDescription("Stop and remove the Liverary background service."),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const service = yield* BootService.BootService;
        // An unreadable unit stays removable; only a unit known to serve another home is kept.
        const otherBaseDir = yield* service.status.pipe(
          Effect.map((status) => status.otherBaseDir),
          Effect.orElseSucceed(() => undefined),
        );
        if (otherBaseDir !== undefined) {
          yield* Console.log(
            `The Liverary service serves ${otherBaseDir}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(otherBaseDir)}\` to remove it.`,
          );
          return;
        }
        const removed = yield* service.uninstall;
        yield* Console.log(
          removed ? "Removed the Liverary service." : "Liverary service is not installed.",
        );
      }),
    ),
  ),
);

const serviceStatusCommand = Command.make("status", projectLocationFlags).pipe(
  Command.withDescription("Show whether the Liverary background service is installed."),
  Command.withHandler((flags) =>
    runServiceCommand(
      flags,
      Effect.gen(function* () {
        const service = yield* BootService.BootService;
        const status = yield* service.status;
        const protection =
          status.installed && (yield* HostProcess.Platform) === "linux"
            ? yield* ServiceProtection.readProtection(status.unitPath).pipe(
                Effect.provide(ProcessRunner.layer),
              )
            : undefined;
        const commands = {
          install: yield* resolveHostCliHint("service install", flags.baseDir),
          restart: yield* resolveHostCliHint("service restart", flags.baseDir),
          update: yield* resolveHostCliHint("update", flags.baseDir, [
            status.installedVersion ?? packageJson.version,
          ]),
        };
        yield* Console.log(formatServiceStatus(status, packageJson.version, commands, protection));
      }),
    ),
  ),
);

const formatDropIns = (dropIns: ReadonlyArray<ServiceProtection.DropIn>) =>
  dropIns.map(
    ({ path, contents }) => `  ${path}: ${contents.trimEnd().split("\n").slice(1).join(" ")}`,
  );

const confirm = (yes: boolean, message: string) =>
  yes ? Effect.succeed(true) : Prompt.run(Prompt.Confirm({ message, initial: false }));

const serviceProtectCommand = Command.make("protect", {
  ...projectLocationFlags,
  undo: Flag.Boolean("undo").pipe(
    Flag.withDescription("Remove the protection this command set up."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Answer yes to every question, including SSH and Tailscale."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Protect the Liverary server from agents under memory pressure (Linux with systemd). Asks for sudo.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const unsupported = "Service protection needs Linux with systemd.";
      if ((yield* HostProcess.Platform) !== "linux") return yield* Console.log(unsupported);
      if ((yield* HostProcess.UserId) === 0) {
        return yield* Console.log(
          "Run `liverary service protect` as the user that runs Liverary, without sudo. It asks for sudo when it needs root.",
        );
      }
      return yield* runServiceCommand(
        flags,
        Effect.gen(function* () {
          const uid = yield* HostProcess.UserId;
          const remote = yield* ServiceProtection.detectRemoteAccessUnits;
          const { unitPath } = yield* (yield* BootService.BootService).status;
          if (uid === undefined || remote === undefined || unitPath === "") {
            return yield* Console.log(unsupported);
          }
          const path = yield* Path.Path;
          const userUnitDir = path.dirname(unitPath);
          const serviceUnit = path.basename(unitPath);
          const restart = yield* resolveHostCliHint("service restart", flags.baseDir);

          if (flags.undo) {
            const installed = (yield* Effect.forEach(
              [undefined, ServiceProtection.LEGACY_PROTECT_DROP_IN],
              (dropInName) =>
                ServiceProtection.installedProtection(
                  ServiceProtection.protectionPlan({
                    uid,
                    userUnitDir,
                    serviceUnit,
                    remoteAccessUnits: ServiceProtection.REMOTE_ACCESS_UNITS,
                    ...(dropInName === undefined ? {} : { dropInName }),
                  }),
                  userUnitDir,
                ),
            )).filter((plan) => plan !== undefined);
            if (installed.length === 0) {
              return yield* Console.log("Liverary service protection is not set up.");
            }
            yield* Console.log(
              [
                "Removes:",
                ...installed
                  .flatMap((plan) => [
                    ...plan.system,
                    ...plan.user,
                    ...(plan.keepShared === true ? [] : [plan.managerDefaults]),
                  ])
                  .map(
                    ({ path, shared }) =>
                      `  ${path}${shared === true ? " (kept while another user is protected)" : ""}`,
                  ),
                ...(installed.some((plan) => plan.keepShared === true)
                  ? ["Keeps the shared memory settings, which T3 Code's service also uses."]
                  : []),
              ].join("\n"),
            );
            if (!(yield* confirm(flags.yes, "Remove Liverary service protection?"))) return;
            yield* Effect.forEach(installed, ServiceProtection.removeProtection, { discard: true });
            return yield* Console.log(
              `Removed Liverary service protection. The server's OOM score returns to normal after \`${restart}\`.`,
            );
          }

          yield* Console.log(
            [
              "Keeps Liverary running when agents fill this machine's memory:",
              "  - reserves memory for the Liverary server, so the kernel takes memory from agents first",
              "  - makes the out-of-memory killer pick agents before the server",
              "It adds systemd drop-in files and changes nothing else. Undo with `liverary service protect --undo`.",
            ].join("\n"),
          );
          const names = remote.map((unit) => unit.replace(/\.service$/, "")).join(" and ");
          const protectRemote =
            remote.length > 0 &&
            (yield* confirm(
              flags.yes,
              `Also protect ${names} so you can still reach this machine under memory pressure?`,
            ));
          const plan = ServiceProtection.protectionPlan({
            uid,
            userUnitDir,
            serviceUnit,
            remoteAccessUnits: protectRemote ? remote : [],
          });
          yield* Console.log(
            [
              "Drop-ins it writes, as root through sudo:",
              ...formatDropIns(plan.system),
              "As you:",
              ...formatDropIns([plan.managerDefaults, ...plan.user]),
            ].join("\n"),
          );
          const memoryController = yield* ServiceProtection.memoryControllerAvailable;
          if (!memoryController) {
            yield* Console.log(`Only the OOM scores can apply: ${MEMORY_CONTROLLER_DISABLED}`);
          }
          if (!(yield* confirm(flags.yes, "Apply these settings?"))) return;
          yield* ServiceProtection.applyProtection(plan);
          yield* Console.log(
            memoryController
              ? `Protected Liverary. Memory protection applies now; the server takes its OOM score after \`${restart}\`. Undo with \`liverary service protect --undo\`.`
              : `Protected Liverary's OOM score; the server takes it after \`${restart}\`. Memory protection applies once the kernel's memory controller is enabled. Undo with \`liverary service protect --undo\`.`,
          );
        }).pipe(Effect.provide(ProcessRunner.layer)),
      );
    }),
  ),
);

export const serviceCommand = Command.make("service").pipe(
  Command.withDescription("Manage the Liverary background service."),
  Command.withSubcommands([
    serviceInstallCommand,
    serviceRestartCommand,
    serviceUninstallCommand,
    serviceStatusCommand,
    serviceProtectCommand,
    serviceUpdateCommand,
  ]),
);

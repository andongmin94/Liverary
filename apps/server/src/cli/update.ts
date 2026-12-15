import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLI_RELEASE_BASE_URL_ENV,
  cliReleaseIndexPageUrl,
  newestCliReleaseVersion,
  releaseAssetUrl,
  updateFeedFileName,
} from "@t3tools/shared/cliRelease";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  ensurePinnedRuntimeInstalled,
  findPosixLaunchers,
  generatedWindowsShimTarget,
  isVersionExecutable,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  PinnedRuntimePreflightBlockedError,
  pinnedRuntimeVersionsDir,
  prunePinnedRuntimes,
  recordPinnedRuntimeLauncher,
  readPosixLauncherTarget,
  resolveLauncherPath,
  writePosixLauncher,
} from "../cloud/pinnedRuntime.ts";
import {
  compareExactServiceVersions,
  LAST_LEGACY_IDENTITY_VERSION,
  isExactServiceVersion,
  SERVICE_IDENTITY,
  SERVICE_LAUNCHER_PROTOCOL,
  serviceIdentityOf,
} from "../cloud/serviceProtocol.ts";
import { runStagedServicePreflight } from "../cloud/servicePreflight.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateMirror, managedUpdateRefusal } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { isProcessAlive, readPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { hostShellWord } from "./invocation.ts";
import { createUpdateProgress } from "./updateProgress.ts";
import * as CliService from "./service.ts";

export class CliUpdateError extends Schema.TaggedError<CliUpdateError>()("CliUpdateError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}

export const launcherAliasPaths = (path: Path.Path, launcher: string): ReadonlyArray<string> => {
  const match = /^(?:liverary|t3)(\.cmd)?$/.exec(path.basename(launcher));
  return match
    ? [
        ...new Set([
          launcher,
          ...["liverary", "t3"].map((name) =>
            path.join(path.dirname(launcher), `${name}${match[1] ?? ""}`),
          ),
        ]),
      ]
    : [launcher];
};

const ReleaseIndex = Schema.Array(
  Schema.Struct({
    tag_name: Schema.String,
    draft: Schema.optional(Schema.Boolean),
    prerelease: Schema.optional(Schema.Boolean),
  }),
);
const decodeReleaseIndex = Schema.decodeUnknownEffect(Schema.fromJsonString(ReleaseIndex));

const RELEASE_INDEX_TIMEOUT = Duration.seconds(30);
const RELEASE_INDEX_MAX_PAGES = 10;

export const resolveNewestVersion = Effect.fn("cli.update.resolve_newest")(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* HostProcess.Environment;
  const githubToken = environment.GH_TOKEN?.trim() || environment.GITHUB_TOKEN?.trim() || undefined;
  for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page += 1) {
    const request = HttpClientRequest.get(cliReleaseIndexPageUrl(page)).pipe(
      HttpClientRequest.setHeader("Accept", "application/vnd.github+json"),
    );
    const authenticatedRequest =
      githubToken === undefined
        ? request
        : HttpClientRequest.setHeader(request, "Authorization", `Bearer ${githubToken}`);
    const body = yield* httpClient.execute(authenticatedRequest).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.mapError(
        (cause) => new CliUpdateError({ cause, reason: "Could not list Liverary CLI releases." }),
      ),
      Effect.timeoutOrElse({
        duration: RELEASE_INDEX_TIMEOUT,
        orElse: () =>
          Effect.fail(new CliUpdateError({ reason: "Timed out listing Liverary CLI releases." })),
      }),
    );
    const releases = yield* decodeReleaseIndex(body).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: "The Liverary CLI release index had an unexpected shape.",
            cause,
          }),
      ),
    );
    const version = newestCliReleaseVersion(releases);
    if (version !== undefined) return version;
    if (releases.length === 0) break;
  }
  return yield* new CliUpdateError({ reason: "No published stable release was found." });
});

/** The version an update mirror's feed file for this platform offers. */
export const resolveMirrorVersion = Effect.fn("cli.update.resolve_mirror")(function* (mirror: {
  readonly organization: string;
  readonly feedUrl: string;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const fileName = updateFeedFileName(yield* HostProcess.Platform, yield* HostProcess.Architecture);
  const url = releaseAssetUrl(mirror.feedUrl, fileName);
  // Not the URL, whose query can hold the mirror's access token.
  const unreadable = new CliUpdateError({
    reason: `Could not read ${fileName} from ${mirror.organization}'s update mirror.`,
  });
  const body = yield* httpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(() => unreadable),
    Effect.timeoutOrElse({
      duration: RELEASE_INDEX_TIMEOUT,
      orElse: () => Effect.fail(unreadable),
    }),
  );
  const version = /^version:\s*["']?([^"'\s]+)/m.exec(body)?.[1];
  if (version === undefined || !isExactServiceVersion(version)) {
    return yield* unreadable;
  }
  return version;
});

/**
 * Record the canonical launcher before switching it so pruning keeps its runtime. Retire an
 * owned legacy alias only after the canonical command is installed.
 */
export const repointLauncher = Effect.fn("cli.update.repoint_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly baseDir: string;
  readonly targetEntryPath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return Option.none<string>();
  const versionsDir = yield* fs
    .realPath(pinnedRuntimeVersionsDir(path, input.baseDir))
    .pipe(Effect.option);
  if (Option.isNone(versionsDir)) return Option.none<string>();
  const ownsTarget = (candidate: string) =>
    fs.realPath(candidate).pipe(
      Effect.map((target) => isVersionExecutable(path, versionsDir.value, target)),
      Effect.orElseSucceed(() => false),
    );
  const remember = (launcher: string) =>
    recordPinnedRuntimeLauncher({ baseDir: input.baseDir, launcher }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            cause,
            reason: `Could not record the Liverary CLI launcher at ${launcher}.`,
          }),
      ),
    );

  const origins =
    platform === "win32"
      ? yield* findWindowsShims(input.launchedAs, versionsDir.value)
      : yield* findPosixLaunchers({ launchedAs: input.launchedAs, versionsDir: versionsDir.value });
  const targetOf = (launcher: string) =>
    platform === "win32"
      ? fs.readFileString(launcher).pipe(
          Effect.map(generatedWindowsShimTarget),
          Effect.orElseSucceed(() => undefined),
        )
      : fs.readLink(launcher).pipe(
          Effect.map((target): string | undefined => path.resolve(path.dirname(launcher), target)),
          Effect.catch(() => readPosixLauncherTarget(launcher)),
          Effect.orElseSucceed(() => undefined),
        );
  const repointed = new Set<string>();
  for (const origin of origins) {
    const originTarget = yield* targetOf(origin);
    if (originTarget === undefined || !(yield* ownsTarget(originTarget))) continue;
    const name = /^(?:liverary|t3)(\.cmd)?$/.exec(path.basename(origin));
    const launcher = name ? path.join(path.dirname(origin), `liverary${name[1] ?? ""}`) : origin;
    if (repointed.has(launcher)) continue;
    const target = yield* targetOf(launcher);
    const exists = target !== undefined || (yield* fs.exists(launcher));
    if (exists && (target === undefined || !(yield* ownsTarget(target)))) {
      return yield* new CliUpdateError({
        reason: `Another program is already at ${launcher}. The existing CLI launcher was left unchanged.`,
      });
    }
    yield* remember(launcher);
    yield* (
      platform === "win32"
        ? fs.writeFileString(launcher, `@echo off\r\n"${input.targetEntryPath}" %*`, {
            flag: exists ? "w" : "wx",
          })
        : writePosixLauncher({ launcher, executable: input.targetEntryPath, exclusive: !exists })
    ).pipe(
      Effect.mapError(
        (cause) =>
          new CliUpdateError({
            reason: `Could not repoint the Liverary CLI launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
    for (const legacy of launcherAliasPaths(path, origin)) {
      if (!/^t3(?:\.cmd)?$/.test(path.basename(legacy))) continue;
      const legacyTarget = yield* targetOf(legacy);
      if (legacyTarget === undefined || !(yield* ownsTarget(legacyTarget))) continue;
      yield* fs.remove(legacy).pipe(
        Effect.mapError(
          (cause) =>
            new CliUpdateError({
              cause,
              reason: `Could not remove the old Liverary CLI alias at ${legacy}.`,
            }),
        ),
      );
    }
    repointed.add(launcher);
  }
  return Option.fromNullishOr(repointed.values().next().value);
});

/** Windows executables see their own path, so locate the installer shims by matching their target. */
const findWindowsShims = Effect.fn("cli.update.find_windows_shims")(function* (
  executablePath: string,
  versionsDir?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const executable = yield* fs.realPath(executablePath).pipe(Effect.option);
  if (Option.isNone(executable)) return [];
  const installBinDir =
    environment["LIVERARY_INSTALL_BIN_DIR"] || environment["T3CODE_INSTALL_BIN_DIR"];
  const candidates = [
    ...(installBinDir ? [installBinDir] : []),
    ...(environment["PATH"] ?? environment["Path"] ?? "").split(";"),
  ].filter((entry) => entry.trim().length > 0);
  const shimPaths = candidates.flatMap((directory) =>
    ["liverary.cmd", "t3.cmd"].map((name) => path.join(directory, name)),
  );
  if (versionsDir !== undefined) {
    const recorded = yield* fs
      .readFileString(path.join(path.dirname(versionsDir), "launchers"))
      .pipe(Effect.orElseSucceed(() => ""));
    for (const shimPath of recorded.split(/\r?\n/)) {
      if (path.isAbsolute(shimPath) && /^(?:liverary|t3)\.cmd$/i.test(path.basename(shimPath))) {
        shimPaths.push(shimPath);
      }
    }
  }
  const shims: Array<string> = [];
  const seen = new Set<string>();
  for (const shimPath of shimPaths) {
    const key = path.resolve(shimPath).toLowerCase();
    if (seen.has(key)) continue;
    const contents = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isNone(contents)) continue;
    const target = generatedWindowsShimTarget(contents.value);
    if (target === undefined) continue;
    const targetPath = yield* fs.realPath(target).pipe(Effect.option);
    if (
      Option.isSome(targetPath) &&
      targetPath.value.toLowerCase() === executable.value.toLowerCase()
    ) {
      seen.add(key);
      shims.push(shimPath);
    }
  }
  return shims;
});

/** The first of {@link findWindowsShims}: the shim a user most likely ran. */
export const findWindowsShim = (executablePath: string, versionsDir?: string) =>
  findWindowsShims(executablePath, versionsDir).pipe(Effect.map((shims) => shims[0]));

const updateFlags = {
  ...projectLocationFlags,
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(
    Flag.withDescription("Allow moving to an older version than the one running."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Restart the background service without asking. Required to restart it from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
};

const versionArgument = Argument.String("version").pipe(
  Argument.withDescription(
    "Exact stable version to install. Defaults to the newest published stable release.",
  ),
  Argument.optional,
);

export const updateCommand = Command.make("update", {
  ...updateFlags,
  version: versionArgument,
}).pipe(
  Command.withDescription(
    "Download a newer Liverary CLI and switch this machine to it, including the background service when one is installed.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel);
      return yield* runUpdate({
        baseDir: config.baseDir,
        logsDir: config.logsDir,
        databasePath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        requestedVersion: Option.getOrUndefined(flags.version),
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
      }).pipe(
        Effect.provide(
          Layer.mergeAll(CliService.layer(config), ProcessRunner.layer, ManagedPolicy.layer),
        ),
      );
    }),
  ),
);

const findForegroundServer = Effect.fn("cli.update.find_foreground_server")(function* (input: {
  readonly serverRuntimeStatePath: string;
  /** The installed service's unit, undefined without one for this home. */
  readonly serviceUnit: string | undefined;
}) {
  const state = yield* readPersistedServerRuntimeState(input.serverRuntimeStatePath);
  if (Option.isNone(state) || state.value.serviceManaged || !isProcessAlive(state.value.pid)) {
    return undefined;
  }
  if (
    input.serviceUnit !== undefined &&
    (yield* belongsToBootService(state.value.pid, input.serviceUnit))
  ) {
    return undefined;
  }
  return state.value;
});

const belongsToBootService = Effect.fn("cli.update.belongs_to_boot_service")(function* (
  pid: number,
  systemdUnit: string,
) {
  const platform = yield* HostProcess.Platform;
  const fs = yield* FileSystem.FileSystem;
  const runner = yield* ProcessRunner.ProcessRunner;
  if (platform === "linux") {
    const cgroup = yield* fs.readFileString(`/proc/${pid}/cgroup`).pipe(Effect.option);
    return Option.isSome(cgroup) && cgroup.value.includes(`/${systemdUnit}`);
  }
  if (platform === "darwin") {
    const parent = yield* runner
      .run({
        command: "ps",
        args: ["-o", "ppid=", "-p", String(pid)],
        timeout: Duration.seconds(5),
      })
      .pipe(Effect.option);
    const ppid = Option.isSome(parent) && parent.value.code === 0 ? parent.value.stdout.trim() : "";
    if (!/^\d+$/.test(ppid)) return false;
    const command = yield* runner
      .run({ command: "ps", args: ["-o", "command=", "-p", ppid], timeout: Duration.seconds(5) })
      .pipe(
        Effect.map((result) => (result.code === 0 ? result.stdout : "")),
        Effect.orElseSucceed(() => ""),
      );
    return /__service-launcher/.test(command);
  }
  return false;
});

export const runUpdate = Effect.fn("cli.update.run")(function* (input: {
  readonly baseDir: string;
  readonly logsDir: string;
  readonly databasePath: string;
  readonly serverRuntimeStatePath: string;
  readonly requestedVersion: string | undefined;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const httpClient = yield* HttpClient.HttpClient;
  const service = yield* BootService.BootService;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const mirror = managedUpdateMirror(policy.document);

  const currentVersion = packageJson.version;
  const refusal = managedUpdateRefusal(policy.document);
  if (refusal !== undefined) {
    return yield* new CliUpdateError({ reason: refusal });
  }
  if (input.requestedVersion !== undefined && !isExactServiceVersion(input.requestedVersion)) {
    return yield* new CliUpdateError({
      reason: `'${input.requestedVersion}' is not an exact Liverary CLI version.`,
    });
  }
  const progress = createUpdateProgress();
  progress.status("Checking for updates...");
  const targetVersion = yield* (
    input.requestedVersion !== undefined
      ? Effect.succeed(input.requestedVersion)
      : mirror === undefined
        ? resolveNewestVersion()
        : resolveMirrorVersion(mirror)
  ).pipe(Effect.ensuring(Effect.sync(progress.finish)));

  const status = yield* service.status;
  // Service names are per user, so another home's unit belongs to a different install.
  const servesThisHome = status.installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const serviceInstalled = status.supported && status.installed && servesThisHome;
  const foreground = yield* findForegroundServer({
    serverRuntimeStatePath: input.serverRuntimeStatePath,
    serviceUnit: serviceInstalled ? path.basename(status.unitPath) : undefined,
  });
  const serviceVersion = serviceInstalled ? status.installedVersion : undefined;
  const executableCurrent = targetVersion === currentVersion;
  const restartPending = status.problems?.includes("restart-pending") === true;
  const serviceCurrent =
    !serviceInstalled ||
    (serviceVersion === targetVersion &&
      (executableCurrent ? status.current : (status.problems ?? []).length === 0));
  const newestInstalled =
    serviceVersion !== undefined && compareExactServiceVersions(serviceVersion, currentVersion) > 0
      ? serviceVersion
      : currentVersion;

  if (executableCurrent && serviceCurrent) {
    yield* Console.log(
      serviceVersion !== undefined
        ? `Liverary CLI and its background service are already on ${targetVersion}.`
        : `Liverary CLI is already on ${targetVersion}.`,
    );
    return;
  }
  if (!input.allowDowngrade && compareExactServiceVersions(targetVersion, newestInstalled) < 0) {
    return yield* new CliUpdateError({
      reason: `Liverary CLI ${targetVersion} is older than the installed ${newestInstalled}. Pass --allow-downgrade to install it anyway.`,
    });
  }
  if (
    serviceInstalled &&
    serviceIdentityOf(path.basename(status.unitPath)) === SERVICE_IDENTITY &&
    compareExactServiceVersions(targetVersion, currentVersion) < 0 &&
    compareExactServiceVersions(targetVersion, LAST_LEGACY_IDENTITY_VERSION) <= 0
  ) {
    return yield* new CliUpdateError({
      reason: `Liverary CLI ${targetVersion} manages the background service under an older name, so it cannot take over this one. Nothing was changed. Run \`liverary service uninstall\` first, repeat this command, then run \`liverary service install\`.`,
    });
  }

  const alreadyOnDisk = yield* fs
    .readFileString(pinnedRuntimePaths(path, input.baseDir, targetVersion, platform).sentinelPath)
    .pipe(
      Effect.map((sentinel) => sentinel.trim() === targetVersion),
      Effect.orElseSucceed(() => false),
    );

  progress.heading(
    executableCurrent && restartPending
      ? `The background service is still running the version before ${targetVersion}.`
      : executableCurrent
        ? `Updating the background service ${serviceVersion ?? "(unknown version)"} -> ${targetVersion}.`
        : alreadyOnDisk
          ? "Switching Liverary"
          : "Updating Liverary",
    executableCurrent ? "" : `${currentVersion} → ${targetVersion}`,
  );
  let restartService = false;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      "  A background service is installed for this Liverary data directory. Restarting it interrupts anything running in it: agent turns, terminals, remote clients.",
    );
    if (input.assumeYes) {
      restartService = true;
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      restartService = yield* Prompt.run(
        Prompt.Confirm({
          message: "Restart the background service once the download is verified?",
          initial: true,
        }),
      ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    } else {
      yield* Console.log(
        "  Not a terminal, so the service keeps running its current version. Rerun with --yes to restart it now, or run `liverary service restart` later.",
      );
    }
  }

  const runtime = yield* ensurePinnedRuntimeInstalled({
    onProgress: progress.report,
    baseDir: input.baseDir,
    version: targetVersion,
    fs,
    path,
    runner,
    httpClient,
    platform,
    arch,
    releaseBaseUrl: mirror?.feedUrl ?? (environment[CLI_RELEASE_BASE_URL_ENV]?.trim() || undefined),
    requirePublishedRelease: mirror !== undefined,
    validate: (runtime) =>
      runStagedServicePreflight({
        runner,
        runtime,
        targetVersion,
        databasePath: input.databasePath,
        // The target then runs under its own launcher, so only its database check matters. Older
        // builds may predate protocol 4; every stable release since 0.0.43 accepts 3.
        launcherProtocol:
          compareExactServiceVersions(targetVersion, currentVersion) < 0
            ? 3
            : SERVICE_LAUNCHER_PROTOCOL,
      }).pipe(
        Effect.catchTags({
          PinnedRuntimeInstallError: (error) =>
            Effect.fail(
              error.exitCode === undefined
                ? error
                : new PinnedRuntimePreflightBlockedError({
                    version: targetVersion,
                    reason: `Liverary CLI ${targetVersion} could not confirm it supports this database (its check exited with code ${error.exitCode}), so Liverary CLI did not switch to it.`,
                  }),
            ),
        }),
      ),
  }).pipe(
    Effect.ensuring(Effect.sync(progress.finish)),
    Effect.catchTags({
      PinnedRuntimePreflightBlockedError: (error) =>
        Effect.fail(new CliUpdateError({ reason: error.reason })),
    }),
    Effect.catchIf(isUnpublishedRelease, () =>
      Effect.fail(
        new CliUpdateError({
          reason:
            mirror === undefined
              ? `No release archive was published for Liverary CLI ${targetVersion}.`
              : `${mirror.organization}'s update mirror has no Liverary CLI ${targetVersion} for this machine.`,
        }),
      ),
    ),
  );

  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const repointed = yield* repointLauncher({
    launchedAs,
    baseDir: input.baseDir,
    targetEntryPath: runtime.entryPath,
  });

  // Use today's service manager for the target version. Inside the service it hands off to
  // the target CLI, so stopping this process cannot interrupt the switch.
  let servicePlan: BootService.BootServicePlan | undefined;
  if (serviceInstalled && !serviceCurrent) {
    yield* Console.log(
      restartService
        ? "Restarting the background service..."
        : "Updating the background service...",
    );
    servicePlan = yield* BootService.BootService.pipe(
      Effect.flatMap((target) =>
        target.install({ allowDowngrade: input.allowDowngrade, start: restartService }),
      ),
      Effect.provide(
        BootService.layer({
          baseDir: input.baseDir,
          logsDir: input.logsDir,
          cliVersion: targetVersion,
        }),
      ),
      Effect.mapError(
        (error) =>
          new CliUpdateError({
            reason: `Liverary CLI ${targetVersion} is installed but the background service could not be ${restartService ? "updated" : "pointed at it"}: ${error.message}`,
          }),
      ),
    );
  }

  // A handed-off service install rewrites the unit later, while the old launcher may be stopped.
  if (servicePlan?.handedOff !== true) {
    // A stopped service's unit still names the launcher runtime it will start.
    const references = yield* BootService.readServicePrograms([
      status.unitPath,
      ...(yield* BootService.bootServiceUnitPaths()),
    ]);
    yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [currentVersion, targetVersion],
      references,
    });
  }

  progress.success(`Installed Liverary ${targetVersion}`);
  if (Option.isSome(repointed)) {
    yield* Console.log("  Run liverary to get started.\n");
  } else {
    // Command Prompt and PowerShell share no quoted form, so Windows keeps the bare path.
    const entry =
      platform === "win32" ? runtime.entryPath : hostShellWord(platform, runtime.entryPath);
    yield* Console.log(`  Run ${entry}\n`);
  }
  if (servicePlan?.handedOff === true) {
    yield* Console.log(
      `  Background service switching to ${targetVersion} outside this session, since this session runs inside it and disconnects when it restarts. Result: ${servicePlan.logPath}`,
    );
  } else if (servicePlan !== undefined && restartService) {
    yield* Console.log(`  Background service restarted on ${targetVersion}`);
  } else if (serviceInstalled && serviceCurrent) {
    yield* Console.log(`  Background service already on ${targetVersion}`);
  } else if (serviceInstalled) {
    // A pending restart means the service already points at serviceVersion but runs an older one.
    const running =
      serviceVersion === undefined
        ? "an unknown version"
        : restartPending
          ? `the version before ${serviceVersion}`
          : serviceVersion;
    yield* Console.log(
      `  Background service still running ${running}. Run \`liverary service restart\` when you are ready to switch it to ${targetVersion}.`,
    );
  } else if (status.installed && status.installedBaseDir === undefined) {
    yield* Console.log(
      `  A background service definition was found, but its Liverary home could not be determined, so it was left unchanged. Check ${status.unitPath}.`,
    );
  } else if (status.installed && !servesThisHome) {
    yield* Console.log(
      `  The background service serves ${status.installedBaseDir} and was left unchanged.`,
    );
  }
  if (foreground !== undefined) {
    yield* Console.log(
      `  A server started by hand is still running at ${foreground.origin} (pid ${foreground.pid}). Stop it and start it again to pick up ${targetVersion}.`,
    );
  }
});

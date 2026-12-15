// oxlint-disable effecttsgo/node-builtin-import -- the Windows cleanup child must outlive this process, and scoped ChildProcess kills children on exit
// Windows cleanup must outlive this executable to delete its directory; scoped ChildProcess kills children on exit.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag, Prompt } from "effect/cli";

import * as BootService from "../cloud/bootService.ts";
import {
  findPosixLauncher,
  generatedWindowsShimTarget,
  isVersionExecutable,
  launcherOwnsVersionsDir,
  pinnedRuntimeVersionsDir,
  readPosixLauncherTarget,
  resolveLauncherPath,
} from "../cloud/pinnedRuntime.ts";
import { projectLocationFlags } from "./config.ts";
import * as CliService from "./service.ts";
import { awaitDetachedSpawn } from "../process/windowsVerbatimSpawn.ts";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import { findWindowsShim, launcherAliasPaths } from "./update.ts";

export class CliUninstallError extends Schema.TaggedError<CliUninstallError>()(
  "CliUninstallError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface UninstallPlan {
  readonly service: boolean;
  readonly otherHomeService: string | undefined;
  /** The unit of an installed service whose Liverary home could not be read. */
  readonly unknownHomeService: string | undefined;
  readonly versionsDir: string;
  readonly launchers: ReadonlyArray<string>;
  /** The runtime directory, or only Liverary's own versions in a home T3 Code also uses. */
  readonly runtimeDirs: ReadonlyArray<string>;
  readonly sharedWithT3Code: boolean;
  readonly dataDir: string;
}

/**
 * The version directories holding only Liverary's executable when T3 Code also installed into this
 * home, undefined when the runtime directory is all Liverary's. Both products use the same layout,
 * and Liverary releases before the rename left `t3` executables in its own two homes.
 */
const ownVersionsBesideT3Code = Effect.fn("cli.uninstall.own_versions_beside_t3_code")(function* (
  baseDir: string,
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const suffix = (yield* HostProcess.Platform) === "win32" ? ".exe" : "";
  const home = path.basename(baseDir).toLowerCase();
  if (home === ".liverary" || home === ".t3-custom") return undefined;
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  const own: Array<string> = [];
  let t3Code = home === ".t3";
  for (const version of yield* fs
    .readDirectory(versionsDir)
    .pipe(Effect.orElseSucceed((): Array<string> => []))) {
    const versionDir = path.join(versionsDir, version);
    const liverary = yield* exists(path.join(versionDir, `liverary${suffix}`));
    const t3 = yield* exists(path.join(versionDir, `t3${suffix}`));
    if (liverary && !t3) own.push(versionDir);
    if (t3 && !liverary) t3Code = true;
  }
  return t3Code ? own : undefined;
});

/** Delete only launchers targeting this home's runtime/versions. */
export const findOwnedLauncher = Effect.fn("cli.uninstall.find_launcher")(function* (input: {
  readonly launchedAs: string | undefined;
  readonly versionsDir: string;
}) {
  const platform = yield* HostProcess.Platform;
  if (input.launchedAs === undefined) return undefined;
  if (platform === "win32") {
    const shimPath = input.launchedAs.endsWith(".cmd")
      ? input.launchedAs
      : yield* findWindowsShim(input.launchedAs);
    if (shimPath === undefined) return undefined;
    return (yield* ownsLauncher(shimPath, input.versionsDir)) ? shimPath : undefined;
  }
  return yield* findPosixLauncher({ launchedAs: input.launchedAs, versionsDir: input.versionsDir });
});

/** Whether `launcher` is a link, unedited `liverary` script, or unedited `liverary.cmd` into this home's runtime/versions. */
const ownsLauncher = Effect.fn("cli.uninstall.owns_launcher")(function* (
  launcher: string,
  versionsDir: string,
  sharedWithT3Code = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const realVersionsDir = yield* fs
    .realPath(versionsDir)
    .pipe(Effect.orElseSucceed(() => versionsDir));
  const scriptTarget =
    platform === "win32"
      ? yield* fs.readFileString(launcher).pipe(
          Effect.map(generatedWindowsShimTarget),
          Effect.orElseSucceed(() => undefined),
        )
      : yield* readPosixLauncherTarget(launcher);
  // The link or script text keeps a pruned (dangling) target; the real path sees through a
  // symlinked or junctioned Liverary home.
  const targets = [
    ...(platform === "win32"
      ? []
      : [
          yield* fs.readLink(launcher).pipe(
            Effect.map((link) => path.resolve(path.dirname(launcher), link)),
            Effect.orElseSucceed(() => undefined),
          ),
          yield* fs.realPath(launcher).pipe(Effect.orElseSucceed(() => undefined)),
        ]),
    scriptTarget,
    scriptTarget !== undefined
      ? yield* fs.realPath(scriptTarget).pipe(Effect.orElseSucceed(() => undefined))
      : undefined,
  ];
  return targets.some(
    (target) =>
      target !== undefined &&
      (!sharedWithT3Code || /^liverary(?:\.exe)?$/i.test(path.basename(target))) &&
      (isVersionExecutable(path, versionsDir, target) ||
        isVersionExecutable(path, realVersionsDir, target)),
  );
});

/**
 * Launchers recorded in `runtime/launchers` by the install scripts and `liverary install` that still
 * point into this home's runtime/versions. npx can run a different version than the installed
 * one, so the launcher this process started from does not always name them.
 */
export const findRecordedLaunchers = Effect.fn("cli.uninstall.find_recorded_launchers")(function* (
  versionsDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recorded = yield* fs
    .readFileString(path.join(path.dirname(versionsDir), "launchers"))
    .pipe(Effect.orElseSucceed(() => ""));
  const owned: Array<string> = [];
  for (const launcher of recorded.split(/\r?\n/).filter(Boolean)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

/**
 * The CLI launchers in the install bin dir and on PATH that point into this home's
 * runtime/versions. Installs from before launchers were recorded left them unrecorded.
 */
const findUnrecordedLaunchers = Effect.fn("cli.uninstall.find_unrecorded_launchers")(function* (
  versionsDir: string,
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const candidates = [
    // Resolved as `liverary install` resolves it.
    path.resolve(
      environment["LIVERARY_INSTALL_BIN_DIR"]?.trim() ||
        environment["T3CODE_INSTALL_BIN_DIR"]?.trim() ||
        path.join(home, ".local", "bin"),
    ),
    // A relative PATH entry names a different folder in every working directory.
    ...(environment["PATH"] ?? environment["Path"] ?? "")
      .split(platform === "win32" ? ";" : ":")
      .filter((directory) => path.isAbsolute(directory)),
  ]
    .flatMap((directory) =>
      launcherAliasPaths(
        path,
        path.join(directory, platform === "win32" ? "liverary.cmd" : "liverary"),
      ),
    )
    // A version's own entry on PATH goes with the runtime directory.
    .filter((candidate) => !launcherOwnsVersionsDir(path, versionsDir, candidate));
  const owned: Array<string> = [];
  for (const launcher of new Set(candidates)) {
    if (yield* ownsLauncher(launcher, versionsDir)) owned.push(launcher);
  }
  return owned;
});

// cmd.exe needs verbatim quoting and literal paths, with delayed expansion disabled. The shell
// starts in System32 and runs ping from there, whatever directory `liverary uninstall` was run in.
// Detached, it has no console, so ping would open a window of its own without headless conhost.
export function spawnWindowsRemoval(environment: NodeJS.ProcessEnv, dir: string) {
  const ping = windowsSystem32Path(environment, "ping.exe");
  const conhost = windowsSystem32Path(environment, "conhost.exe");
  return NodeChildProcess.spawn(
    environment["ComSpec"] ?? environment["COMSPEC"] ?? windowsSystem32Path(environment, "cmd.exe"),
    [
      "/d",
      "/v:off",
      "/s",
      "/c",
      '"start "" /wait "%LIVERARY_UNINSTALL_CONHOST%" --headless "%LIVERARY_UNINSTALL_PING%" -n 3 127.0.0.1 >nul & rmdir /s /q "%LIVERARY_UNINSTALL_RUNTIME%""',
    ],
    {
      cwd: NodePath.win32.dirname(ping),
      env: {
        ...process.env,
        LIVERARY_UNINSTALL_CONHOST: conhost,
        LIVERARY_UNINSTALL_PING: ping,
        LIVERARY_UNINSTALL_RUNTIME: dir,
      },
      windowsVerbatimArguments: true,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    },
  );
}

const planUninstall = Effect.fn("cli.uninstall.plan")(function* (input: {
  readonly baseDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const service = yield* BootService.BootService;
  const status = yield* service.status;
  const installedBaseDir =
    status.supported && status.installed ? status.installedBaseDir : undefined;
  const servesThisHome = installedBaseDir !== undefined && status.otherBaseDir === undefined;
  const versionsDir = pinnedRuntimeVersionsDir(path, input.baseDir);
  const runtimeDir = path.dirname(versionsDir);
  const launchedAs = (yield* HostProcess.IsExecutable) ? yield* resolveLauncherPath : undefined;
  const launchedFrom = yield* findOwnedLauncher({ launchedAs, versionsDir });
  const ownVersions = yield* ownVersionsBesideT3Code(input.baseDir, versionsDir);
  const sharedWithT3Code = ownVersions !== undefined;
  const launchers = new Set([
    ...(launchedFrom === undefined
      ? []
      : yield* Effect.filter(launcherAliasPaths(path, launchedFrom), (candidate) =>
          findOwnedLauncher({ launchedAs: candidate, versionsDir }).pipe(
            Effect.map((owned) => owned !== undefined),
          ),
        )),
    ...(yield* findRecordedLaunchers(versionsDir)),
    ...(yield* findUnrecordedLaunchers(versionsDir)),
  ]);
  const plan: UninstallPlan = {
    service: servesThisHome,
    otherHomeService: servesThisHome ? undefined : installedBaseDir,
    unknownHomeService:
      status.supported && status.installed && installedBaseDir === undefined
        ? status.unitPath
        : undefined,
    versionsDir,
    launchers: sharedWithT3Code
      ? yield* Effect.filter(launchers, (launcher) => ownsLauncher(launcher, versionsDir, true))
      : [...launchers],
    runtimeDirs:
      ownVersions ??
      ((yield* fs.exists(runtimeDir).pipe(Effect.orElseSucceed(() => false))) ? [runtimeDir] : []),
    sharedWithT3Code,
    dataDir: path.join(input.baseDir, "data"),
  };
  return plan;
});

export const uninstallCommand = Command.make("uninstall", {
  ...projectLocationFlags,
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription(
      "Remove everything without asking. Required from a script, where there is no prompt.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Remove Liverary CLI from this machine: the background service, the launchers, and every downloaded version. Your projects and threads are kept.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const config = yield* CliService.resolveServiceLocation(flags.baseDir);
      return yield* runUninstall({ baseDir: config.baseDir, assumeYes: flags.yes }).pipe(
        Effect.provide(CliService.layer(config)),
      );
    }),
  ),
);

const logLeftService = (plan: UninstallPlan) =>
  plan.unknownHomeService !== undefined
    ? Console.log(
        `A Liverary service definition was found, but its Liverary home could not be determined, so it was not removed. Check ${plan.unknownHomeService}.`,
      )
    : plan.otherHomeService === undefined
      ? Effect.void
      : Console.log(
          `The Liverary service serves ${plan.otherHomeService}, so it was not removed. Pass \`${BootService.formatBootServiceBaseDirOption(plan.otherHomeService)}\` to remove it.`,
        );

const runUninstall = Effect.fn("cli.uninstall.run")(function* (input: {
  readonly baseDir: string;
  readonly assumeYes: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const service = yield* BootService.BootService;
  const plan = yield* planUninstall({ baseDir: input.baseDir });

  if (!plan.service && plan.launchers.length === 0 && plan.runtimeDirs.length === 0) {
    yield* Console.log(`Nothing to remove: Liverary CLI is not installed for ${input.baseDir}.`);
    if (!(yield* HostProcess.IsExecutable)) {
      yield* Console.log(
        "  This Liverary CLI is running from a Node script. For a source build, remove the checkout when you no longer need it.",
      );
    }
    yield* logLeftService(plan);
    return;
  }

  yield* Console.log("This will remove:");
  if (plan.service) yield* Console.log("  the background service (stopping it first)");
  for (const launcher of plan.launchers) yield* Console.log(`  the launcher at ${launcher}`);
  for (const dir of plan.runtimeDirs) {
    yield* Console.log(
      plan.sharedWithT3Code ? `  ${dir}` : `  every downloaded version under ${dir}`,
    );
  }
  if (plan.sharedWithT3Code) {
    yield* Console.log(
      `T3 Code also uses ${input.baseDir}, so its versions and commands are kept.`,
    );
  }
  yield* Console.log(
    `Your projects, threads, and settings under ${plan.dataDir} are kept. Delete that directory yourself if you want them gone too.`,
  );

  if (!input.assumeYes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* new CliUninstallError({
        reason:
          "Not a terminal, so nothing was removed. Rerun with --yes to confirm from a script.",
      });
    }
    const confirmed = yield* Prompt.run(
      Prompt.Confirm({ message: "Remove Liverary CLI from this machine?", initial: false }),
    ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
    if (!confirmed) {
      yield* Console.log("Left as is.");
      return;
    }
  }

  // The prompt can wait a long time; keep a service or launcher that changed hands meanwhile.
  if (plan.service && (yield* service.status).otherBaseDir !== undefined) {
    yield* Console.log("Left the background service: it now serves another Liverary home.");
  } else if (plan.service) {
    yield* service.uninstall;
    yield* Console.log("Removed the background service.");
  }
  for (const launcher of plan.launchers) {
    if (!(yield* ownsLauncher(launcher, plan.versionsDir, plan.sharedWithT3Code))) {
      yield* Console.log(`Left ${launcher}: it no longer runs this Liverary CLI.`);
      continue;
    }
    yield* fs.remove(launcher, { force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new CliUninstallError({
            reason: `Could not remove the launcher at ${launcher}.`,
            cause,
          }),
      ),
    );
    yield* Console.log(`Removed ${launcher}.`);
  }
  for (const runtimeDir of plan.runtimeDirs) {
    // Windows refuses to unlink this running executable; a detached shell removes it after exit.
    if (platform === "win32") {
      const notScheduled = () =>
        new CliUninstallError({
          reason: `Could not schedule removal of ${runtimeDir}. Delete it yourself once this window is closed.`,
        });
      yield* awaitDetachedSpawn(() => spawnWindowsRemoval(environment, runtimeDir)).pipe(
        Effect.mapError(notScheduled),
      );
      yield* Console.log(`${runtimeDir} will be removed once Liverary CLI exits.`);
    } else {
      yield* fs
        .remove(runtimeDir, { recursive: true, force: true })
        .pipe(
          Effect.mapError(
            (cause) => new CliUninstallError({ reason: `Could not remove ${runtimeDir}.`, cause }),
          ),
        );
      yield* Console.log(`Removed ${runtimeDir}.`);
    }
  }
  yield* Console.log("");
  yield* Console.log("Liverary CLI is uninstalled. Thanks for trying Liverary.");
  yield* logLeftService(plan);
});

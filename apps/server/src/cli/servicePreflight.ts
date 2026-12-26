import * as FileSystem from "effect/FileSystem";
import { bootServiceUnitPaths } from "../cloud/bootService.ts";
import {
  decodeServiceUnit,
  serviceUnitBaseDirOf,
  serviceUnitProgramOf,
} from "../cloud/serviceProtocol.ts";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import packageJson from "../../package.json" with { type: "json" };
import { runningLauncherVersion, runServicePreflight } from "../cloud/servicePreflight.ts";
import {
  decodeServiceLauncherContext,
  SERVICE_LAUNCHER_CONTEXT_ENV,
} from "../cloud/serviceProtocol.ts";
import { databaseLiveBytes } from "../persistence/databaseMigrationHead.ts";
import { migrationPrefetchBytes } from "../persistence/Migrations.ts";
import { AGENT_THREAD_ENV } from "../preview/PortScanner.ts";
import * as ProcessRunner from "../processRunner.ts";
import { hostShellWord } from "./invocation.ts";

/** The version of the launcher the installed service definition starts next, which can be newer than
    the running one. With `baseDir`, only when the service runs that Liverary home. */
const installedLauncherVersion = Effect.fn("cloud.service_preflight.installed_launcher_version")(
  function* (baseDir?: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const [unitPath] = yield* bootServiceUnitPaths();
    if (unitPath === undefined) return undefined;
    const unit = yield* fs.readFile(unitPath).pipe(
      Effect.map(decodeServiceUnit),
      Effect.orElseSucceed(() => undefined),
    );
    if (unit === undefined) return undefined;
    const program = serviceUnitProgramOf(unit);
    if (program === undefined) return undefined;
    if (baseDir !== undefined) {
      const unitBaseDir = serviceUnitBaseDirOf(unit);
      if (unitBaseDir === undefined) return undefined;
      const canonical = (value: string) =>
        fs.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)));
      if ((yield* canonical(unitBaseDir)) !== (yield* canonical(baseDir))) return undefined;
    }
    const directory = path.dirname(program);
    if (path.basename(directory) !== "launcher") return path.basename(directory);
    // A macOS launch agent runs a copy at a fixed path; the file beside it names its version.
    return yield* fs.readFileString(path.join(directory, ".install-complete")).pipe(
      Effect.map((version) => version.trim()),
      Effect.orElseSucceed(() => undefined),
    );
  },
);

// Remote and local updates pass the same arguments, but only the server's own request runs here
// with its launcher's context and directly under it. CLIs that clear the context for a local update
// need no more; older ones pass it on, so there a thread id from a Liverary terminal or agent marks it.
// A server can inherit a thread id too, so finding its launcher comes first.
export const trialUnderLauncher = Effect.fn("cli.service_preflight.trial")(function* (
  databasePath: string,
  launcherProtocol: number,
) {
  const environment = yield* HostProcess.Environment;
  const launcher = decodeServiceLauncherContext(environment[SERVICE_LAUNCHER_CONTEXT_ENV] ?? "");
  if (launcher === undefined) return undefined;
  // Only the running launcher can say this. The installed unit can name a newer runtime than the
  // one still running: a committed update repoints it without restarting the launcher.
  if (launcher.waitsForMigrations) return undefined;
  const running = yield* runningLauncherVersion;
  if (running === undefined && environment[AGENT_THREAD_ENV]) return undefined;
  const available = yield* HostProcess.AvailableMemoryBytes;
  const platform = yield* HostProcess.Platform;
  // The server's database is in <Liverary home>/data. Always pass --base-dir so an outside shell's
  // LIVERARY_HOME cannot redirect the update away from this service.
  const path = yield* Path.Path;
  const baseDir = path.dirname(path.dirname(databasePath));
  const home = `--base-dir ${hostShellWord(platform, baseDir)}`;
  return {
    updateCommand: `liverary update ${packageJson.version} --yes ${home}`,
    restartCommand: `liverary service restart ${home}`,
    runningLauncherVersion: running,
    // A server whose launcher cannot be told may not run under the service at all.
    nextLauncherVersion: running
      ? yield* installedLauncherVersion(baseDir).pipe(Effect.provide(ProcessRunner.layer))
      : undefined,
    launcherVersion:
      launcherProtocol === 3
        ? yield* installedLauncherVersion().pipe(Effect.provide(ProcessRunner.layer))
        : undefined,
    lastUpdate: launcher.update,
    liveBytes: databaseLiveBytes(databasePath),
    cacheBytes: migrationPrefetchBytes(available()),
  };
});

export const servicePreflightCommand = Command.make("__service-preflight", {
  databasePath: Flag.String("database-path"),
  launcherProtocol: Flag.Int("launcher-protocol"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ databasePath, launcherProtocol }) =>
    trialUnderLauncher(databasePath, launcherProtocol).pipe(
      Effect.flatMap((trial) =>
        Console.log(JSON.stringify(runServicePreflight({ databasePath, launcherProtocol, trial }))),
      ),
      Effect.asVoid,
    ),
  ),
);

export function runServicePreflightCli(args: ReadonlyArray<string>) {
  Command.runWith(servicePreflightCommand, { version: packageJson.version })(args).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
}

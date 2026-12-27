import {
  codexAppServerEnvironment,
  resolveCodexAppServerArgs,
} from "../../provider/CodexProvider.ts";
import { trackAgentProcess, AgentScope } from "@liverary/shared/AgentScope";
import * as HostProcess from "@liverary/shared/HostProcess";
import { resolveSpawnCommand } from "@liverary/shared/shell";
import * as CodexClient from "effect-codex-app-server/client";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as WindowsProcessEnvironment from "../../process/windowsProcessEnvironment.ts";
import * as ProviderEventLoggers from "@liverary/provider-core/server/ProviderEventLoggers";
import { resolveCodexLaunchArgs } from "../../provider/codexLaunchArgs.ts";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import {
  CODEX_DRIVER_KIND,
  type CodexAppServerClientFactoryShape,
  type CodexAppServerClientOpenInput,
} from "./CodexAdapterSupport.ts";
import { makeCodexAppServerProtocolLogger } from "./codexProtocolLog.ts";

// Without a deadline the spawner waits indefinitely for a process that ignores SIGTERM.
const CODEX_APP_SERVER_FORCE_KILL_AFTER = "2 seconds";

export const makeCodexAppServerSpawnCommand = Effect.fn(
  "CodexAdapter.makeCodexAppServerSpawnCommand",
)(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly extendEnv?: boolean | undefined;
  readonly threadId?: string | undefined;
}) {
  const launch = yield* (yield* AgentScope).wrap({
    command: input.command,
    args: input.args,
    name: "codex",
    threadId: input.threadId,
    env: input.env,
    shared: true,
  });
  const spawnCommand = yield* resolveSpawnCommand(launch.command, launch.args, {
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
  });
  const command = ChildProcess.make(spawnCommand.command, spawnCommand.args, {
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.extendEnv === undefined ? {} : { extendEnv: input.extendEnv }),
    shell: spawnCommand.shell,
    forceKillAfter: CODEX_APP_SERVER_FORCE_KILL_AFTER,
  });
  return { command, unit: launch.unit };
});

/** Codex sets this on every command it starts, to that command's item id. */
export const CODEX_COMMAND_ITEM_ENV = "CODEX_TOOL_CALL_ID";
/** The native Codex behind `pid`: a launcher becomes it or, like npm's, runs it as a child. */
const findCodexProgram = Effect.fn("CodexAdapter.findCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const platform = yield* HostProcess.Platform;
  const programs: Array<string> = [];
  if (platform === "linux") {
    const children = yield* fileSystem
      .readFileString(`/proc/${pid}/task/${pid}/children`)
      .pipe(Effect.orElseSucceed(() => ""));
    for (const candidate of [pid, ...children.split(" ").filter(Boolean)]) {
      const link = yield* fileSystem
        .readLink(`/proc/${candidate}/exe`)
        .pipe(Effect.orElseSucceed(() => ""));
      programs.push(link);
    }
  } else if (platform === "darwin") {
    // Codex leads its own process group. `ps` can show a bare "codex" where lsof has the path.
    // The limit is for lsof, which closes every possible fd. The locale keeps non-ASCII paths readable.
    const files = yield* spawner
      .string(
        ChildProcess.make("/bin/sh", [
          "-c",
          'ulimit -n 256 2>/dev/null; LC_ALL=en_US.UTF-8 exec /usr/sbin/lsof "$@"',
          "lsof",
          "-nP",
          "-w",
          "-a",
          "-g",
          String(pid),
          "-d",
          "txt",
          "-Fn",
        ]),
      )
      .pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
    for (const line of files.split("\n")) if (line.startsWith("n")) programs.push(line.slice(1));
  }
  const program = programs.find((path) =>
    /^\/(?:.*\/)?codex(?:-[^/]*)?(?: \(deleted\))?$/.test(path),
  );
  if (program === undefined) return undefined;
  return yield* fileSystem.realPath(program).pipe(Effect.orElseSucceed(() => program));
});

const watchCodexProgram = Effect.fn("CodexAdapter.watchCodexProgram")(function* (
  pid: number,
  fileSystem: FileSystem.FileSystem,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
) {
  const program = yield* findCodexProgram(pid, fileSystem, spawner);
  if (program === undefined) return Effect.succeed(false);
  const identify = fileSystem.stat(program).pipe(
    Effect.map(
      ({ ino, size, mtime }) =>
        `${Option.getOrUndefined(ino)}:${size}:${Option.getOrUndefined(mtime)?.getTime()}`,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? "gone" : undefined)),
  );
  const launched = yield* identify;
  const onLinux = (yield* HostProcess.Platform) === "linux";
  // Linux marks a deleted program. Asked last, or `launched` could already be the new program.
  if (onLinux && (yield* findCodexProgram(pid, fileSystem, spawner))?.endsWith(" (deleted)")) {
    return Effect.succeed(true);
  }
  // A path missing without that mark is inside a container.
  if (launched === "gone") return Effect.succeed(!onLinux);
  return identify.pipe(
    Effect.map(
      (current) => current !== undefined && launched !== undefined && current !== launched,
    ),
  );
});

export const openCodexAppServerClient: (
  input: CodexAppServerClientOpenInput,
) => Effect.Effect<
  Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>,
  ProviderAdapter.ProviderAdapterOpenSessionError,
  | Scope.Scope
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | PortScanner.PortDiscovery
  | ProviderEventLoggers.ProviderEventLoggers
> = Effect.fn("CodexAdapter.open")(function* (input: CodexAppServerClientOpenInput) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
  const agentScope = yield* AgentScope;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const scope = yield* Scope.Scope;
  const environment = {
    ...codexAppServerEnvironment(input.environment),
    ...(input.settings.homePath ? { CODEX_HOME: input.settings.homePath } : {}),
  };
  const binaryPath = input.settings.binaryPath || "codex";
  const args = yield* resolveCodexAppServerArgs({
    binaryPath,
    launchArgs: resolveCodexLaunchArgs(input.settings.launchArgs, input.environment),
    cwd: yield* HostProcess.WorkingDirectory,
    environment,
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  const { command, unit } = yield* makeCodexAppServerSpawnCommand({
    command: binaryPath,
    args,
    env: environment,
    threadId: input.threadId,
  }).pipe(Effect.provideService(AgentScope, agentScope));
  // Finalizers run in reverse order: reap detached work after terminating the app-server.
  if (unit !== undefined) yield* Scope.addFinalizer(scope, agentScope.stop(unit));
  const handle = yield* spawner.spawn(command).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.mapError(
      (cause) =>
        new ProviderAdapter.ProviderAdapterOpenSessionError({
          driver: CODEX_DRIVER_KIND,
          providerSessionId: input.providerSessionId,
          cause,
        }),
    ),
  );
  yield* trackAgentProcess(agentScope, scope, handle.pid, "codex");
  if (unit !== undefined) yield* agentScope.hold(unit, handle.pid);
  // Its shells carry each thread's LIVERARY_THREAD_ID, so port discovery reads listeners' threads.
  yield* Effect.acquireRelease(Effect.sync(portDiscovery.trackAgent), (release) =>
    Effect.sync(release),
  );
  const protocolLogger = makeCodexAppServerProtocolLogger({
    nativeEventLogger,
    providerSessionId: input.providerSessionId,
  });
  const clientOptions: CodexClient.CodexAppServerClientOptions =
    protocolLogger === undefined
      ? {}
      : {
          logIncoming: true,
          logOutgoing: true,
          logger: protocolLogger,
        };
  const context = yield* Layer.build(CodexClient.layerChildProcess(handle, clientOptions));
  const client = {
    ...(yield* Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(context))),
    watchProgram: watchCodexProgram(handle.pid, fileSystem, spawner),
  };
  const jobPids = agentScope.windowsJobPids;
  if (unit === undefined || jobPids === undefined) return client;
  return {
    ...client,
    windowsShellThreads: Effect.gen(function* () {
      const binding = yield* WindowsProcessEnvironment.NativeBinding;
      if (binding === null) return [];
      // MCP servers also inherit LIVERARY_THREAD_ID. Codex stamps CODEX_THREAD_ID on its shells.
      const processes = WindowsProcessEnvironment.readNativeWindowsProcessEnvironments(
        binding,
        jobPids(unit),
        "CODEX_THREAD_ID",
      );
      if (!processes) return [];
      return [...processes.values()].flatMap(({ value }) => (value ? [value] : []));
    }),
  };
});

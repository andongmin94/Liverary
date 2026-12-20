import {
  type Options as ClaudeQueryOptions,
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess as ClaudeSpawnedProcess,
} from "@anthropic-ai/claude-agent-sdk";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the SDK takes a Node ChildProcess for the CLI.
import * as NodeChildProcess from "node:child_process";
import { AgentScope } from "@liverary/shared/AgentScope";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as ProviderProcesses from "../../process/providerProcesses.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import * as HostProcess from "@liverary/shared/HostProcess";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the SDK's synchronous spawn callback needs a marker per child.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { NativeTelemetryClient } from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { signalProcessGroup } from "@liverary/provider-core/server/processGroup";

const CLAUDE_SCRIPT_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx"];

export const isClaudeScript = (binaryPath: string) =>
  CLAUDE_SCRIPT_EXTENSIONS.some((ext) => binaryPath.endsWith(ext));

// Matches the stderr tail the SDK keeps for a CLI it spawns itself.
const CLAUDE_STDERR_TAIL_LENGTH = 2_048;
// The process group is killed on exit, so its stderr closes promptly.
const CLAUDE_STDERR_DRAIN_TIMEOUT = Duration.seconds(1);
// How often a working CLI's process tree is recorded when no agent scope will stop what it leaves.
const CLAUDE_DESCENDANT_POLL = "1 second";
// Names one CLI in the environment of every process it starts, so a detached job is found by it.
const CLAUDE_CLI_MARKER_ENV = "LIVERARY_CLAUDE_CLI";

// fd 4 gates the launch until the server has recorded the process it is about to become.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
// The watcher finds `sleep` in the system directories first: an inherited PATH entry on a hung
// mount would stall its lookup before the KILL, leaving a CLI that ignores TERM alive.
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "read -r _ <&4 || exit 1",
  "exec 4<&-",
  "{ trap '' TERM; PATH=/usr/bin:/bin${PATH:+:$PATH}; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

/**
 * Kill the CLI's group on exit to stop MCP grandchildren; `onExit` stops its agent scope for
 * setsid daemons. The CLI keeps working after its pipes close, so a watcher stops the group on
 * EOF from a pipe only this server holds, including when the server crashes. `register` records
 * the CLI before it may run, so a restarted server can reap it if the watcher did not.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  onExit?: () => void,
  onStderr: (text: string) => void = () => {},
  onStderrClose: () => void = () => {},
  register?: (pid: number) => () => void,
  spawn: LaunchedChild.Spawn = LaunchedChild.spawnNative,
): ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once"> {
  // Relative to the server's cwd, as a native cwd is; the `./` keeps CDPATH out of it.
  const cwd = options.cwd ?? ".";
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      CLAUDE_GROUP_WATCH_SCRIPT,
      "liverary-claude",
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      options.command,
      ...options.args,
    ],
    {
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  let forget: (() => void) | undefined;
  // Always drained, so a chatty CLI never blocks on a full stderr pipe.
  child.stderr?.setEncoding("utf8").on("data", onStderr).once("close", onStderrClose);
  child.once("exit", () => {
    try {
      signalProcessGroup(child.pid ?? 0, "SIGKILL");
    } catch {}
    try {
      forget?.();
    } catch {}
    onExit?.();
  });
  const gate = child.stdio[4];
  const release = (pid: number) => {
    if (gate === null || gate === undefined || !("end" in gate)) return;
    try {
      forget = register?.(pid);
      gate.on("error", () => child.kill("SIGKILL"));
      gate.end("ready\n");
    } catch (cause) {
      child.kill("SIGKILL");
      gate.destroy();
      throw cause;
    }
  };
  if (child.pid !== undefined) release(child.pid);
  else {
    // A launched child has its pid once it has started; until then the gate holds it.
    child.once("spawn", () => {
      try {
        release(child.pid ?? 0);
      } catch {}
    });
  }
  // Node's typings make stdin and stdout nullable once stdio has a fourth entry; both are pipes.
  return child as ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once">;
}

interface ClaudeProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly startTimeSeconds: number;
  readonly startTimeMicros?: number;
}

const isClaudeProcessRow = Schema.is(
  Schema.Struct({
    pid: Schema.Int,
    ppid: Schema.Int,
    pgid: Schema.Int,
    startTimeSeconds: Schema.Int,
  }),
);

/** Parses the C-locale, UTC output of `ps -A -o pid=,ppid=,pgid=,lstart=`. */
function parseClaudeProcessTable(table: string): ReadonlyArray<ClaudeProcessRow> {
  return table.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, ...started] = line.trim().split(/\s+/);
    const start = DateTime.make(started.join(" ") + " GMT");
    if (Option.isNone(start)) return [];
    const row = {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startTimeSeconds: DateTime.toEpochSeconds(start.value),
    };
    return isClaudeProcessRow(row) ? [row] : [];
  });
}

// A job leading its own group takes the processes it started since with it.
function killClaudeDescendant(row: ClaudeProcessRow) {
  try {
    if (row.pgid === row.pid) signalProcessGroup(row.pid, "SIGKILL");
    else process.kill(row.pid, "SIGKILL");
  } catch {}
}

function indexClaudeProcessTable(rows: ReadonlyArray<ClaudeProcessRow>) {
  return {
    byPid: new Map(rows.map((row) => [row.pid, row] as const)),
    children: Map.groupBy(rows, (row) => row.ppid),
  };
}

type ClaudeProcessTable = ReturnType<typeof indexClaudeProcessTable>;

const MACOS_APP_BUNDLE_EXECUTABLE = /^\/(?:.+\/)?[^/]+\.app\/Contents\/MacOS\/.+/i;

function parseMarkedMacOsPsPids(psEnvOutput: string, marker: string): ReadonlySet<number> {
  return new Set(
    psEnvOutput.split("\n").flatMap((line) => {
      const [pid, ...words] = line.trim().split(/\s+/);
      return words.includes(marker) ? [Number(pid)] : [];
    }),
  );
}

function parsePsExecutablePaths(psCommOutput: string): ReadonlyMap<number, string> {
  const executables = new Map<number, string>();
  for (const line of psCommOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line.trimEnd());
    if (match) executables.set(Number(match[1]), match[2]!);
  }
  return executables;
}

function findProcessRootInTable(
  row: ClaudeProcessRow,
  byPid: ReadonlyMap<number, ClaudeProcessRow>,
): ClaudeProcessRow {
  let current = row;
  const seen = new Set<number>([current.pid]);
  while (current.ppid !== 1) {
    const parent = byPid.get(current.ppid);
    if (parent === undefined || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    current = parent;
  }
  return current;
}

/**
 * Selects macOS processes carrying `marker` in `ps -E` output, except LaunchServices-launched
 * `.app` bundles (`ppid === 1` with an executable under `.app/Contents/MacOS/`) and their
 * descendants in `rows`. A launchd root whose executable is unknown is spared too.
 */
export function selectMarkedMacOsDescendants(
  rows: ReadonlyArray<ClaudeProcessRow>,
  psEnvOutput: string,
  marker: string,
  readExecutables: (pids: ReadonlyArray<number>) => Effect.Effect<string>,
): Effect.Effect<ReadonlyArray<ClaudeProcessRow>> {
  const marked = parseMarkedMacOsPsPids(psEnvOutput, marker);
  const byPid = new Map(rows.map((row) => [row.pid, row] as const));
  const candidates = rows.flatMap((row) =>
    marked.has(row.pid) ? [{ row, root: findProcessRootInTable(row, byPid) }] : [],
  );
  const launchdRoots = new Set(
    candidates.flatMap(({ root }) => (root.ppid === 1 ? [root.pid] : [])),
  );
  if (launchdRoots.size === 0) return Effect.succeed(candidates.map(({ row }) => row));
  // `comm` is the executable path, never argv, so a CLI job passing a `.app` path is still stopped.
  return readExecutables([...launchdRoots]).pipe(
    Effect.map((psCommOutput) => {
      const executables = parsePsExecutablePaths(psCommOutput);
      return candidates.flatMap(({ row, root }) => {
        if (root.ppid !== 1) return [row];
        const executable = executables.get(root.pid);
        return executable === undefined || MACOS_APP_BUNDLE_EXECUTABLE.test(executable)
          ? []
          : [row];
      });
    }),
  );
}

function claudeDescendants(
  { children }: ClaudeProcessTable,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ClaudeProcessRow> {
  const found: Array<ClaudeProcessRow> = [];
  const seen = new Set<number>(rootPids);
  const pending = [...rootPids];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      pending.push(child.pid);
    }
  }
  return found;
}

/** What one CLI started, validated by pid and start time on every successful read. */
function makeClaudeDescendantTracker(cliPid: number) {
  const tracked = new Map<number, ClaudeProcessRow>();
  let cliStartSeconds: number | undefined;
  const record = (table: ClaudeProcessTable, cliRunning: boolean) => {
    // An empty table means the read failed. Keep the previous observations for a later read.
    if (table.byPid.size === 0) return;
    if (cliRunning) cliStartSeconds ??= table.byPid.get(cliPid)?.startTimeSeconds;
    const roots = cliRunning ? [cliPid] : [];
    for (const [pid, row] of tracked) {
      const current = table.byPid.get(pid);
      if (
        current?.startTimeSeconds === row.startTimeSeconds &&
        (current.startTimeMicros === undefined ||
          row.startTimeMicros === undefined ||
          current.startTimeMicros === row.startTimeMicros)
      ) {
        roots.push(pid);
        // Preserve the finer identity across an intervening ps fallback.
        tracked.set(
          pid,
          current.startTimeMicros === undefined && row.startTimeMicros !== undefined
            ? { ...current, startTimeMicros: row.startTimeMicros }
            : current,
        );
      } else tracked.delete(pid);
    }
    for (const row of claudeDescendants(table, roots)) tracked.set(row.pid, row);
  };
  return {
    tracked: tracked as ReadonlyMap<number, ClaudeProcessRow>,
    record,
    /** Processes the table lists that started no earlier than the CLI, other than its tree. */
    startedSince: (table: ClaudeProcessTable) =>
      cliStartSeconds === undefined
        ? []
        : [...table.byPid.values()].filter(
            (row) =>
              row.pid !== cliPid &&
              !tracked.has(row.pid) &&
              row.startTimeSeconds >= cliStartSeconds!,
          ),
  };
}

/**
 * Process table reads for every working CLI. A poll reads the table once for all of them, so the
 * `ps` cost does not grow with open sessions. Jobs start only while a CLI works, so an idle CLI is
 * left out of polls; its turn ends with one last read.
 */
export function makeClaudeDescendantPoll(
  readProcessTable: Effect.Effect<ReadonlyArray<ClaudeProcessRow>>,
) {
  const live = new Set<ReturnType<typeof makeClaudeDescendantTracker>>();
  // Polls, session closes and exits read one at a time, so each table is newer than all recorded,
  // and a pid and start time it no longer lists never run again.
  const reading = Semaphore.makeUnsafe(1);
  const indexedTable = readProcessTable.pipe(Effect.map(indexClaudeProcessTable));
  const read = <A>(apply: (table: ClaudeProcessTable) => A) =>
    reading.withPermits(1)(indexedTable.pipe(Effect.map(apply)));
  return {
    // A table read before a CLI started may list an older process under its pid, so a poll records
    // only into the CLIs working when its read began.
    poll: Effect.suspend(() =>
      live.size === 0
        ? Effect.void
        : reading
            .withPermits(1)(
              Effect.suspend(() => {
                const working = [...live];
                return indexedTable.pipe(
                  Effect.map((rows) => {
                    for (const tracker of working)
                      if (live.has(tracker)) tracker.record(rows, true);
                  }),
                );
              }),
            )
            .pipe(Effect.withSpan("ClaudeAgentSdkQueryRunner.trackDescendants")),
    ),
    track: (cliPid: number) => {
      const tracker = makeClaudeDescendantTracker(cliPid);
      let exited = false;
      const refresh = read((rows) => void tracker.record(rows, !exited));
      return {
        tracked: tracker.tracked,
        refresh,
        /** Polls this CLI from now until its turn settles. */
        work: () => {
          if (!exited) live.add(tracker);
        },
        settle: Effect.suspend(() => {
          live.delete(tracker);
          return exited ? Effect.void : refresh;
        }),
        /**
         * Reads the table after the CLI exited: what it left that is still the same process, and
         * what else started since the CLI did, which a job that left its tree may be among.
         */
        leftovers: Effect.sync(() => {
          exited = true;
          live.delete(tracker);
        }).pipe(
          Effect.andThen(
            read((rows) => {
              tracker.record(rows, false);
              return rows.byPid.size === 0
                ? { tracked: [], startedSince: [] }
                : {
                    tracked: [...tracker.tracked.values()],
                    startedSince: tracker.startedSince(rows),
                  };
            }),
          ),
        ),
      };
    },
    hasLive: () => live.size > 0,
  };
}

export const makeClaudeProcessLauncher = Effect.fn("ClaudeProcess.makeLauncher")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const providerProcesses = yield* ProviderProcesses.ProviderProcesses;
  const platform = yield* HostProcess.Platform;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  // On Linux the server's spawner is the process launcher, so the CLI never forks the server.
  const launchChild = platform === "linux" ? LaunchedChild.makeLaunch(spawner) : undefined;
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const processRunner = yield* ProcessRunner.make();
  const psProcessTable = processRunner
    .run({
      command: "ps",
      args: ["-A", "-o", "pid=,ppid=,pgid=,lstart="],
      env: { LC_ALL: "C", TZ: "UTC0" },
      timeout: "5 seconds",
    })
    .pipe(
      Effect.map((result) => (result.code === 0 ? parseClaudeProcessTable(result.stdout) : [])),
      Effect.orElseSucceed(() => []),
    );
  const monitor = Option.getOrUndefined(yield* Effect.serviceOption(NativeTelemetryClient));
  const nativeTable = platform === "darwin" ? monitor?.processIdentities : undefined;
  // Both readers use epoch seconds so a sidecar restart preserves tracked orphans.
  const readProcessTable =
    nativeTable === undefined
      ? psProcessTable
      : nativeTable.pipe(
          Effect.flatMap((rows) => {
            const table: ClaudeProcessRow[] = [];
            for (const { pid, ppid, pgid, startTimeMicros } of rows) {
              if (pgid === undefined || startTimeMicros === undefined) return psProcessTable;
              table.push({
                pid,
                ppid,
                pgid,
                startTimeSeconds: Math.floor(startTimeMicros / 1_000_000),
                startTimeMicros,
              });
            }
            return table.length === 0 ? psProcessTable : Effect.succeed(table);
          }),
          Effect.catch(() => psProcessTable),
        );
  // Without an agent scope, a job that left the CLI's group escapes the group kill and is
  // re-parented once the CLI exits. So the CLI's tree is recorded while it runs, and what is
  // still the same process (pid and start time) is stopped after it exits.
  const descendantPoll = makeClaudeDescendantPoll(readProcessTable);
  // One poll serves every CLI. The first tracked CLI starts it; it stops once none is left.
  let polling: Fiber.Fiber<unknown> | undefined;
  const startPolling = () => {
    polling ??= runFork(
      descendantPoll.poll.pipe(
        Effect.repeat({
          schedule: Schedule.spaced(CLAUDE_DESCENDANT_POLL),
          // Cleared in the same step that ends the poll, so the next tracked CLI starts a new one.
          while: () => {
            if (descendantPoll.hasLive()) return true;
            polling = undefined;
            return false;
          },
        }),
      ),
    );
  };
  /** Which rows still carry `marker` (`NAME=value`) in their launch environment. */
  const withMarker = (rows: ReadonlyArray<ClaudeProcessRow>, marker: string) => {
    if (rows.length === 0) return Effect.succeed([]);
    if (platform === "linux") {
      return Effect.forEach(
        rows,
        (row) =>
          fileSystem.readFileString(`/proc/${row.pid}/environ`).pipe(
            Effect.map((environ) => (environ.split("\0").includes(marker) ? [row] : [])),
            Effect.orElseSucceed(() => []),
          ),
        { concurrency: 16 },
      ).pipe(Effect.map((marked) => marked.flat()));
    }
    // macOS `ps -E` appends each process's launch environment to its argv with spaces.
    return processRunner
      .run({
        command: "ps",
        args: ["-E", "-ww", "-o", "pid=,command=", "-p", rows.map((row) => row.pid).join(",")],
        timeout: "5 seconds",
        maxOutputBytes: 8 * 1024 * 1024,
      })
      .pipe(
        Effect.flatMap((result) =>
          selectMarkedMacOsDescendants(rows, result.stdout, marker, (pids) =>
            processRunner
              .run({
                command: "ps",
                args: ["-ww", "-o", "pid=,comm=", "-p", pids.join(",")],
                timeout: "5 seconds",
              })
              // `ps -p` exits 1 when any pid has exited but still lists the rest.
              .pipe(
                Effect.map((comm) => comm.stdout),
                Effect.orElseSucceed(() => ""),
              ),
          ),
        ),
        Effect.orElseSucceed(() => []),
      );
  };
  const trackDescendants = (cliPid: number, marker: string) => {
    const tracker = descendantPoll.track(cliPid);
    const work = () => {
      tracker.work();
      startPolling();
    };
    work();
    // A detached job (`nohup … &`) can leave the tree before a poll sees it and sit in its dead
    // shell's group, so what started since the CLI is also checked for the CLI's marker.
    const stop = tracker.leftovers.pipe(
      Effect.flatMap(({ tracked, startedSince }) => {
        for (const row of tracked) killClaudeDescendant(row);
        return withMarker(startedSince, marker);
      }),
      Effect.map((rows) => {
        for (const row of rows) killClaudeDescendant(row);
      }),
    );
    return { refresh: tracker.refresh, work, settle: tracker.settle, stop };
  };

  return Effect.fn("ClaudeProcess.prepare")(function* (
    queryOptions: ClaudeQueryOptions,
    threadId: string | undefined,
  ) {
    // The SDK can prepend a scope wrapper to native binaries; script entries run through node.
    const binaryPath = queryOptions.pathToClaudeCodeExecutable;
    const launch =
      binaryPath === undefined || isClaudeScript(binaryPath)
        ? undefined
        : yield* agentScope.wrap({
            command: binaryPath,
            args: [],
            name: "claude",
            threadId,
            env: queryOptions.env,
          });
    const options =
      launch === undefined || launch.args.length === 0
        ? queryOptions
        : {
            ...queryOptions,
            pathToClaudeCodeExecutable: launch.command,
            executableArgs: [...launch.args, ...(queryOptions.executableArgs ?? [])],
          };
    const unit = launch?.unit;
    const stopScope = unit === undefined ? undefined : () => void runFork(agentScope.stop(unit));

    // Only a CLI that fails before its first message explains itself on
    // stderr. The known root refusal becomes a curated failure; any other
    // stderr can hold private text, so it stays out of turn failures.
    let stderrTail = "";
    let stderrClosed: Promise<void> = Promise.resolve();
    let answered = false;
    const appendStderr = (text: string) => {
      if (answered) return;
      stderrTail = (stderrTail + text).slice(-CLAUDE_STDERR_TAIL_LENGTH);
    };
    let descendants: ReturnType<typeof trackDescendants> | undefined;
    const spawnProcess =
      options.spawnClaudeCodeProcess ??
      ((spawnOptions: ClaudeSpawnOptions) => {
        // Node can report "exit" before it has read the stderr the CLI wrote.
        let stderrDone = () => {};
        stderrClosed = new Promise((resolve) => (stderrDone = resolve));
        if (platform !== "win32") {
          const cliId = NodeCrypto.randomUUID();
          const child = spawnClaudeProcessGroup(
            unit === undefined
              ? {
                  ...spawnOptions,
                  env: { ...spawnOptions.env, [CLAUDE_CLI_MARKER_ENV]: cliId },
                }
              : spawnOptions,
            stopScope,
            appendStderr,
            stderrDone,
            providerProcesses.register,
            launchChild,
          );
          if (unit === undefined) {
            const track = (pid: number) => {
              const unregister = agentScope.processes?.register(pid, "claude", threadId);
              if (unregister) child.once("exit", unregister);
              const tracker = trackDescendants(pid, `${CLAUDE_CLI_MARKER_ENV}=${cliId}`);
              child.once("exit", () => runFork(tracker.stop));
              descendants = tracker;
            };
            if (child.pid !== undefined) track(child.pid);
            else child.once("spawn", () => child.pid !== undefined && track(child.pid));
          }
          return child;
        }
        const child = SpawnWorker.spawnPiped(spawnOptions.command, spawnOptions.args, {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          signal: spawnOptions.signal,
          windowsHide: true,
        });
        if (unit !== undefined && stopScope !== undefined) {
          // The job holds what the CLI starts, including work whose shell has exited.
          const hold = (pid: number) => runFork(agentScope.hold(unit, pid));
          if (child.pid !== undefined) hold(child.pid);
          else child.once("spawn", () => child.pid !== undefined && hold(child.pid));
          child.once("exit", stopScope);
        }
        child.stderr
          .setEncoding("utf8")
          .on("data", (chunk: string) => {
            appendStderr(chunk);
            options.stderr?.(chunk);
          })
          .once("close", stderrDone);
        return child;
      });
    let spawnedProcess: ClaudeSpawnedProcess | undefined;
    let processExited = false;
    let processExit: Promise<void> | undefined;
    const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions) => {
      const child = spawnProcess(spawnOptions);
      spawnedProcess = child;
      // A spawn that fails emits only "error".
      const releaseAgent = portDiscovery.trackAgent();
      child.once("exit", releaseAgent);
      child.on("error", releaseAgent);
      processExited = child.exitCode !== null || child.signalCode != null;
      processExit = new Promise<void>((resolve) => {
        if (processExited) resolve();
        else
          child.once("exit", () => {
            processExited = true;
            resolve();
          });
      });
      return child;
    };

    return {
      options: { ...options, spawnClaudeCodeProcess },
      killAndWait: async () => {
        if (spawnedProcess !== undefined && !processExited) {
          spawnedProcess.kill("SIGKILL");
        }
        await processExit;
      },
      startupStderr: Effect.suspend(() =>
        answered
          ? Effect.undefined
          : Effect.promise(() => stderrClosed).pipe(
              Effect.timeoutOption(CLAUDE_STDERR_DRAIN_TIMEOUT),
              Effect.map(() => stderrTail),
            ),
      ),
      exited: Effect.promise(() => processExit ?? Promise.resolve()),
      work: () => descendants?.work(),
      onMessage: (kind: string) => {
        answered = true;
        if (descendants === undefined) return Effect.void;
        // The final tree read must finish before a result can close the session.
        if (kind === "result") return descendants.settle;
        if (kind === "assistant") descendants.work();
        return Effect.void;
      },
      refresh: Effect.suspend(() =>
        processExited || descendants === undefined ? Effect.void : descendants.refresh,
      ),
    };
  });
});

import type { ServerProvider } from "@t3tools/contracts";
import {
  DEFAULT_TIMEOUT_MS,
  parseCliVersionResult,
  providerProbeEnvironment,
  resolveProviderProbeTimeoutMs,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { normalizePathForComparison } from "@t3tools/shared/path";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { resolveCommandPaths, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import { expandHomePath } from "./pathExpansion.ts";

type Candidate = NonNullable<ServerProvider["detectedExecutables"]>[number];

export function parseProviderCliVersion(output: string): string | null {
  return (
    /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=\s|$)/u.exec(
      output,
    )?.[1] ?? null
  );
}

export const readProviderCliVersion = Effect.fn("provider.readCliVersion")(function* (
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  cwd?: string,
  parseVersion = parseProviderCliVersion,
) {
  const launch = yield* resolveSpawnCommand(binaryPath, ["--version"], { env });
  return yield* spawnAndCollect(
    binaryPath,
    ChildProcess.make(launch.command, launch.args, {
      env,
      cwd,
      shell: launch.shell,
      stdin: "ignore",
    }),
  ).pipe(
    Effect.timeout(timeoutMs),
    Effect.map((result) => parseCliVersionResult(result, parseVersion)),
    Effect.orElseSucceed(() => null),
  );
});

export const selectLatestExecutable = Effect.fn("provider.selectLatestExecutable")(function* <A, R>(
  candidates: ReadonlyArray<A>,
  readVersion: (candidate: A) => Effect.Effect<string | null, never, R>,
  compareVersions = compareSemverVersions,
) {
  if (candidates.length < 2) return candidates[0];
  const versions = yield* Effect.forEach(candidates, readVersion, { concurrency: 4 });
  let newest = 0;
  let newestVersion: string | null = null;
  for (const [index, version] of versions.entries()) {
    if (
      version !== null &&
      (newestVersion === null || compareVersions(version, newestVersion) > 0)
    ) {
      newest = index;
      newestVersion = version;
    }
  }
  return candidates[newest];
});

export const resolveProviderExecutables = Effect.fn("provider.resolveExecutables")(
  function* (input: {
    readonly command: string;
    readonly configuredPath: string;
    readonly enabled: boolean;
    readonly env: NodeJS.ProcessEnv;
    readonly desktopPaths?: ReadonlyArray<string | undefined>;
    readonly cwd?: string | undefined;
    readonly parseVersion?: (output: string) => string | null;
    readonly compareVersions?: (left: string, right: string) => number;
    readonly timeoutMs?: number;
    readonly timeoutProvider?: string;
  }) {
    const { command, configuredPath, env } = input;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const matches = yield* resolveCommandPaths(command, {
      env,
      until: () => false,
      allExtensions: true,
    });
    const candidates: Candidate[] = [];
    for (const desktopPath of input.desktopPaths ?? []) {
      if (desktopPath) candidates.push({ source: "desktop", path: desktopPath });
    }
    for (const match of matches) candidates.push({ source: "path", path: path.resolve(match) });
    const canonicalPath = (file: string) =>
      fs.realPath(file).pipe(
        Effect.orElseSucceed(() => file),
        Effect.map(normalizePathForComparison),
      );
    const desktopKeys = new Set<string>();
    const seen = new Set<string>();
    const detectedExecutables: Candidate[] = [];
    for (const candidate of candidates) {
      const key = yield* canonicalPath(candidate.path);
      if (candidate.source === "desktop") desktopKeys.add(key);
      if (seen.has(key)) continue;
      seen.add(key);
      detectedExecutables.push(candidate);
    }

    if (configuredPath !== command) {
      const binaryPath = expandHomePath(configuredPath, yield* HostProcess.HomeDirectory);
      return {
        detectedExecutables,
        binaryPath,
        desktopManaged: desktopKeys.size > 0 && desktopKeys.has(yield* canonicalPath(binaryPath)),
        resolvedBinaryPath: undefined,
      };
    }
    const timeout = resolveProviderProbeTimeoutMs(
      input.timeoutProvider ?? command,
      input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      env,
    );
    const probeEnv = providerProbeEnvironment(env);
    const selected = input.enabled
      ? yield* selectLatestExecutable(
          detectedExecutables,
          (candidate) =>
            readProviderCliVersion(
              candidate.path,
              probeEnv,
              timeout,
              input.cwd,
              input.parseVersion,
            ),
          input.compareVersions,
        )
      : detectedExecutables[0];
    return {
      detectedExecutables,
      binaryPath: selected?.path ?? command,
      desktopManaged: selected?.source === "desktop",
      resolvedBinaryPath: selected?.path,
    };
  },
);

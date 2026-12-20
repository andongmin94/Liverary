// oxlint-disable effecttsgo/node-builtin-import -- Git's index lock must cover a synchronous check and rename.
import * as NodeFS from "node:fs";

import { GitCommandError } from "@liverary/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import type { GitVcsDriver } from "./GitVcsDriverService.ts";

const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
// A private refresh can be discarded. The real index must keep its shared base.
const KEEP_SHARED_INDEX = ["-c", "splitIndex.sharedIndexExpire=never"] as const;

export function indexFileStamp(file: string) {
  const { dev, ino, size, mtimeNs, ctimeNs } = NodeFS.statSync(file, { bigint: true });
  return { size, mtimeNs, key: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` };
}

// A newer timestamp could hide same-size edits from Git's racy-clean check.
function restoreCopyTime(copyPath: string, originalTime: bigint, checkoutSecond?: number) {
  const mtime = checkoutSecond ?? Number(originalTime / 1000n) / 1e6;
  NodeFS.utimesSync(copyPath, mtime, mtime);
  const copied = indexFileStamp(copyPath);
  if (copied.mtimeNs <= originalTime) return copied;
  // Some filesystems round subsecond times up.
  const seconds = Math.floor(mtime);
  NodeFS.utimesSync(copyPath, seconds, seconds);
  return indexFileStamp(copyPath);
}

function swapIfUnchanged(indexPath: string, copyPath: string, originalKey: string) {
  const lockPath = `${indexPath}.lock`;
  const lock = NodeFS.openSync(lockPath, "wx");
  try {
    NodeFS.closeSync(lock);
    // Rename Git's output directly to retain its timestamp without a hard link.
    if (indexFileStamp(indexPath).key === originalKey) NodeFS.renameSync(copyPath, indexPath);
  } finally {
    NodeFS.rmSync(lockPath, { force: true });
  }
}

export const makeGitIndexRefresh = Effect.fn("GitIndexRefresh.make")(function* (
  execute: GitVcsDriver["Service"]["execute"],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Removal stops the worktree's refresh before deleting its index directory.
  const pending = yield* FiberMap.make<string>();
  let copies = 0;

  // Older Git skips a clean refresh unless forced. Re-reading the whole checkout
  // can take minutes, so this command runs outside the shared process permits.
  const refreshCheckout = (cwd: string, copyPath?: string) =>
    execute({
      operation: "GitVcsDriver.createWorktree.refreshIndex",
      cwd,
      args: [
        ...(copyPath ? KEEP_SHARED_INDEX : []),
        "update-index",
        "-q",
        "--refresh",
        "--force-write-index",
      ],
      timeoutMs: WORKTREE_INDEX_REFRESH_TIMEOUT_MS,
      ...(copyPath ? { env: { GIT_INDEX_FILE: copyPath } } : {}),
    }).pipe(Effect.asVoid);

  const refreshCopy = Effect.fn("GitIndexRefresh.refreshCopy")(
    function* (cwd: string, indexPath: string, checkoutSecond?: number, env?: NodeJS.ProcessEnv) {
      const status = checkoutSecond === undefined;
      const saveFailed = (cause: unknown) =>
        new GitCommandError({
          operation: status
            ? "GitVcsDriver.statusDetails.saveIndexRefresh"
            : "GitVcsDriver.createWorktree.swapRefreshedIndex",
          command: "swap refreshed index",
          cwd,
          detail: status
            ? "Failed to save the refreshed index."
            : "Failed to swap the refreshed worktree index.",
          cause,
        });
      const { copyPath, original } = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () => {
            const original = indexFileStamp(indexPath);
            const copyPath = `${indexPath}.liverary-refresh-${process.pid}-${++copies}`;
            await NodeFS.promises.copyFile(indexPath, copyPath, NodeFS.constants.COPYFILE_EXCL);
            return { copyPath, original };
          },
          catch: saveFailed,
        }),
        (copy) => fileSystem.remove(copy.copyPath, { force: true }).pipe(Effect.ignore),
      );
      const copied = yield* Effect.try({
        try: () => restoreCopyTime(copyPath, original.mtimeNs, checkoutSecond),
        catch: saveFailed,
      });
      if (copied.mtimeNs > original.mtimeNs) return;
      // A killed Git child can strand its lock. Never claim a lock that predates this refresh.
      const copyLock = `${copyPath}.lock`;
      if (yield* fileSystem.exists(copyLock)) return;
      yield* Effect.addFinalizer(() =>
        fileSystem.remove(copyLock, { force: true }).pipe(Effect.ignore),
      );
      if (status) {
        yield* execute({
          operation: "GitVcsDriver.statusDetails.refreshIndex",
          cwd,
          args: [
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=keep",
            ...KEEP_SHARED_INDEX,
            "update-index",
            "-q",
            "--ignore-submodules",
            "--refresh",
          ],
          allowNonZeroExit: true,
          env: { ...env, GIT_INDEX_FILE: copyPath },
        });
        // A size change can mean Git dropped an extension. Identical swaps wake watchers.
        const refreshed = yield* Effect.try({
          try: () => indexFileStamp(copyPath),
          catch: saveFailed,
        });
        if (refreshed.key === copied.key || refreshed.size !== original.size) return;
        const [refreshedBytes, currentBytes] = yield* Effect.all(
          [fileSystem.readFile(copyPath), fileSystem.readFile(indexPath)],
          { concurrency: 2 },
        );
        if (Buffer.compare(refreshedBytes, currentBytes) === 0) return;
      } else {
        // The new timestamp itself matters here, even when Git writes identical bytes.
        yield* refreshCheckout(cwd, copyPath);
      }
      yield* Effect.try({
        try: () => swapIfUnchanged(indexPath, copyPath, original.key),
        catch: saveFailed,
      });
    },
    Effect.scoped,
    Effect.ignore({ log: "Debug" }),
  );

  const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
    worktreePath: string,
    beforeReturning: boolean,
  ) {
    const location = yield* execute({
      operation: "GitVcsDriver.createWorktree.indexPath",
      cwd: worktreePath,
      args: ["rev-parse", "--git-path", "index"],
    });
    const indexPath = path.resolve(worktreePath, location.stdout.trim());
    const indexSecond = fileSystem.stat(indexPath).pipe(
      Effect.map(({ mtime }) => Option.map(mtime, (date) => Math.floor(date.getTime() / 1000))),
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    const checkoutSecond = yield* indexSecond;
    yield* refreshCheckout(worktreePath);
    const refreshedSecond = yield* indexSecond;
    if (
      Option.isNone(checkoutSecond) ||
      Option.isNone(refreshedSecond) ||
      refreshedSecond.value > checkoutSecond.value
    ) {
      return;
    }
    // Git re-reads files stamped in the index's own second. Wait that second out,
    // allowing a kernel tick. A gap of two seconds indicates a different file clock.
    const delay = (checkoutSecond.value + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
    if (delay >= 2_000) return;
    if (delay <= 0) return yield* refreshCheckout(worktreePath);
    if (beforeReturning) {
      yield* Effect.sleep(Duration.millis(delay));
      return yield* refreshCheckout(worktreePath);
    }
    // Once the agent and setup script are free to run, never re-hash under index.lock.
    yield* Effect.sleep(Duration.millis(delay)).pipe(
      Effect.andThen(refreshCopy(worktreePath, indexPath, checkoutSecond.value)),
      FiberMap.run(pending, path.resolve(worktreePath)),
    );
  });

  return {
    saveIndexRefresh: (cwd: string, indexPath: string, env?: NodeJS.ProcessEnv) =>
      refreshCopy(cwd, indexPath, undefined, env),
    refreshNewWorktreeIndex,
    cancelWorktreeRefresh: (worktreePath: string) =>
      FiberMap.remove(pending, path.resolve(worktreePath)),
  };
});

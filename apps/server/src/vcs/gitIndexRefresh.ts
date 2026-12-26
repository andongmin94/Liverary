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

import type { ExecuteGitResult } from "./GitVcsDriverService.ts";
import { indexLockIdentity, releaseIndexLock } from "./gitIndexLock.ts";

export const WORKTREE_INDEX_REFRESH_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const indexStampOf = ({ dev, ino, size, mtimeNs, ctimeNs }: NodeFS.BigIntStats) => ({
  size,
  mtimeNs,
  key: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`,
});
// Every status read stats the index, and a slow or network disk can take seconds to answer.
// Asynchronous, so that only this read waits and not the whole server.
export const indexFileStamp = async (file: string) =>
  indexStampOf(await NodeFS.promises.stat(file, { bigint: true }));
const lockedIndexKey = (file: string) => indexStampOf(NodeFS.statSync(file, { bigint: true })).key;

export const INDEX_REFRESH_SLOW_READ_MS = 200;
// Only stat calls already take seconds over a drive mount, so wait until a read nears its timeout.
export const DRIVE_INDEX_REFRESH_SLOW_READ_MS = 20_000;
export const makeGitIndexRefresh = Effect.fn("GitIndexRefresh.make")(function* (
  executeGit: (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: {
      allowNonZeroExit?: boolean;
      timeoutMs?: number | undefined;
      env?: NodeJS.ProcessEnv | undefined;
    },
  ) => Effect.Effect<ExecuteGitResult, GitCommandError>,
  capacity: number,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const indexRefreshes = yield* FiberMap.make<string>();
  // Once an index is refreshed, repeating copy + `update-index --refresh` while `.git/index` is
  // unchanged is a no-op unless a slow clean filter re-hashes a newly touched file. Waiting for
  // the next whole second avoids whole-second ctime ambiguity on builds that ignore ctime nsec.
  const refreshedIndexKeys = new Map<
    string,
    { readonly key: string; readonly recordedAtSec: number }
  >();
  const recordRefreshedIndexKey = (indexPath: string, key: string, recordedAtSec: number) => {
    refreshedIndexKeys.delete(indexPath);
    refreshedIndexKeys.set(indexPath, { key, recordedAtSec });
    if (refreshedIndexKeys.size > capacity) {
      const oldestKey = refreshedIndexKeys.keys().next().value;
      if (oldestKey !== undefined) refreshedIndexKeys.delete(oldestKey);
    }
  };

  // Refresh a private copy so status reads can save stale stat data without holding index.lock
  // while Git re-hashes files. Hard links and byte-identical swaps can both wake the index watcher.
  let indexRefreshCopies = 0;
  const saveIndexRefresh = Effect.fn("GitVcsDriver.statusDetails.saveIndexRefresh")(function* (
    cwd: string,
    indexPath: string,
    env: NodeJS.ProcessEnv | undefined,
    mayReuse: boolean,
    timeoutMs?: number,
  ) {
    const nowSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const cachedRefresh = mayReuse ? refreshedIndexKeys.get(indexPath) : undefined;
    const skipped =
      cachedRefresh !== undefined &&
      nowSec > cachedRefresh.recordedAtSec &&
      (yield* Effect.tryPromise({
        try: async () => cachedRefresh.key === (await indexFileStamp(indexPath)).key,
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false)));
    if (skipped) return true;

    const saveFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.statusDetails.saveIndexRefresh",
        command: "swap refreshed index",
        cwd,
        detail: "Failed to save the refreshed index.",
        cause,
      });
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          const original = await indexFileStamp(indexPath);
          const copyPath = `${indexPath}.liverary-refresh-${process.pid}-${++indexRefreshCopies}`;
          await NodeFS.promises.copyFile(indexPath, copyPath, NodeFS.constants.COPYFILE_EXCL);
          return { copyPath, original };
        },
        catch: saveFailed,
      }),
      ({ copyPath, original }) =>
        Effect.gen(function* () {
          const copied = yield* Effect.tryPromise({
            try: async () => {
              // A newer timestamp can make Git trust racily clean entries. Round down again
              // to whole seconds if the filesystem rounds the subsecond timestamp up.
              const mtime = Number(original.mtimeNs / 1000n) / 1e6;
              await NodeFS.promises.utimes(copyPath, mtime, mtime);
              const copied = await indexFileStamp(copyPath);
              if (copied.mtimeNs <= original.mtimeNs) return copied;
              const seconds = Math.floor(mtime);
              await NodeFS.promises.utimes(copyPath, seconds, seconds);
              return indexFileStamp(copyPath);
            },
            catch: saveFailed,
          });
          if (copied.mtimeNs > original.mtimeNs) return;
          const refreshResult = yield* executeGit(
            "GitVcsDriver.statusDetails.refreshIndex",
            cwd,
            [
              // Keep fsmonitor off for index writes and leave the untracked cache alone.
              "-c",
              "core.fsmonitor=false",
              "-c",
              "core.untrackedCache=keep",
              // The real index keeps its shared index until the swap, which may not happen.
              "-c",
              "splitIndex.sharedIndexExpire=never",
              "update-index",
              "-q",
              "--ignore-submodules",
              "--refresh",
            ],
            { allowNonZeroExit: true, timeoutMs, env: { ...env, GIT_INDEX_FILE: copyPath } },
          );
          if (refreshResult.exitCode !== 0 && refreshResult.exitCode !== 1) return;
          const refreshed = yield* Effect.tryPromise({
            try: () => indexFileStamp(copyPath),
            catch: saveFailed,
          });
          const recordedAtSec = Math.floor((yield* Clock.currentTimeMillis) / 1000);
          if (refreshed.key === copied.key) {
            recordRefreshedIndexKey(indexPath, original.key, recordedAtSec);
            return;
          }
          // A size change can mean Git dropped an extension.
          if (refreshed.size !== original.size) return;
          const [refreshedBytes, currentBytes] = yield* Effect.all(
            [fileSystem.readFile(copyPath), fileSystem.readFile(indexPath)],
            { concurrency: 2 },
          );
          if (Buffer.from(refreshedBytes).equals(currentBytes)) {
            recordRefreshedIndexKey(indexPath, original.key, recordedAtSec);
            return;
          }
          const lockPath = `${indexPath}.lock`;
          let heldLock: string | undefined;
          yield* Effect.try({
            // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
            try: () => {
              const lock = NodeFS.openSync(lockPath, "wx");
              try {
                try {
                  heldLock = indexLockIdentity(NodeFS.fstatSync(lock, { bigint: true }));
                } finally {
                  NodeFS.closeSync(lock);
                }
                // Rename the file Git wrote to keep its timestamp and avoid a shared inode.
                if (lockedIndexKey(indexPath) === original.key) {
                  NodeFS.renameSync(copyPath, indexPath);
                  recordRefreshedIndexKey(indexPath, lockedIndexKey(indexPath), recordedAtSec);
                }
              } finally {
                NodeFS.rmSync(lockPath, { force: true });
                heldLock = undefined;
              }
            },
            catch: saveFailed,
          }).pipe(
            Effect.ensuring(
              Effect.suspend(() =>
                heldLock === undefined ? Effect.void : releaseIndexLock(lockPath, heldLock),
              ),
            ),
          );
        }),
      ({ copyPath }) => fileSystem.remove(copyPath, { force: true }).pipe(Effect.ignore),
    ).pipe(Effect.ignore({ log: "Debug" }));
    return false;
  });
  const refreshNewWorktreeIndex = Effect.fn("refreshNewWorktreeIndex")(function* (
    worktreePath: string,
    // `started` refreshes now, but a second pass, when the first came too early, waits like `later`.
    when: "now" | "started" | "later",
  ) {
    const indexPath = path.resolve(
      worktreePath,
      (yield* executeGit(
        "GitVcsDriver.createWorktree.indexPath",
        worktreePath,
        ["rev-parse", "--git-path", "index"],
        {},
      )).stdout.trim(),
    );
    const indexSecond = fileSystem.stat(indexPath).pipe(
      Effect.map(({ mtime }) => Option.map(mtime, (date) => Math.floor(date.getTime() / 1000))),
      Effect.orElseSucceed(() => Option.none<number>()),
    );
    // Older Git (such as 2.30) skips the write when racy entries merely check out clean.
    // A refresh re-reads every checked-out file, so allow five minutes outside shared permits.
    const refresh = (env?: NodeJS.ProcessEnv) =>
      executeGit(
        "GitVcsDriver.createWorktree.refreshIndex",
        worktreePath,
        ["update-index", "-q", "--refresh", "--force-write-index"],
        { timeoutMs: WORKTREE_INDEX_REFRESH_TIMEOUT_MS, env },
      ).pipe(Effect.asVoid);
    const checkoutSecond = yield* indexSecond;
    if (when !== "later") yield* refresh();
    const refreshedSecond = when === "later" ? checkoutSecond : yield* indexSecond;
    if (
      Option.isNone(checkoutSecond) ||
      Option.isNone(refreshedSecond) ||
      refreshedSecond.value > checkoutSecond.value
    ) {
      return;
    }
    // The refresh finished within the checkout's second, so its index is just as racy. Wait that
    // second out (file timestamps can trail the clock by a kernel tick) and refresh again. Two
    // seconds or more means this clock does not match the file timestamps, as on a share stamped
    // by another machine, so it cannot say when that second ends.
    const checkoutTime = checkoutSecond.value;
    const delay = (checkoutTime + 1) * 1000 + 50 - (yield* Clock.currentTimeMillis);
    if (delay >= 2_000) return;
    if (delay <= 0 && when !== "later") return yield* refresh();
    if (when === "now") {
      yield* Effect.sleep(Duration.millis(delay));
      return yield* refresh();
    }
    // Waiting here would hold up the thread's agent, and refreshing in place later would hold the
    // index lock while its setup script and agent run Git. So refresh a copy in the background and
    // take the lock only to swap it in, unless Git holds it or the index changed since the copy.
    const copyPath = `${indexPath}.liverary-refresh-${process.pid}-${++indexRefreshCopies}`;
    const lockPath = `${indexPath}.lock`;
    const swapFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.createWorktree.swapRefreshedIndex",
        command: "swap refreshed index",
        cwd: worktreePath,
        detail: "Failed to swap the refreshed worktree index.",
        cause,
      });
    yield* Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(Math.max(0, delay)));
      const copied = yield* Effect.tryPromise({
        try: () => indexFileStamp(indexPath),
        catch: swapFailed,
      });
      yield* Effect.acquireUseRelease(
        Effect.tryPromise({
          try: () => NodeFS.promises.copyFile(indexPath, copyPath, NodeFS.constants.COPYFILE_EXCL),
          catch: swapFailed,
        }),
        () =>
          Effect.gen(function* () {
            // Keep the checkout's timestamp so this refresh still re-reads the files stamped in it.
            yield* fileSystem.utimes(copyPath, checkoutTime, checkoutTime);
            yield* refresh({ GIT_INDEX_FILE: copyPath });
            // Synchronous, so a busy event loop cannot stretch the time a Git command finds the lock.
            // link fails when the lock exists; once it is ours, release it on any failure.
            let heldLock: string | undefined;
            yield* Effect.try({
              try: () => {
                const identity = indexLockIdentity(NodeFS.statSync(copyPath, { bigint: true }));
                NodeFS.linkSync(copyPath, lockPath);
                heldLock = identity;
                if (lockedIndexKey(indexPath) === copied.key)
                  NodeFS.renameSync(lockPath, indexPath);
                else NodeFS.rmSync(lockPath);
                heldLock = undefined;
              },
              catch: swapFailed,
            }).pipe(
              Effect.ensuring(
                Effect.suspend(() =>
                  heldLock === undefined ? Effect.void : releaseIndexLock(lockPath, heldLock),
                ),
              ),
            );
          }),
        () =>
          Effect.forEach(
            [copyPath, copyPath + ".lock"],
            (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
            { discard: true },
          ),
      );
    }).pipe(
      Effect.ignore({ log: "Debug" }),
      FiberMap.run(indexRefreshes, path.resolve(worktreePath)),
    );
  });
  return {
    refreshedIndexKeys,
    indexRefreshes,
    saveIndexRefresh,
    refreshNewWorktreeIndex,
    cancelWorktreeRefresh: (worktreePath: string) =>
      FiberMap.remove(indexRefreshes, path.resolve(worktreePath)),
  };
});

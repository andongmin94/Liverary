import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as HostProcess from "@liverary/shared/HostProcess";
import { resolveSymlinkTarget } from "@liverary/shared/symlink";

/** Windows open-file locks block renames; the same codes can mean permanent denial, so bound retries. */
const isWindowsRenameLock = (error: PlatformError.PlatformError) => {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
};

// Bound denial delays to about two seconds because settings saves hold their write lock.
const LOCKED_RENAME_RETRIES = 20;
// File handles are released by the host even when the application's clock is paused.
// Keep the wait interruptible without advancing timers in the calling service.
const waitForRenameLock = Clock.Clock.defaultValue().sleep(Duration.millis(100));
const CHUNK_WRITE_LENGTH = 1 << 20;

export const ATOMIC_WRITE_TEMP_PREFIX = "liverary-write-";

// Saves keep the replaced file's mode and create new files owner-only; chmod, since the umask narrows an open mode.
const replacedMode = (fs: FileSystem.FileSystem, targetPath: string) =>
  fs.stat(targetPath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0o600),
    ),
  );

type AtomicWriteInput<E = never, R = never> = {
  readonly filePath: string;
  readonly contents: string | Iterable<string>;
  readonly beforeRename?: Effect.Effect<void, E, R>;
};

/** Resolves symlink targets before renaming so writes preserve the link. Iterable contents stream in bounded batches. */
export const writeFileStringAtomically = <E = never, R = never>(input: AtomicWriteInput<E, R>) =>
  resolveSymlinkTarget(input.filePath).pipe(
    Effect.flatMap((filePath) => writeFileStringAtomicallyAtResolvedPath({ ...input, filePath })),
  );

/** Renames onto an already resolved destination; a replacement symlink cannot redirect the write. */
const writeFileStringAtomicallyAtResolvedPath = Effect.fn(
  "atomicWrite.writeFileStringAtomicallyAtResolvedPath",
)(function* <E = never, R = never>(input: AtomicWriteInput<E, R>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const targetPath = input.filePath;
  const targetDirectory = path.dirname(targetPath);

  yield* fs.makeDirectory(targetDirectory, { recursive: true });
  // Cleanup failure must not fail a write that already landed.
  const tempDirectory = yield* Effect.acquireRelease(
    fs.makeTempDirectory({
      directory: targetDirectory,
      // A fixed prefix keeps the temp name short enough for targets near the filename limit.
      prefix: ATOMIC_WRITE_TEMP_PREFIX,
    }),
    (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
  );
  const tempPath = path.join(tempDirectory, "contents.tmp");

  // One write-only handle: a reopen fails when the umask or the chmod drops access.
  // Without the sync, a crash soon after the rename can leave the target empty.
  // Closed before the rename, which Windows refuses for open files.
  yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(tempPath, { flag: "w" });
      const encoder = new TextEncoder();
      const contents = input.contents;
      if (typeof contents === "string") {
        yield* file.writeAll(encoder.encode(contents));
      } else {
        let batch: string[] = [];
        let batchLength = 0;
        for (const chunk of contents) {
          batch.push(chunk);
          batchLength += chunk.length;
          if (batchLength < CHUNK_WRITE_LENGTH) continue;
          yield* file.writeAll(encoder.encode(batch.join("")));
          batch = [];
          batchLength = 0;
        }
        if (batchLength > 0) yield* file.writeAll(encoder.encode(batch.join("")));
      }
      if (platform !== "win32") {
        yield* fs.chmod(tempPath, yield* replacedMode(fs, targetPath));
      }
      yield* file.sync;
    }),
  );
  if (input.beforeRename !== undefined) yield* input.beforeRename;
  yield* renameWithLockRetry(fs, platform, tempPath, targetPath);
  if (platform !== "win32") {
    // Once renamed, a directory sync error must not make callers roll back a successful write.
    return yield* fs.open(targetDirectory, { flag: "r" }).pipe(
      Effect.flatMap((directory) => directory.sync),
      Effect.scoped,
      Effect.catch((error) => Effect.logWarning(error)),
    );
  }
}, Effect.scoped);

export const renameWithLockRetry = Effect.fn("atomicWrite.renameWithLockRetry")(function* (
  fs: FileSystem.FileSystem,
  platform: NodeJS.Platform,
  tempPath: string,
  targetPath: string,
) {
  if (platform !== "win32") return yield* fs.rename(tempPath, targetPath);

  // Stop retrying if another save changes the target; read-only targets also return permanent EPERM.
  const targetVersion = fs.stat(targetPath).pipe(
    Effect.map((info) => ({
      id: `${Option.getOrUndefined(info.ino)}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}`,
      readOnly: (info.mode & 0o200) === 0,
    })),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed({ id: "missing", readOnly: false }),
    ),
    Effect.option,
  );
  const before = yield* targetVersion;
  const firstAttempt = yield* Effect.result(fs.rename(tempPath, targetPath));
  if (Result.isSuccess(firstAttempt)) return;
  const lockError = firstAttempt.failure;
  if (!isWindowsRenameLock(lockError) || Option.isNone(before) || before.value.readOnly) {
    return yield* lockError;
  }
  for (let retry = 0; retry < LOCKED_RENAME_RETRIES; retry += 1) {
    yield* waitForRenameLock;
    const current = yield* targetVersion;
    if (Option.isNone(current) || current.value.id !== before.value.id) break;
    const attempt = yield* Effect.result(fs.rename(tempPath, targetPath));
    if (Result.isSuccess(attempt)) return;
    if (!isWindowsRenameLock(attempt.failure)) return yield* attempt.failure;
  }
  return yield* lockError;
});

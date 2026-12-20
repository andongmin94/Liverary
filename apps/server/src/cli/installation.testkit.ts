import { renameWithLockRetry } from "@liverary/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Exercise POSIX ownership and PATH rules on real files, including Windows checkouts. */
export const installationHome = Effect.fnUntraced(function* (platform: "linux" | "win32") {
  const fs = yield* FileSystem.FileSystem;
  const native = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "liverary-install-" }),
  );
  if (platform === "win32" || native.sep === "/") return { fs, path: native, root };
  const path = yield* Path.Path.pipe(Effect.provide(Path.layer));
  const posix = (file: string) =>
    "/" + native.relative(native.parse(file).root, file).replaceAll("\\", "/");
  const home = posix(root);
  // Windows returns drive-qualified paths and has no POSIX executable bit.
  const executables = new Set(
    ["bin/liverary", "other-bin/liverary"].map((file) => path.join(home, file)),
  );
  const files: FileSystem.FileSystem = {
    ...fs,
    realPath: (file) => Effect.map(fs.realPath(file), posix),
    readLink: (file) => Effect.map(fs.readLink(file), posix),
    // POSIX permits replacing an open launcher. Windows needs the host lock to clear first.
    rename: (from, to) => renameWithLockRetry(fs, "win32", from, to),
    stat: (file) =>
      Effect.map(fs.stat(file), (info) =>
        executables.has(file) ? { ...info, mode: info.mode | 0o111 } : info,
      ),
  };
  return { fs: files, path, root: home };
});

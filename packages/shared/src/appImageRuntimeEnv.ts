const APPIMAGE_RUNTIME_ENV_KEYS = ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] as const;
// ld.so also splits LD_LIBRARY_PATH on semicolons.
const APPIMAGE_PATH_LIKE_ENV_SEPARATORS = {
  PATH: /:/,
  LD_LIBRARY_PATH: /[:;]/,
  XDG_DATA_DIRS: /:/,
  GSETTINGS_SCHEMA_DIR: /:/,
} as const;

interface NormalizedPosixPath {
  readonly absolute: boolean;
  readonly parts: readonly string[];
}

function normalizePosixPath(value: string): NormalizedPosixPath {
  return {
    absolute: value.startsWith("/"),
    parts: value.split("/").filter((part) => part !== "" && part !== "."),
  };
}

function underDirectory(path: NormalizedPosixPath, directory: NormalizedPosixPath) {
  return (
    path.absolute === directory.absolute &&
    directory.parts.length > 0 &&
    directory.parts.every((part, index) => path.parts[index] === part)
  );
}

// AppImage uses the executable's first six characters and a six-character random suffix.
// Cached PATHs may still contain mounts from earlier launches, including before the rename.
const appMount = /^\.mount_(?:Livera|T3-Cod)[a-z0-9]{6}$/iu;

export function stripAppImagePathEntries(
  env: NodeJS.ProcessEnv,
  value: string,
  separator = /:/,
): string | undefined {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return value;
  const appDir = env.APPDIR ? normalizePosixPath(env.APPDIR) : null;
  const tempDir = env.TMPDIR ? normalizePosixPath(env.TMPDIR) : null;
  const segments = value.split(separator);
  const kept = segments.filter((segment) => {
    const path = normalizePosixPath(segment);
    // A symlink followed by ".." can leave the mount.
    if (path.parts.includes("..")) return true;
    if (appDir && underDirectory(path, appDir)) return false;
    if (path.absolute && path.parts[0] === "tmp" && appMount.test(path.parts[1] ?? ""))
      return false;
    return (
      !tempDir ||
      !underDirectory(path, tempDir) ||
      !appMount.test(path.parts[tempDir.parts.length] ?? "")
    );
  });
  if (kept.length === segments.length) return value;
  if (kept.length === 0) return undefined;
  // A lone empty entry means the current directory; "" alone means no search path.
  return kept.length === 1 && kept[0] === "" ? ":" : kept.join(":");
}

// AppImage mount paths would make child commands resolve against the mount instead of the user's system.
// Removed keys stay as undefined: a spawn with extendEnv copies in every key the env lacks from
// process.env, which still holds the AppImage's values, and drops only the ones set to undefined.
export function stripAppImageRuntimeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.APPIMAGE === undefined && env.APPDIR === undefined) return env;

  const scrubbed: NodeJS.ProcessEnv = { ...env };
  for (const key of APPIMAGE_RUNTIME_ENV_KEYS) {
    scrubbed[key] = undefined;
  }

  for (const [key, separator] of Object.entries(APPIMAGE_PATH_LIKE_ENV_SEPARATORS)) {
    const value = scrubbed[key];
    if (value === undefined) continue;
    const kept = stripAppImagePathEntries(env, value, separator);
    scrubbed[key] = kept;
  }

  return scrubbed;
}

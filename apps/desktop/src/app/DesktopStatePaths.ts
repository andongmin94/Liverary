import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(liveraryHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(liveraryHome)) {
    return Option.none();
  }
  const trimmed = liveraryHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly liveraryHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.liveraryHome), () =>
    input.joinPath(input.homeDirectory, ".liverary"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly liveraryHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.liveraryHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "data");
}

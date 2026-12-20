import { fromYaml } from "@liverary/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { BuildArch, BuildPlatform } from "./build-target-arch.ts";

export const STAGE_INSTALL_ARGS = ["install", "--prod"] as const;

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const StageWorkspaceConfig = Schema.Struct({
  enableGlobalVirtualStore: Schema.Boolean,
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  // pnpm 11 reads build approvals only from pnpm-workspace.yaml; omission fails staged lifecycle installs.
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  packageExtensions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        peerDependenciesMeta: Schema.Record(
          Schema.String,
          Schema.Struct({ optional: Schema.Boolean }),
        ),
      }),
    ),
  ),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});

// TypeScript is a typings-only peer; pnpm auto-installation would ship a compiler.
const STAGE_PACKAGE_EXTENSIONS = {
  "electron-webauthn": { peerDependenciesMeta: { typescript: { optional: true } } },
  "@electron-webauthn/macos": { peerDependenciesMeta: { typescript: { optional: true } } },
} as const;

const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

export const readWorkspaceConfig = Effect.fn("readWorkspaceConfig")(function* (repoRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspaceYaml = yield* fs.readFileString(path.join(repoRoot, "pnpm-workspace.yaml"));
  return yield* decodeWorkspaceConfig(workspaceYaml);
});

function platformOs(platform: BuildPlatform) {
  return platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
}

function targetCpus(arch: BuildArch) {
  return arch === "universal" ? ["arm64", "x64"] : [arch];
}

export class StagePackageMutationOutsideStageError extends Schema.TaggedError<StagePackageMutationOutsideStageError>()(
  "StagePackageMutationOutsideStageError",
  {
    stageDir: Schema.String,
    targetPath: Schema.String,
    resolvedPath: Schema.String,
    operation: Schema.String,
  },
) {
  override get message(): string {
    return `Refusing to ${this.operation} outside stage directory (${this.stageDir}): ${this.targetPath} resolves to ${this.resolvedPath}`;
  }
}

export const assertStagedPathWithinStageDir = Effect.fn("assertStagedPathWithinStageDir")(
  function* (stageDir: string, targetPath: string, operation: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedStageDir = yield* fs.realPath(stageDir);
    const resolvedPath = yield* fs.realPath(targetPath);
    const relativePath = path.relative(resolvedStageDir, resolvedPath);
    if (
      relativePath === "" ||
      relativePath === ".." ||
      relativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativePath)
    ) {
      return yield* new StagePackageMutationOutsideStageError({
        stageDir: resolvedStageDir,
        targetPath,
        resolvedPath,
        operation,
      });
    }
    return resolvedPath;
  },
);

// ONNX ships every native binding in one package. Smart unpack would put foreign ELF files
// next to the Linux app, and signing would pick up other architectures on macOS and Windows.
export const pruneOnnxBindings = Effect.fn("pruneOnnxBindings")(function* (
  stageDir: string,
  platform: BuildPlatform,
  arch: BuildArch,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bin = yield* assertStagedPathWithinStageDir(
    stageDir,
    path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6"),
    "prune onnxruntime-node bindings",
  );
  const cpu: ReadonlyArray<string> = targetCpus(arch);
  for (const system of yield* fs.readDirectory(bin)) {
    const dir = path.join(bin, system);
    if (system !== platformOs(platform)) {
      yield* fs.remove(dir, { recursive: true });
      continue;
    }
    const systemDir = yield* assertStagedPathWithinStageDir(
      stageDir,
      dir,
      "prune ONNX architectures",
    );
    for (const machine of yield* fs.readDirectory(systemDir)) {
      const machineDir = path.join(systemDir, machine);
      if (!cpu.includes(machine)) {
        yield* fs.remove(machineDir, { recursive: true });
      } else if (system === "darwin") {
        // The binding loads @rpath/libonnxruntime.1.dylib. The npm package ships the same bytes
        // under the full version too, and signing both turns them into distinct binaries.
        const staged = yield* assertStagedPathWithinStageDir(
          stageDir,
          machineDir,
          "prune ONNX dylib",
        );
        const library = path.join(staged, "libonnxruntime.1.dylib");
        if ((yield* fs.exists(library)) && (yield* fs.realPath(library)) === library) {
          for (const file of yield* fs.readDirectory(staged)) {
            if (/^libonnxruntime\.1\.\d+\.\d+\.dylib$/.test(file)) {
              yield* fs.remove(path.join(staged, file));
            }
          }
        }
      }
    }
  }
});

export function resolveFffNativeDependencies(
  platform: BuildPlatform,
  arch: BuildArch,
  version: string,
): Record<string, string> {
  // Linux builds link glibc and only load the GNU binary.
  const suffix = platform === "linux" ? "-gnu" : "";
  return Object.fromEntries(
    targetCpus(arch).map((cpu) => [
      `@ff-labs/fff-bin-${platformOs(platform)}-${cpu}${suffix}`,
      version,
    ]),
  );
}

function getPatchedDependencyPackageName(patchKey: string): string {
  const versionSeparator = patchKey.lastIndexOf("@");
  return versionSeparator > 0 ? patchKey.slice(0, versionSeparator) : patchKey;
}

export const writeStageWorkspace = Effect.fn("writeStageWorkspace")(function* (input: {
  readonly repoRoot: string;
  readonly stageDir: string;
  readonly target: "desktop" | "windows-server" | "cli";
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly allowBuilds: Record<string, boolean>;
  readonly overrides: Record<string, string>;
  readonly patchedDependencies: Record<string, string>;
  readonly dependencies: Record<string, unknown>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { platform, arch, allowBuilds } = input;
  const patchedDependencies = Object.fromEntries(
    Object.entries(input.patchedDependencies).filter(([key]) =>
      Object.hasOwn(input.dependencies, getPatchedDependencyPackageName(key)),
    ),
  );
  // ffi-rs selects by process.arch, but its ia32 Windows binding also declares x64 support.
  const overrides =
    platform === "win"
      ? { ...input.overrides, "ffi-rs>@yuuang/ffi-rs-win32-ia32-msvc": "-" }
      : input.overrides;
  const yaml = yield* encodeStageWorkspaceConfig({
    enableGlobalVirtualStore: false,
    supportedArchitectures: {
      os: [platformOs(platform)],
      cpu: targetCpus(arch),
      ...(platform === "linux" && { libc: ["glibc"] }),
    },
    ...(Object.keys(allowBuilds).length > 0 && { allowBuilds }),
    ...(Object.keys(patchedDependencies).length > 0 && { patchedDependencies }),
    ...(Object.keys(overrides).length > 0 && { overrides }),
    ...(input.target !== "cli" && { packageExtensions: STAGE_PACKAGE_EXTENSIONS }),
    // CLI archives and server.asar must not depend on pnpm's store links.
    ...(input.target !== "desktop" && { nodeLinker: "hoisted" as const }),
  });
  yield* fs.writeFileString(path.join(input.stageDir, "pnpm-workspace.yaml"), yaml);
  if (Object.keys(patchedDependencies).length > 0) {
    yield* fs.copy(path.join(input.repoRoot, "patches"), path.join(input.stageDir, "patches"));
  }
});

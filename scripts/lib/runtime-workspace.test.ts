import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { fromYaml } from "@liverary/shared/schemaYaml";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { pruneOnnxBindings, writeStageWorkspace } from "./runtime-workspace.ts";

const readYaml = Schema.decodeEffect(fromYaml(Schema.Record(Schema.String, Schema.Unknown)));

it.layer(NodeServices.layer)("runtime workspace", (it) => {
  it.effect.each([
    {
      target: "cli",
      platform: "linux",
      arch: "arm64",
      supported: { os: ["linux"], cpu: ["arm64"], libc: ["glibc"] },
    },
    {
      target: "desktop",
      platform: "mac",
      arch: "universal",
      supported: { os: ["darwin"], cpu: ["arm64", "x64"] },
    },
    {
      target: "windows-server",
      platform: "win",
      arch: "x64",
      supported: { os: ["win32"], cpu: ["x64"] },
    },
  ] as const)(
    "writes the $target install layout and only the selected dependency patches",
    (entry) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-runtime-" });
        const stageDir = path.join(repoRoot, "stage");
        const patch = "patches/runtime.patch";
        yield* fs.makeDirectory(stageDir);
        yield* fs.makeDirectory(path.join(repoRoot, "patches"));
        yield* fs.writeFileString(path.join(repoRoot, patch), "runtime patch");
        yield* writeStageWorkspace({
          repoRoot,
          stageDir,
          target: entry.target,
          platform: entry.platform,
          arch: entry.arch,
          dependencies: { "@scope/runtime": "1.0.0" },
          patchedDependencies: {
            "@scope/runtime@1.0.0": patch,
            "unused@1": "patches/unused.patch",
          },
          overrides: { shared: "1" },
          allowBuilds: { "@scope/runtime": true },
        });
        const bindings = path.join(stageDir, "node_modules/onnxruntime-node/bin/napi-v6");
        for (const os of ["win32", "darwin", "linux"]) {
          for (const cpu of ["x64", "arm64"]) {
            yield* fs.makeDirectory(path.join(bindings, os, cpu), { recursive: true });
          }
        }
        yield* pruneOnnxBindings(stageDir, entry.platform, entry.arch);
        assert.deepEqual(yield* fs.readDirectory(bindings), [...entry.supported.os]);
        assert.deepEqual(
          (yield* fs.readDirectory(path.join(bindings, entry.supported.os[0]))).toSorted(),
          [...entry.supported.cpu],
        );
        const config = yield* readYaml(
          yield* fs.readFileString(path.join(stageDir, "pnpm-workspace.yaml")),
        );
        assert.deepEqual(config.supportedArchitectures, entry.supported);
        assert.deepEqual(config.allowBuilds, { "@scope/runtime": true });
        assert.deepEqual(config.patchedDependencies, { "@scope/runtime@1.0.0": patch });
        assert.equal(yield* fs.readFileString(path.join(stageDir, patch)), "runtime patch");
        assert.equal(config.nodeLinker, entry.target === "desktop" ? undefined : "hoisted");
        assert.equal(config.enableGlobalVirtualStore, false);
        assert.equal(config.packageExtensions !== undefined, entry.target !== "cli");
        assert.deepEqual(
          config.overrides,
          entry.platform === "win"
            ? { shared: "1", "ffi-rs>@yuuang/ffi-rs-win32-ia32-msvc": "-" }
            : { shared: "1" },
        );
      }).pipe(Effect.scoped),
  );
});

import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { writeTerminalBrowserCommand } from "./browserCommand.ts";

it.effect("writes a BROWSER script that reaches this server's own state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = (yield* fs.makeTempDirectoryScoped({
      prefix: "liverary-browser-command-",
    })).replaceAll("\\", "/");
    const write = (input: {
      readonly stateDir: string;
      readonly devUrl?: URL;
      readonly platform?: NodeJS.Platform;
    }) =>
      writeTerminalBrowserCommand({
        baseDir: root,
        stateDir: path.join(root, input.stateDir),
        devUrl: input.devUrl,
      }).pipe(
        Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/Liverary/node"),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/Liverary/node",
          "/opt/liverary/bin.mjs",
        ]),
      );
    const script = (scriptPath: string | undefined) =>
      scriptPath === undefined ? Effect.undefined : fs.readFileString(scriptPath);

    const data = yield* write({ stateDir: "data", devUrl: new URL("http://x:5733") });
    expect(data).toBe(path.join(root, "data", "bin", "liverary-browser"));
    expect(yield* script(data)).toBe(
      `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec '/opt/Liverary/node' '/opt/liverary/bin.mjs' 'browser' 'open' '--base-dir' '${root}' "$@"\n`,
    );
    // Windows filesystems do not expose POSIX execute permissions.
    if ((yield* HostProcess.Platform) !== "win32") {
      expect((yield* fs.stat(data!)).mode & 0o111).not.toBe(0);
    }

    const dev = yield* write({ stateDir: "dev", devUrl: new URL("http://localhost:5733") });
    expect(yield* script(dev)).toContain(`'open' '--dev-url' 'http://localhost:5733/' "$@"`);

    for (const platform of ["win32", "darwin"] as const) {
      expect(yield* write({ stateDir: "data", platform }), platform).toBeUndefined();
    }
    expect(yield* write({ stateDir: "user data" })).toBeUndefined();
    expect(yield* write({ stateDir: "o'connor" })).toBeUndefined();
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodePath.layerPosix))),
);

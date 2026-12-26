import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { hostShellWord, resolveRootCliCommand } from "./invocation.ts";
import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";

it.layer(NodeServices.layer)("root CLI commands", (it) => {
  const rootCommand = (input: {
    readonly node: string;
    readonly entry: string;
    readonly path?: string;
    readonly env?: Record<string, string>;
    readonly executable?: boolean;
    readonly args?: ReadonlyArray<string>;
  }) =>
    resolveRootCliCommand("browser setup", input.args).pipe(
      Effect.provideService(HostProcess.ExecutablePath, input.node),
      Effect.provideService(HostProcess.Arguments, [input.node, input.entry]),
      Effect.provideService(HostProcess.IsExecutable, input.executable ?? false),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: input.path ?? "", ...input.env }),
    );

  // A POSIX search path cannot contain a Windows fixture's drive-letter colon.
  const searchDirectory = (path: Path.Path, directory: string) =>
    path.join(path.sep, path.relative(path.parse(directory).root, directory));

  const pathWithOther = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(bin, "liverary"), "#!/bin/sh\n", { mode: 0o755 });
    return searchDirectory(path, bin);
  });

  it.effect("keeps a user-installed Node reachable when the command runs under sudo", () =>
    Effect.gen(function* () {
      const npx = "/home/theo/.npm/_npx/abc/node_modules/liverary/dist/bin.mjs";
      expect(yield* rootCommand({ node: "/usr/bin/node", entry: npx })).toBe(
        "sudo liverary browser setup",
      );
      expect(
        yield* rootCommand({ node: "/home/theo/.nvm/versions/node/v24/bin/node", entry: npx }),
      ).toBe('sudo env "PATH=$PATH" liverary browser setup');
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/liverary/dist/bin.mjs",
          path: yield* pathWithOther,
        }),
      ).toBe('sudo env "PATH=$PATH" liverary browser setup');
    }),
  );

  it.effect("keeps the arguments, so root runs setup on the same home", () =>
    Effect.gen(function* () {
      const args = ["--base-dir", "/srv/liverary home"];
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/liverary/dist/bin.mjs",
          path: yield* pathWithOther,
          args,
        }),
      ).toBe(`sudo env "PATH=$PATH" liverary browser setup --base-dir '/srv/liverary home'`);
      expect(
        yield* rootCommand({
          node: "/opt/liverary/liverary",
          entry: "/opt/liverary/liverary",
          executable: true,
          args,
        }),
      ).toBe("sudo /opt/liverary/liverary browser setup --base-dir '/srv/liverary home'");
    }),
  );

  it.effect("prefers this install's liverary launcher and supports a legacy alias", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const shim = path.join(home, ".local bin", "liverary");
      yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
      yield* fs.writeFileString(shim, "#!/bin/sh\n", { mode: 0o755 });
      const desktop = {
        node: "/tmp/.mount_Liveraabc123/liverary",
        entry: "/tmp/.mount_Liveraabc123/resources/app.asar/apps/server/dist/bin.mjs",
        env: { LIVERARY_CLI_PATH: shim },
      };

      expect(yield* rootCommand(desktop)).toBe(`sudo '${shim}' browser setup`);

      // An unrelated `liverary` on PATH is another install's CLI.
      expect(yield* rootCommand({ ...desktop, path: yield* pathWithOther })).toBe(
        `sudo '${shim}' browser setup`,
      );

      // A command on PATH is usable only if it leads to this install.
      const linked = yield* fs.makeTempDirectoryScoped();
      const onPath = { ...desktop, path: searchDirectory(path, linked) };
      yield* fs.symlink(shim, path.join(linked, "liverary"));
      expect(yield* rootCommand(onPath)).toBe('sudo env "PATH=$PATH" liverary browser setup');

      expect(
        yield* rootCommand({
          node: "/opt/liverary/liverary",
          entry: "/opt/liverary/liverary",
          executable: true,
        }),
      ).toBe("sudo /opt/liverary/liverary browser setup");

      // A standalone executable started directly (systemd, no launcher) is still this install.
      expect(
        yield* rootCommand({
          node: "/opt/liverary/liverary",
          entry: "/opt/liverary/liverary",
          executable: true,
          path: yield* pathWithOther,
        }),
      ).toBe("sudo /opt/liverary/liverary browser setup");

      // The POSIX install script execs the versioned runtime instead of symlinking it.
      const runtime = path.join(home, "data/runtime/versions/1.0.0/liverary");
      const otherRuntime = path.join(home, "data/runtime/versions/0.9.0/liverary");
      const runtimeAlias = path.join(home, ".liverary/runtime/versions/1.0.0/liverary");
      const installBin = path.join(home, "install-bin");
      yield* fs.makeDirectory(path.dirname(runtime), { recursive: true });
      yield* fs.makeDirectory(path.dirname(otherRuntime), { recursive: true });
      yield* fs.makeDirectory(installBin, { recursive: true });
      yield* fs.writeFileString(runtime, "", { mode: 0o755 });
      yield* fs.writeFileString(otherRuntime, "", { mode: 0o755 });
      yield* fs.symlink(path.join(home, "data"), path.join(home, ".liverary"));
      const installLauncher = path.join(installBin, "liverary");
      const installed = {
        node: runtime,
        entry: runtime,
        executable: true,
        path: searchDirectory(path, installBin),
      };
      yield* fs.writeFileString(installLauncher, posixLauncherScript(runtimeAlias), {
        mode: 0o755,
      });
      expect(yield* rootCommand(installed)).toBe('sudo env "PATH=$PATH" liverary browser setup');
      const launcherAlias = path.join(home, "launcher-alias");
      yield* fs.makeDirectory(launcherAlias, { recursive: true });
      yield* fs.symlink(installLauncher, path.join(launcherAlias, "liverary"));
      expect(yield* rootCommand({ ...installed, path: searchDirectory(path, launcherAlias) })).toBe(
        'sudo env "PATH=$PATH" liverary browser setup',
      );
      yield* fs.writeFileString(installLauncher, posixLauncherScript(otherRuntime), {
        mode: 0o755,
      });
      expect(yield* rootCommand(installed)).toBe(
        `sudo ${hostShellWord("linux", runtime)} browser setup`,
      );
      yield* fs.writeFileString(installLauncher, posixLauncherScript("./liverary"), {
        mode: 0o755,
      });
      expect(yield* rootCommand(installed)).toBe(
        `sudo ${hostShellWord("linux", runtime)} browser setup`,
      );

      expect(
        yield* rootCommand({ ...desktop, env: { LIVERARY_CLI_PATH: path.join(home, "gone") } }),
      ).toBe('sudo env "PATH=$PATH" liverary browser setup');
    }),
  );
});

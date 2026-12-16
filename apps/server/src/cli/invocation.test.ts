import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { posixLauncherScript } from "../cloud/pinnedRuntime.ts";
import { installationHome } from "./installation.testkit.ts";
import { resolveRootCliCommand, resolveServerInstallation } from "./invocation.ts";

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

  const pathWithT3 = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bin = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(bin, "t3"), "#!/bin/sh\n", { mode: 0o755 });
    return searchDirectory(path, bin);
  });

  it.effect("keeps a user-installed Node reachable when the command runs under sudo", () =>
    Effect.gen(function* () {
      const npx = "/home/theo/.npm/_npx/abc/node_modules/t3/dist/bin.mjs";
      expect(yield* rootCommand({ node: "/usr/bin/node", entry: npx })).toBe(
        "sudo liverary browser setup",
      );
      expect(
        yield* rootCommand({ node: "/home/theo/.nvm/versions/node/v24/bin/node", entry: npx }),
      ).toBe('sudo env "PATH=$PATH" liverary browser setup');
      expect(
        yield* rootCommand({
          node: "/home/theo/.local/node/bin/node",
          entry: "/home/theo/.local/lib/node_modules/t3/dist/bin.mjs",
          path: yield* pathWithT3,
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
          entry: "/home/theo/.local/lib/node_modules/t3/dist/bin.mjs",
          path: yield* pathWithT3,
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

      // An unrelated `t3` on PATH, such as an older npm global, is another install's CLI.
      expect(yield* rootCommand({ ...desktop, path: yield* pathWithT3 })).toBe(
        `sudo '${shim}' browser setup`,
      );

      // An old alias is usable only if it leads to this install.
      const linked = yield* fs.makeTempDirectoryScoped();
      yield* fs.symlink(shim, path.join(linked, "t3"));
      const onPath = { ...desktop, path: searchDirectory(path, linked) };
      expect(yield* rootCommand(onPath)).toBe('sudo env "PATH=$PATH" t3 browser setup');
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
          path: yield* pathWithT3,
        }),
      ).toBe("sudo /opt/liverary/liverary browser setup");

      expect(
        yield* rootCommand({ ...desktop, env: { LIVERARY_CLI_PATH: path.join(home, "gone") } }),
      ).toBe('sudo env "PATH=$PATH" liverary browser setup');
    }),
  );
});

it.layer(NodeServices.layer)("manual server installation ownership", (it) => {
  it.effect("recognizes runner caches for script packages", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      for (const [relative, kind] of [
        ["npm/_npx/hash/node_modules/t3/dist/bin.mjs", "npx"],
        ["pnpm/dlx/hash/node_modules/t3/dist/bin.mjs", "pnpm-dlx"],
        [".bun/install/cache/t3/dist/bin.mjs", "bunx"],
      ] as const) {
        const entry = path.join(root, relative);
        yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
        yield* fs.writeFileString(entry, "");
        const installation = yield* resolveServerInstallation.pipe(
          Effect.provideService(HostProcess.Arguments, ["node", entry]),
          Effect.provideService(HostProcess.IsExecutable, false),
        );
        expect(installation).toEqual({ kind });
      }
    }),
  );

  const posixInstallation = Effect.gen(function* () {
    const { fs, path, root } = yield* installationHome("linux");
    const installation = resolveServerInstallation.pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    return { fs, path, root, installation };
  });

  it.effect("requires the npm prefix's bin to point to the running package", () =>
    Effect.gen(function* () {
      const { fs, path, root, installation } = yield* posixInstallation;
      const prefix = path.join(root, "bunx-tools");
      const packageRoot = path.join(prefix, "lib/node_modules/t3");
      const entry = path.join(packageRoot, "dist/bin.mjs");
      const globalBin = path.join(prefix, "bin/t3");
      yield* fs.makeDirectory(path.dirname(entry), { recursive: true });
      yield* fs.makeDirectory(path.dirname(globalBin), { recursive: true });
      yield* fs.writeFileString(entry, "");
      yield* fs.writeFileString(
        path.join(packageRoot, "package.json"),
        '{"name":"t3","version":"0.0.45","bin":{"t3":"./dist/bin.mjs"}}',
      );
      const resolve = installation.pipe(
        Effect.provideService(HostProcess.Arguments, ["node", entry]),
        Effect.provideService(HostProcess.IsExecutable, false),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(yield* resolve).toBeNull();
      yield* fs.symlink(entry, globalBin);
      expect(yield* resolve).toEqual({ kind: "npm-global", prefix });
      yield* fs.remove(globalBin);
      yield* fs.writeFileString(globalBin, "an unrelated t3 command");
      expect(yield* resolve).toBeNull();
      expect(yield* resolve.pipe(Effect.provideService(HostProcess.Platform, "win32"))).toBeNull();
    }),
  );

  it.effect("names the launcher that started a downloaded runtime", () =>
    Effect.gen(function* () {
      const { fs, path, root, installation } = yield* posixInstallation;
      // The install script's launcher names ~/.liverary, which here links to a home elsewhere.
      const executable = path.join(root, "data/liverary/runtime/versions/1.0.0/liverary");
      const launcher = path.join(root, "bin/liverary");
      const copy = path.join(root, "bin/liverary-copy");
      yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(executable, "", { mode: 0o755 });
      yield* fs.writeFileString(copy, "", { mode: 0o755 });
      yield* fs.symlink(path.join(root, "data/liverary"), path.join(root, ".liverary"));
      yield* fs.symlink(path.join(root, ".liverary/runtime/versions/1.0.0/liverary"), launcher);
      // Earlier PATH entries hold a directory and a non-executable file named liverary.
      yield* fs.makeDirectory(path.join(root, "shadow-dir/liverary"), { recursive: true });
      yield* fs.makeDirectory(path.join(root, "shadow-file"));
      yield* fs.writeFileString(path.join(root, "shadow-file/liverary"), "");
      const resolve = (invokedAs: string, PATH = "shadow-dir:shadow-file:bin") =>
        installation.pipe(
          Effect.provideService(HostProcess.ExecutablePath, executable),
          Effect.provideService(HostProcess.IsExecutable, true),
          Effect.provideService(HostProcess.InvokedAs, invokedAs),
          Effect.provideService(HostProcess.WorkingDirectory, root),
          Effect.provideService(HostProcess.Environment, { PATH }),
          Effect.provideService(HostProcess.HomeDirectory, root),
          Effect.provideService(HostProcess.Platform, "linux"),
        );
      const baseDir = path.join(root, ".liverary");

      expect(yield* resolve("liverary")).toEqual({ kind: "liverary-launcher", launcher, baseDir });
      expect(yield* resolve(launcher)).toEqual({ kind: "liverary-launcher", launcher, baseDir });
      expect(yield* resolve(executable)).toBeNull();
      expect(yield* resolve(copy)).toBeNull();

      // The script launcher execs the runtime by absolute path, so argv0 names the runtime.
      yield* fs.remove(launcher);
      yield* fs.writeFileString(
        launcher,
        posixLauncherScript(path.join(root, ".liverary/runtime/versions/1.0.0/liverary")),
        { mode: 0o755 },
      );
      expect(yield* resolve(executable, path.join(root, "bin"))).toEqual({
        kind: "liverary-launcher",
        launcher,
        baseDir,
      });
    }),
  );
});

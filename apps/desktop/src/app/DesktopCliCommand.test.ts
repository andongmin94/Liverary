import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const environmentFor = (
  path: Path.Path,
  input: { home: string; baseDir: string; platform?: NodeJS.Platform; isPackaged?: boolean },
) =>
  DesktopEnvironment.DesktopEnvironment.of({
    path,
    platform: input.platform ?? "linux",
    isPackaged: input.isPackaged ?? true,
    homeDirectory: input.home,
    baseDir: input.baseDir,
    stateDir: path.join(input.baseDir, "data"),
    desktopSettingsPath: path.join(input.baseDir, "data", "desktop-settings.json"),
    serverRoot: "/opt/Liverary/resources/app.asar",
    appImagePath: Option.none(),
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

const commandIn = (
  input: {
    home: string;
    baseDir?: string;
    platform?: NodeJS.Platform;
    isPackaged?: boolean;
    env?: NodeJS.ProcessEnv;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = input.baseDir ?? path.join(input.home, ".liverary");
    yield* fs.makeDirectory(path.join(baseDir, "data"), { recursive: true });
    const make = DesktopCliCommand.make.pipe(
      Effect.provideService(
        DesktopEnvironment.DesktopEnvironment,
        environmentFor(path, { ...input, baseDir }),
      ),
      Effect.provideService(HostProcess.Environment, input.env ?? { PATH: "", SHELL: "/bin/zsh" }),
    );
    return yield* spawner
      ? make.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      : make;
  });

/** `inherited` stands in for the app's own environment, which `extendEnv` passes on. */
const fakePowerShell = (initial: string, inherited: Record<string, string> = {}) => {
  const registry = {
    path: initial,
    failReads: false,
    failAfterWrite: false,
    failWrites: false,
    writes: 0,
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      const { options } = command as unknown as {
        readonly options: { readonly env?: Record<string, string>; readonly extendEnv?: boolean };
      };
      const env = { ...(options.extendEnv ? inherited : {}), ...options.env };
      let exitCode = 0;
      let stdout = "";
      if (env.LIVERARY_SET === "1" && registry.failWrites) {
        exitCode = 1;
        registry.failReads = true;
      } else if (env.LIVERARY_SET === "1") {
        registry.path = env.LIVERARY_PATH ?? "";
        registry.writes += 1;
        if (registry.failAfterWrite) exitCode = 1;
      } else if (registry.failReads) {
        exitCode = 1;
      } else {
        stdout = Buffer.from(registry.path, "utf8").toString("base64");
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
        exitStatus: Effect.succeed({
          _tag: "Exited",
          code: ChildProcessSpawner.ExitCode(exitCode),
        }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { registry, spawner };
};

// The Unix CLI tests use real files and symlinks. Keep them on the working drive
// and present both the home and Windows readlink results as absolute POSIX paths.
const posixPath = (value: string) => value.replace(/^[a-z]:/i, "").replaceAll("\\", "/");
const posixServices =
  HostProcess.Platform.defaultValue() === "win32"
    ? Layer.merge(
        NodePath.layerPosix,
        Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (fs) => ({
            ...fs,
            makeTempDirectoryScoped: (options) =>
              fs
                .makeTempDirectoryScoped({
                  directory: HostProcess.WorkingDirectory.defaultValue(),
                  prefix: ".liverary-cli-",
                  ...options,
                })
                .pipe(Effect.map(posixPath)),
            readLink: (link) => fs.readLink(link).pipe(Effect.map(posixPath)),
          })),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer))
    : NodeServices.layer;

it.layer(posixServices)("DesktopCliCommand (POSIX)", (it) => {
  it.effect("links the launcher onto PATH and removes only that link", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const link = path.join(home, ".local", "bin", "liverary");

      expect(yield* command.state).toEqual({
        supported: true,
        installedPath: null,
        onPath: false,
        launcherPath: null,
      });
      yield* command.installOnFirstLaunch;
      expect((yield* command.state).installedPath).toBe(link);
      const installed = yield* command.install;
      expect(installed.installedPath).toBe(link);
      expect(installed.launcherPath).toBe(path.join(home, ".liverary", "bin", "liverary"));
      expect(yield* fs.readLink(link)).toBe(path.join(home, ".liverary", "bin", "liverary"));
      const legacyLink = path.join(home, ".local", "bin", "t3");
      expect(yield* fs.readLink(legacyLink).pipe(Effect.option)).toEqual(Option.none());
      expect(yield* fs.exists(path.join(home, ".liverary", "bin", "t3"))).toBe(false);
      expect((yield* command.install).installedPath).toBe(link);

      yield* fs.symlink(path.join(home, ".liverary", "bin", "t3"), legacyLink);
      const foreignTarget = path.join(home, "other-cli");
      const foreignLegacyLink = path.join(home, "bin", "t3");
      yield* fs.makeDirectory(path.dirname(foreignLegacyLink), { recursive: true });
      yield* fs.symlink(foreignTarget, foreignLegacyLink);
      yield* command.installOnFirstLaunch;
      expect(yield* fs.readLink(legacyLink).pipe(Effect.option)).toEqual(Option.none());
      expect(yield* fs.readLink(foreignLegacyLink)).toBe(foreignTarget);
      expect(installed.pathSetup).toEqual({ file: "~/.zshrc", added: false });

      // Add to PATH appends one line, once, and keeps a final line with no newline intact.
      const zshrc = path.join(home, ".zshrc");
      yield* fs.writeFileString(zshrc, "# mine");
      // A folder already on PATH needs nothing.
      env.PATH = path.join(home, ".local", "bin");
      yield* command.addToPath;
      expect(yield* fs.readFileString(zshrc)).toBe("# mine");
      env.PATH = "";
      yield* Effect.all([command.addToPath, command.addToPath], { concurrency: "unbounded" });
      expect((yield* command.addToPath).pathSetup).toEqual({ file: "~/.zshrc", added: true });
      expect(yield* fs.readFileString(zshrc)).toBe(
        '# mine\n# Added by Liverary\nexport PATH="$PATH:$HOME/.local/bin"\n',
      );

      expect((yield* command.uninstall).installedPath).toBeNull();
      expect(yield* fs.exists(link)).toBe(false);
      expect(yield* fs.exists(legacyLink)).toBe(false);
      expect(yield* fs.exists(path.join(home, ".liverary", "bin", "liverary"))).toBe(true);
      // Removed stays removed: first launch never installs again.
      yield* command.installOnFirstLaunch;
      expect(yield* fs.exists(link)).toBe(false);

      // Also when first launch was put off (no shell PATH yet) and the user removed it meanwhile.
      const laterHome = yield* fs.makeTempDirectoryScoped();
      const later = yield* commandIn({ home: laterHome, env });
      yield* later.install;
      yield* later.uninstall;
      yield* later.installOnFirstLaunch;
      expect(yield* fs.exists(path.join(laterHome, ".local", "bin", "liverary"))).toBe(false);

      // An app that ran before left its settings or launcher. Its user may have removed t3 or
      // chosen another, so first launch leaves it to Settings, where Install still works.
      for (const left of ["data/desktop-settings.json", "bin/liverary"]) {
        const upgradedHome = yield* fs.makeTempDirectoryScoped();
        const leftFile = path.join(upgradedHome, ".liverary", left);
        yield* fs.makeDirectory(path.dirname(leftFile), { recursive: true });
        yield* fs.writeFileString(
          leftFile,
          `#!/bin/sh\n# Written by Liverary: runs the desktop app's bundled Liverary CLI.\n`,
        );
        const upgraded = yield* commandIn({ home: upgradedHome, env });
        yield* upgraded.installOnFirstLaunch;
        const upgradedLink = path.join(upgradedHome, ".local", "bin", "liverary");
        expect(yield* fs.exists(upgradedLink)).toBe(false);
        expect((yield* upgraded.install).installedPath).toBe(upgradedLink);
      }
    }),
  );

  it.effect("never replaces or removes a liverary command it did not create", () =>
    Effect.gen(function* () {
      const env: NodeJS.ProcessEnv = { PATH: "", SHELL: "/bin/zsh" };
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const command = yield* commandIn({ home, env });
      const theirs = path.join(home, ".local", "bin", "liverary");
      yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
      yield* fs.writeFileString(theirs, "npm's t3\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "liverary"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("이미 다른 liverary 명령이 있거나");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("npm's t3\n");
      expect(yield* fs.readLink(path.join(home, "bin", "liverary"))).toBe(path.join(home, "gone"));

      // A fresh install beside someone else's t3 (even off PATH or a dangling link) adds no second
      // t3 in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "liverary");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "npm's t3\n");
        yield* (yield* commandIn({ home: besideHome })).installOnFirstLaunch;
        expect(yield* fs.exists(path.join(besideHome, "bin", "liverary"))).toBe(false);
      }

      const launcher = path.join(home, ".liverary", "bin", "liverary");
      yield* fs.writeFileString(launcher, "npm's t3\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("설정하지 못했습니다");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("npm's t3\n");
    }),
  );
});

it.layer(NodeServices.layer)("DesktopCliCommand (Windows)", (it) => {
  it.effect("replaces a locked launcher only if it is still ours when the lock clears", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const environment = environmentFor(path, { home, baseDir: home, platform: "win32" });
      const launcher = DesktopCliShim.launcherPath(environment);
      const install = DesktopCliShim.install.pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      const denied = (method: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method,
            pathOrDescriptor: launcher,
            cause: { code: "EPERM" },
          }),
        );
      const locked = denied("rename");
      using rename = vi.spyOn(fs, "rename").mockReturnValueOnce(locked);
      expect(yield* install).toEqual(Option.some(launcher));
      expect(yield* fs.readFileString(launcher)).toContain("Written by Liverary:");

      // An update that encounters a new owner must leave their file and remove its own staging file.
      yield* fs.writeFileString(
        launcher,
        "rem Written by Liverary: runs the desktop app's bundled Liverary CLI.\r\n",
      );
      rename.mockReturnValueOnce(
        fs.writeFileString(launcher, "another CLI").pipe(Effect.andThen(locked)),
      );
      expect(yield* install).toEqual(Option.none());
      expect(yield* fs.readFileString(launcher)).toBe("another CLI");
      expect(yield* fs.readDirectory(path.dirname(launcher))).toEqual(["liverary.cmd"]);

      // An unreadable launcher cannot prove ownership.
      using _read = vi.spyOn(fs, "readFileString").mockReturnValueOnce(denied("readFile"));
      expect(yield* install).toEqual(Option.none());
      expect(yield* fs.readFileString(launcher)).toBe("another CLI");
    }),
  );

  it.effect("leaves the Windows PATH alone when it cannot be read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const userPath = "C:\\Users\\Me\\npm;%USERPROFILE%\\tools";
      const { registry, spawner } = fakePowerShell(userPath);
      const command = yield* commandIn({ home, platform: "win32" }, spawner);

      registry.failReads = true;
      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("변경하지 않았습니다");
      expect(registry).toMatchObject({ path: userPath, writes: 0 });

      registry.failReads = false;
      const launcher = DesktopCliShim.launcherPath(
        environmentFor(yield* Path.Path, { home, baseDir: `${home}/.liverary`, platform: "win32" }),
      );
      expect(launcher).toBe(path.join(home, ".liverary", "bin", "liverary.cmd"));
      const launcherDir = path.dirname(launcher);
      const legacy = path.join(launcherDir, "t3.cmd");
      expect(yield* fs.exists(legacy)).toBe(false);
      yield* fs.writeFileString(
        legacy,
        "@echo off\r\nrem Written by T3 Custom: runs the desktop app's bundled t3 CLI.\r\n",
      );
      const previousDirectory = path.join(home, "old-profile", "bin");
      registry.path = `${userPath};${previousDirectory}`;
      yield* fs.writeFileString(
        path.join(home, ".liverary", "data", "cli-command-path-entry"),
        `${previousDirectory}\n`,
      );
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      expect(yield* fs.readFileString(launcher)).toContain("Written by Liverary:");
      expect(yield* fs.exists(legacy)).toBe(false);
      yield* fs.writeFileString(
        legacy,
        "@echo off\r\nrem Written by Liverary: runs the desktop app's bundled Liverary CLI.\r\n",
      );
      yield* command.install;
      expect(yield* fs.exists(legacy)).toBe(false);
      yield* command.uninstall;
      expect(registry.path).toBe(userPath);

      // A `;` in the folder would split it into two PATH entries, so nothing is written.
      const split = fakePowerShell(userPath);
      const semicolon = yield* commandIn(
        { home, baseDir: `${home}\\Liverary;Home`, platform: "win32" },
        split.spawner,
      );
      expect((yield* Effect.flip(semicolon.install)).message).toContain('";"가 포함되어');
      expect(split.registry).toMatchObject({ path: userPath, writes: 0 });

      // An inherited LIVERARY_SET=1 never turns a read into a write of the whole PATH.
      const inherited = fakePowerShell(userPath, { LIVERARY_SET: "1", LIVERARY_PATH: "C:\\other" });
      const reader = yield* commandIn({ home, platform: "win32" }, inherited.spawner);
      yield* reader.install;
      expect(inherited.registry).toMatchObject({ path: `${userPath};${launcherDir}`, writes: 1 });
    }),
  );
});

import * as NodePath from "@effect/platform-node/NodePath";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- runs the installed launcher like a terminal would.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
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
    /** Turns WSL-only mode on for this distro. */
    wslOnly?: string;
    localEnvironmentEnabled?: boolean;
  },
  spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"],
  userPathStore?: DesktopCliCommand.WindowsUserPathStoreService,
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
      Effect.provideService(DesktopCliCommand.WindowsUserPathStore, userPathStore),
      Effect.provide(
        Layer.mergeAll(
          DesktopAppSettings.layerTest({
            ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
            ...(input.wslOnly === undefined
              ? {}
              : { wslOnly: true, wslBackendEnabled: true, wslDistro: input.wslOnly }),
            localEnvironmentEnabled: input.localEnvironmentEnabled ?? true,
          }),
          DesktopWslEnvironment.layerTest({ isAvailable: true }),
        ),
      ),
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

const hasPosixShell = NodeChildProcess.spawnSync("sh", ["-c", "true"]).status === 0;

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
      expect((yield* command.install).installedPath).toBe(link);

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

      // An app that ran before left its settings or launcher. Its user may have removed liverary or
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
      yield* fs.writeFileString(theirs, "other liverary\n");
      yield* fs.makeDirectory(path.join(home, "bin"), { recursive: true });
      yield* fs.symlink(path.join(home, "gone"), path.join(home, "bin", "liverary"));

      const error = yield* Effect.flip(command.install);
      expect(error.message).toContain("이미 다른 liverary 명령이 있거나");
      yield* command.uninstall;
      expect(yield* fs.readFileString(theirs)).toBe("other liverary\n");
      expect(yield* fs.readLink(path.join(home, "bin", "liverary"))).toBe(path.join(home, "gone"));

      // A fresh install beside someone else's liverary (even off PATH or a dangling link) adds no second
      // liverary in ~/bin.
      for (const dangling of [false, true]) {
        const besideHome = yield* fs.makeTempDirectoryScoped();
        const other = path.join(besideHome, ".local", "bin", "liverary");
        yield* fs.makeDirectory(path.dirname(other), { recursive: true });
        yield* dangling
          ? fs.symlink(path.join(besideHome, "gone"), other)
          : fs.writeFileString(other, "other liverary\n");
        yield* (yield* commandIn({ home: besideHome })).installOnFirstLaunch;
        expect(yield* fs.exists(path.join(besideHome, "bin", "liverary"))).toBe(false);
      }

      const launcher = path.join(home, ".liverary", "bin", "liverary");
      yield* fs.writeFileString(launcher, "other liverary\n");
      env.PATH = path.dirname(launcher);
      expect(yield* command.state).toMatchObject({ onPath: false, shadowedBy: launcher });
      expect((yield* Effect.flip(command.install)).message).toContain("설정하지 못했습니다");
      yield* command.uninstall;
      expect(yield* fs.readFileString(launcher)).toBe("other liverary\n");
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
      const previousDirectory = path.join(home, "old-profile", "bin");
      registry.path = `${userPath};${previousDirectory}`;
      yield* fs.writeFileString(
        path.join(home, ".liverary", "data", "cli-command-path-entry"),
        `${previousDirectory}\n`,
      );
      yield* command.install;
      expect(registry.path).toBe(`${userPath};${launcherDir}`);
      expect(yield* fs.readFileString(launcher)).toContain("Written by Liverary:");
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

  it.effect("uses the native user PATH store and falls back to PowerShell when it fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped();
      const launcherDir = DesktopCliShim.launcherPath(
        environmentFor(path, { home, baseDir: `${home}/.liverary`, platform: "win32" }),
      ).replace(/[\\/]liverary\.cmd$/, "");
      const native = { path: "C:\\Tools", fail: false };
      const store: DesktopCliCommand.WindowsUserPathStoreService = {
        read: async () => {
          if (native.fail) throw new Error("native read failed");
          return native.path;
        },
        write: async (value) => {
          if (native.fail) throw new Error("native write failed");
          native.path = value;
        },
      };
      const noSpawn = ChildProcessSpawner.make(() =>
        Effect.die("PowerShell should not be spawned when the native store works"),
      );
      const command = yield* commandIn({ home, platform: "win32" }, noSpawn, store);
      yield* command.install;
      expect(native.path).toBe(`C:\\Tools;${launcherDir}`);
      yield* command.uninstall;
      expect(native.path).toBe("C:\\Tools");

      native.fail = true;
      const { registry, spawner } = fakePowerShell("C:\\Tools");
      yield* (yield* commandIn({ home, platform: "win32" }, spawner, store)).install;
      expect(registry).toMatchObject({ path: `C:\\Tools;${launcherDir}`, writes: 1 });
    }),
  );

  it.effect("round-trips an unexpanded user PATH through the Win32 registry", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      // A throwaway HKCU subkey, never the real HKCU\Environment.
      const subKey = `Software\\LiveraryCliPathTest_${yield* Random.nextIntBetween(0, 0xffffff)}`;
      const koffi = yield* Effect.promise(() => import("koffi"));
      const deleteKey = koffi
        .load("advapi32.dll")
        .func("__stdcall", "RegDeleteKeyW", "int32", ["intptr_t", "str16"]);
      yield* Effect.addFinalizer(() => Effect.sync(() => deleteKey(-0x7fffffff, subKey)));
      const store = DesktopCliCommand.makeWindowsUserPathStore(() => import("koffi"), subKey);
      expect(yield* Effect.promise(() => store.read())).toBe("");
      yield* Effect.promise(() => store.write("C:\\Alpha;%USERPROFILE%\\Beta"));
      expect(yield* Effect.promise(() => store.read())).toBe("C:\\Alpha;%USERPROFILE%\\Beta");
    }),
  );
  it.effect.skipIf(!hasPosixShell)(
    "in WSL-only mode installs liverary in the distro, where it follows the backend's runtime",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const nativeHome = yield* fs.makeTempDirectoryScoped();
        const windows = HostProcess.Platform.defaultValue() === "win32";
        const shellPath = (value: string) =>
          windows
            ? value
                .replace(/^([a-z]):/i, (_, drive: string) => "/" + drive.toLowerCase())
                .replaceAll("\\", "/")
            : value;
        const linuxHome = shellPath(nativeHome);
        const aliasDir = path.join(nativeHome, "alias");
        const distroPath = `${linuxHome}/alias:${linuxHome}/.local/bin:/usr/bin:/bin`;
        const distroEnv = {
          HOME: linuxHome,
          PATH: distroPath,
          WSL_DISTRO_NAME: "Ubuntu",
          ...(windows
            ? { MSYS: "winsymlinks:nativestrict", MSYS2_PATH_TYPE: "inherit", CHERE_INVOKING: "1" }
            : {}),
        };
        const sh = windows
          ? NodeChildProcess.execFileSync("sh", ["-c", "cygpath -w /usr/bin/sh.exe"], {
              encoding: "utf8",
            }).trim()
          : "sh";
        for (const profile of [".profile", ".zprofile"]) {
          yield* fs.writeFileString(path.join(nativeHome, profile), "echo 'Welcome to Ubuntu'\n");
        }
        // Stands in for wsl.exe: the script runs in a real shell, and nothing else may be spawned.
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const wslArgs: Array<ReadonlyArray<unknown>> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          const { command: file, args, options } = command as ChildProcess.StandardCommand;
          if (file !== "wsl.exe") return Effect.die(`spawned ${file}`);
          wslArgs.push(args);
          return real.spawn(
            ChildProcess.make(sh, ["-s"], { ...options, env: distroEnv, extendEnv: windows }),
          );
        });
        const command = yield* commandIn({ home, platform: "win32", wslOnly: "Ubuntu" }, spawner);
        const installed = `${linuxHome}/.local/bin/liverary`;
        const runLiverary = () =>
          NodeChildProcess.spawnSync(
            windows ? sh : installed,
            windows ? [installed, "--version"] : ["--version"],
            {
              env: distroEnv,
              encoding: "utf8",
            },
          );

        expect(yield* command.state).toEqual({
          supported: true,
          installedPath: null,
          onPath: false,
          launcherPath: null,
          wslDistro: "Ubuntu",
        });
        expect(yield* command.install).toMatchObject({ installedPath: installed, onPath: true });
        expect(wslArgs[0]).toEqual(["-d", "Ubuntu", "--exec", "sh", "-s"]);
        expect(runLiverary()).toMatchObject({ status: 127 });

        // A link to the launcher earlier on PATH is the launcher, not another liverary.
        yield* fs.makeDirectory(aliasDir);
        const nativeInstalled = path.join(nativeHome, ".local", "bin", "liverary");
        yield* fs.symlink(nativeInstalled, path.join(aliasDir, "liverary"));
        expect(yield* command.state).toMatchObject({ installedPath: installed, onPath: true });
        expect(yield* command.install).toMatchObject({ installedPath: installed, onPath: true });
        yield* fs.remove(aliasDir, { recursive: true });

        // Each app version stages a new runtime and prunes old ones; the backend moves `current`.
        const runtimes = path.join(nativeHome, ".liverary", "wsl-runtime");
        for (const id of ["sha256-old", "sha256-new"]) {
          yield* fs.makeDirectory(path.join(runtimes, id), { recursive: true });
          yield* fs.writeFileString(
            path.join(runtimes, id, "liverary"),
            `#!/bin/sh\necho "$0 $* via $LIVERARY_CLI_PATH"\n`,
            { mode: 0o755 },
          );
          yield* fs.remove(path.join(runtimes, "current")).pipe(Effect.ignore);
          if (windows)
            NodeChildProcess.execFileSync(sh, ["-c", 'ln -s "$1" current', "sh", id], {
              cwd: runtimes,
              env: distroEnv,
            });
          else yield* fs.symlink(id, path.join(runtimes, "current"));
        }
        yield* fs.remove(path.join(runtimes, "sha256-old"), { recursive: true });
        // Pruning spares a runtime only while a process names its real folder.
        expect(runLiverary().stdout).toBe(
          `${shellPath(path.join(yield* fs.realPath(runtimes), "sha256-new", "liverary"))} --version via ${installed}\n`,
        );

        const theirs = path.join(nativeHome, "bin", "liverary");
        yield* fs.makeDirectory(path.dirname(theirs), { recursive: true });
        yield* fs.writeFileString(theirs, "other liverary\n");
        expect(yield* command.uninstall).toMatchObject({ installedPath: null, onPath: false });
        expect(yield* fs.exists(nativeInstalled)).toBe(false);
        expect(yield* fs.readFileString(theirs)).toBe("other liverary\n");
        // The launcher the Windows command uses is never written in WSL-only mode.
        expect(yield* fs.exists(path.join(home, ".liverary", "bin", "liverary.cmd"))).toBe(false);
      }),
  );
  it.effect.skipIf(!hasPosixShell)(
    "in WSL-only mode keeps the Windows launcher when WSL is off or does not answer",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped();
        const launcher = path.join(home, ".liverary", "bin", "liverary.cmd");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.writeFileString(launcher, "");
        // A distro that fails to start prints nothing.
        const real = yield* ChildProcessSpawner.ChildProcessSpawner;
        const spawned: Array<string> = [];
        const spawner = ChildProcessSpawner.make((command) => {
          spawned.push((command as ChildProcess.StandardCommand).command);
          return real.spawn(ChildProcess.make("sh", ["-c", "exit 1"]));
        });

        const failing = yield* commandIn({ home, platform: "win32", wslOnly: "Ubuntu" }, spawner);
        expect(yield* failing.state).toEqual({
          supported: false,
          installedPath: null,
          onPath: false,
          launcherPath: launcher,
        });
        expect(spawned).toEqual(["wsl.exe"]);

        // With the local environment off the app runs remote-only and manages the Windows command.
        const remoteOnly = yield* commandIn(
          { home, platform: "win32", wslOnly: "Ubuntu", localEnvironmentEnabled: false },
          spawner,
        );
        expect(yield* remoteOnly.state).toMatchObject({ supported: true, launcherPath: launcher });
        expect(spawned).toEqual(["wsl.exe"]);
      }),
  );
});

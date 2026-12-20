import packageJson from "../../package.json" with { type: "json" };
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ManagedUpdatesPolicy } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as BootService from "../cloud/bootService.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import {
  pinnedRuntimePaths,
  posixLauncherScript,
  prunePinnedRuntimes,
  readPosixLauncherTarget,
  resolveLauncherPath,
  windowsShimScript,
} from "../cloud/pinnedRuntime.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  repointLauncher,
  resolveMirrorVersion,
  resolveNewestVersion,
  runUpdate,
} from "./update.ts";

// lsof listing one process, so prune sees a process list in which no runtime is running.
const unrelatedLsof = ProcessRunner.ProcessRunner.of({
  run: () =>
    Effect.succeed({
      stdout: "p1\nftxt\nn/usr/bin/true\n",
      stderr: "",
      code: ChildProcessSpawner.ExitCode(0),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    }),
});

const emptyBootServiceLayer = (input: { readonly baseDir: string; readonly logsDir: string }) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const homeDir = yield* fs.makeTempDirectoryScoped({
        prefix: "liverary-update-service-home-",
      });
      const runner = ProcessRunner.ProcessRunner.of({
        run: (command) =>
          command.command === "busctl"
            ? Effect.succeed({
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.die(`unexpected boot service command: ${command.command}`),
      });
      return BootService.layer({
        baseDir: input.baseDir,
        logsDir: input.logsDir,
        cliVersion: "0.0.0",
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected boot service http request")),
            ),
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.UserId, 1000),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { HOME: homeDir } })),
          ),
        ),
      );
    }),
  );

const unusedProcessRunnerLayer = Layer.succeed(
  ProcessRunner.ProcessRunner,
  ProcessRunner.ProcessRunner.of({
    run: () => Effect.die("unexpected process run"),
  }),
);

it.effect("authenticates each release page until a published stable release is found", () =>
  Effect.gen(function* () {
    const pages: string[] = [];
    const httpClient = HttpClient.make((request) => {
      const url = new URL(request.url);
      assert.equal(url.origin, "https://api.github.com");
      assert.equal(url.pathname, "/repos/andongmin94/Liverary/releases");
      assert.equal(request.headers.accept, "application/vnd.github+json");
      assert.equal(request.headers.authorization, "Bearer gh-token");
      const page = url.searchParams.get("page") ?? "";
      pages.push(`${page}/${url.searchParams.get("per_page")}`);
      const release =
        page === "1" ? { tag_name: "v1.2.4", prerelease: true } : { tag_name: "v1.2.3" };
      return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json([release])));
    });
    const version = yield* resolveNewestVersion().pipe(
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "gh-token" }),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    assert.equal(version, "1.2.3");
    assert.deepStrictEqual(pages, ["1/20", "1/100", "2/100"]);
  }),
);

it.effect("reads the newest version from the update feed file a mirror publishes", () =>
  Effect.gen(function* () {
    const requested: string[] = [];
    const mirror = {
      organization: "Example Corp",
      feedUrl: "https://updates.example.com/liverary/?token=abc",
    };
    const resolve = (platform: NodeJS.Platform, arch: string, feed: string) =>
      resolveMirrorVersion(mirror).pipe(
        Effect.map((version): string => version),
        Effect.catchTags({ CliUpdateError: (error) => Effect.succeed(`error: ${error.reason}`) }),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(HostProcess.Architecture, arch),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            requested.push(request.url);
            return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(feed)));
          }),
        ),
      );

    assert.equal(yield* resolve("darwin", "arm64", "version: 1.4.0\nfiles: []\n"), "1.4.0");
    assert.equal(yield* resolve("linux", "arm64", "version: '1.5.0'\n"), "1.5.0");
    assert.equal(yield* resolve("win32", "x64", "'version': '1.4.0'\nfiles: []\n"), "1.4.0");
    assert.deepStrictEqual(requested, [
      "https://updates.example.com/liverary/latest-mac.yml?token=abc",
      "https://updates.example.com/liverary/latest-linux-arm64.yml?token=abc",
      "https://updates.example.com/liverary/latest.yml?token=abc",
    ]);
    assert.include(
      yield* resolve("win32", "x64", "version: 1.5.0-beta.1\n"),
      "Could not read latest.yml from Example Corp's update mirror.",
    );
  }),
);

it.layer(NodeServices.layer)("liverary update under a managed policy", (it) => {
  const runWithPolicy = (
    updates: ManagedUpdatesPolicy,
    input: { readonly requestedVersion?: string } = {},
    httpClient = HttpClient.make(() => Effect.die("unexpected release lookup")),
  ) =>
    runUpdate({
      baseDir: "/unused",
      logsDir: "/unused",
      databasePath: "/unused",
      serverRuntimeStatePath: "/unused",
      requestedVersion: input.requestedVersion,
      allowDowngrade: false,
      assumeYes: true,
    }).pipe(
      Effect.flip,
      Effect.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { updates },
          }),
          // Refusals happen before the update touches the network, the service, or a process.
          emptyBootServiceLayer({ baseDir: "/unused", logsDir: "/unused" }),
          unusedProcessRunnerLayer,
          Layer.succeed(HttpClient.HttpClient, httpClient),
        ),
      ),
    );

  it.effect("refuses to update when updates are off", () =>
    Effect.gen(function* () {
      const error = yield* runWithPolicy({ mode: "off" });
      assert.equal(error.message, "Example Corp manages Liverary updates.");
    }),
  );

  it.effect("looks for updates on the policy's mirror, never the public releases", () =>
    Effect.gen(function* () {
      const requested: string[] = [];
      const error = yield* runWithPolicy(
        { mode: "auto", feedUrl: "https://updates.example.com/liverary" },
        {},
        HttpClient.make((request) => {
          requested.push(new URL(request.url).origin);
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("", { status: 404 })),
          );
        }),
      );
      assert.include(error.message, "from Example Corp's update mirror");
      assert.deepStrictEqual(requested, ["https://updates.example.com"]);
    }),
  );
});

it.layer(NodeServices.layer)("liverary update launcher", (it) => {
  it.effect.each(["linux", "win32"] as const)("repoints owned launchers on %s", (platform) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" });
      const oldExe = path.join(
        root,
        "runtime/versions/1.0.0",
        platform === "win32" ? "liverary.exe" : "liverary",
      );
      const newExe = path.join(
        root,
        "runtime/versions/2.0.0",
        platform === "win32" ? "liverary.exe" : "liverary",
      );
      const launcher = path.join(root, "bin", platform === "win32" ? "liverary.cmd" : "liverary");
      for (const file of [oldExe, newExe]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      if (platform === "win32") yield* fs.writeFileString(launcher, `@echo off\r\n"${oldExe}" %*`);
      else yield* fs.symlink(oldExe, launcher);

      const wrapperDir = path.join(root, "wrapper");
      const prefixWrapper = `@echo off\r\nset CUSTOM=1\r\n"${oldExe}" %*`;
      if (platform === "win32") {
        yield* fs.makeDirectory(wrapperDir);
        yield* fs.writeFileString(path.join(wrapperDir, "liverary.cmd"), prefixWrapper);
      }
      const repointed = yield* repointLauncher({
        launchedAs: platform === "win32" ? yield* fs.realPath(oldExe) : launcher,
        baseDir: root,
        targetEntryPath: newExe,
      }).pipe(
        Effect.provideService(HostProcess.Environment, {
          LIVERARY_INSTALL_BIN_DIR: platform === "win32" ? wrapperDir : path.join(root, "bin"),
          PATH: platform === "win32" ? path.join(root, "bin") : "",
        }),
      );

      assert.deepStrictEqual(Option.getOrUndefined(repointed), launcher);
      if (platform === "win32") assert.include(yield* fs.readFileString(launcher), `"${newExe}"`);
      else assert.equal(yield* fs.readFileString(launcher), posixLauncherScript(newExe));
      // Replaced, not written through.
      assert.equal(yield* fs.readFileString(oldExe), "");
      if (platform === "win32") {
        assert.equal(
          yield* fs.readFileString(path.join(wrapperDir, "liverary.cmd")),
          prefixWrapper,
        );
      }
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, platform)),
  );

  it.effect.each(["linux", "win32"] as const)(
    "repoints a launcher through a linked home on %s",
    (platform) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-home-" });
        const legacyHome = path.join(root, "linked-home");
        const baseDir = path.join(root, ".liverary");
        const oldExe = path.join(
          legacyHome,
          "runtime/versions/1.0.0",
          platform === "win32" ? "liverary.exe" : "liverary",
        );
        const newExe = path.join(
          baseDir,
          "runtime/versions/2.0.0",
          platform === "win32" ? "liverary.exe" : "liverary",
        );
        const launcher = path.join(root, "bin", platform === "win32" ? "liverary.cmd" : "liverary");
        yield* fs.makeDirectory(path.dirname(oldExe), { recursive: true });
        yield* fs.writeFileString(oldExe, "");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        if (platform === "win32")
          yield* fs.writeFileString(launcher, `@echo off\r\n"${oldExe}" %*`);
        else yield* fs.symlink(oldExe, launcher);
        yield* fs.rename(legacyHome, baseDir);
        yield* fs.symlink(baseDir, legacyHome);
        yield* fs.makeDirectory(path.dirname(newExe), { recursive: true });
        yield* fs.writeFileString(newExe, "");

        const repointed = yield* repointLauncher({
          launchedAs: platform === "win32" ? yield* fs.realPath(oldExe) : launcher,
          baseDir,
          targetEntryPath: newExe,
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            LIVERARY_INSTALL_BIN_DIR: path.dirname(launcher),
            PATH: "",
          }),
        );

        assert.equal(Option.getOrUndefined(repointed), launcher);
        if (platform === "win32") assert.include(yield* fs.readFileString(launcher), `"${newExe}"`);
        else assert.equal(yield* fs.readFileString(launcher), posixLauncherScript(newExe));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, platform)),
  );

  it.effect("repoints a recorded Windows launcher outside PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const baseDir = path.join(root, "home");
      const runtimeDir = path.join(baseDir, "runtime");
      const launcher = path.join(root, "custom bin", "liverary.cmd");
      const launchedAs = path.join(runtimeDir, "versions", "1.0.0", "liverary.exe");
      const targetEntryPath = path.join(runtimeDir, "versions", "2.0.0", "liverary.exe");
      for (const executable of [launchedAs, targetEntryPath]) {
        yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
        yield* fs.writeFileString(executable, "");
      }
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, `@echo off\r\n"${launchedAs}" %*`);
      yield* fs.writeFileString(path.join(runtimeDir, "launchers"), `${launcher}\r\n`);
      // The shim on PATH runs the same runtime and moves with it.
      const onPath = path.join(root, "path bin", "liverary.cmd");
      yield* fs.makeDirectory(path.dirname(onPath), { recursive: true });
      yield* fs.writeFileString(onPath, `@echo off\r\n"${launchedAs}" %*`);
      // An edited shim is the user's own wrapper.
      const wrapper = path.join(root, "wrapper bin", "liverary.cmd");
      const wrapped = `@echo off\r\nset CUSTOM_FLAG=1\r\n"${launchedAs}" %*`;
      yield* fs.makeDirectory(path.dirname(wrapper), { recursive: true });
      yield* fs.writeFileString(wrapper, wrapped);

      const repointed = yield* repointLauncher({ launchedAs, baseDir, targetEntryPath }).pipe(
        Effect.provideService(HostProcess.Environment, {
          PATH: `${path.dirname(wrapper)};${path.dirname(onPath)}`,
        }),
      );

      assert.equal(Option.getOrUndefined(repointed), onPath);
      for (const shim of [launcher, onPath]) {
        assert.equal(yield* fs.readFileString(shim), windowsShimScript(targetEntryPath));
      }
      assert.equal(yield* fs.readFileString(wrapper), wrapped);
    }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher written through the physical path of a linked home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(physicalVersions, { recursive: true });
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(physicalVersions, "1.0.0", "liverary.exe");
        const targetEntryPath = path.join(
          linkedHome,
          "runtime",
          "versions",
          "2.0.0",
          "liverary.exe",
        );
        yield* fs.makeDirectory(path.dirname(launchedAs), { recursive: true });
        yield* fs.writeFileString(launchedAs, "");
        const shim = path.join(root, "bin", "liverary.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: linkedHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), windowsShimScript(targetEntryPath));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "repoints a Windows launcher that names the home through a link",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        const physicalHome = path.join(root, "physical");
        const linkedHome = path.join(root, "linked");
        const physicalVersions = path.join(physicalHome, "runtime", "versions");
        yield* fs.makeDirectory(path.join(physicalVersions, "1.0.0"), { recursive: true });
        yield* fs.writeFileString(path.join(physicalVersions, "1.0.0", "liverary.exe"), "");
        yield* fs.symlink(physicalHome, linkedHome);
        const launchedAs = path.join(linkedHome, "runtime", "versions", "1.0.0", "liverary.exe");
        const targetEntryPath = path.join(physicalVersions, "2.0.0", "liverary.exe");
        const shim = path.join(root, "bin", "liverary.cmd");
        yield* fs.makeDirectory(path.dirname(shim), { recursive: true });
        yield* fs.writeFileString(shim, `@echo off\r\n"${launchedAs}" %*`);

        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: physicalHome,
          targetEntryPath,
        }).pipe(Effect.provideService(HostProcess.Environment, { PATH: path.dirname(shim) }));

        assert.equal(Option.getOrUndefined(repointed), shim);
        assert.equal(yield* fs.readFileString(shim), `@echo off\r\n"${targetEntryPath}" %*`);
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "win32")),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "finds the script that ran this executable and rewrites it, keeping aliases and arguments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" }),
        );
        // A quote and a space in the home path exercise the script's quoting.
        const home = path.join(root, "it's home");
        const entry = (version: string) => path.join(home, "runtime/versions", version, "liverary");
        for (const version of ["1.0.0", "2.0.0"]) {
          yield* fs.makeDirectory(path.dirname(entry(version)), { recursive: true });
          yield* fs.writeFileString(entry(version), '#!/bin/sh\nprintf \'[%s]\\n\' "$0" "$@"\n', {
            mode: 0o755,
          });
        }
        const launcher = path.join(root, "bin/liverary");
        const alias = path.join(root, "alias/liverary");
        yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
        yield* fs.makeDirectory(path.dirname(alias), { recursive: true });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        yield* fs.symlink(launcher, alias);
        const repoint = (environment: Record<string, string>) =>
          repointLauncher({
            // The script execs by absolute path, so argv0 names the executable.
            launchedAs: entry("1.0.0"),
            baseDir: home,
            targetEntryPath: entry("2.0.0"),
          }).pipe(Effect.provideService(HostProcess.Environment, environment));

        assert.equal(
          Option.getOrUndefined(yield* repoint({ PATH: path.dirname(alias) })),
          launcher,
        );
        assert.equal(yield* fs.readLink(alias), launcher);
        const args = ["two words", "it's quoted", "", "*", "$HOME"];
        assert.equal(
          yield* spawner.string(ChildProcess.make(alias, args, { cwd: root })),
          [entry("2.0.0"), ...args].map((arg) => `[${arg}]\n`).join(""),
        );

        // Like the shell, a relative PATH entry resolves from the working directory, and a
        // script nobody can execute is passed over.
        const unrunnable = path.join(root, "unrunnable/liverary");
        yield* fs.makeDirectory(path.dirname(unrunnable), { recursive: true });
        yield* fs.writeFileString(unrunnable, posixLauncherScript(entry("2.0.0")), { mode: 0o644 });
        yield* fs.writeFileString(launcher, posixLauncherScript(entry("2.0.0")), { mode: 0o755 });
        const relative = yield* repointLauncher({
          launchedAs: entry("2.0.0"),
          baseDir: home,
          targetEntryPath: entry("1.0.0"),
        }).pipe(
          Effect.provideService(HostProcess.Environment, {
            PATH: `${path.dirname(unrunnable)}:bin`,
          }),
          Effect.provideService(HostProcess.WorkingDirectory, root),
        );
        assert.equal(Option.getOrUndefined(relative), launcher);
        assert.equal(yield* fs.readFileString(unrunnable), posixLauncherScript(entry("2.0.0")));

        // An edited script is the user's own wrapper now.
        const edited = `${posixLauncherScript(entry("1.0.0"))}# mine\n`;
        yield* fs.writeFileString(launcher, edited);
        assert.isTrue(Option.isNone(yield* repoint({ PATH: path.dirname(launcher) })));
        assert.equal(yield* fs.readFileString(launcher), edited);

        const custom = path.join(root, "custom/bin/liverary");
        yield* fs.makeDirectory(path.dirname(custom), { recursive: true });
        for (const command of [launcher, custom]) {
          yield* fs.writeFileString(command, posixLauncherScript(entry("1.0.0")), { mode: 0o755 });
        }
        yield* fs.writeFileString(path.join(home, "runtime/launchers"), `${launcher}\n${custom}\n`);
        yield* repoint({ PATH: path.dirname(launcher) });
        assert.equal(yield* fs.readFileString(custom), posixLauncherScript(entry("2.0.0")));
      }).pipe(Effect.scoped, Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.each([
    { name: "no launcher records", recorded: undefined },
    { name: "an empty launcher record", recorded: "" },
    { name: "whole launcher records", recorded: "/opt/liverary\n" },
    { name: "Windows launcher records", recorded: "C:\\liverary.cmd\r\n" },
    // An interrupted append cut this record short.
    { name: "an unterminated launcher record", recorded: "/opt/liv" },
    // Another process's append is cut short after liverary update reads the records.
    { name: "a record cut short after the read", recorded: "/opt/liverary\n", cut: "/opt/liv" },
  ])("keeps the runtime a repointed launcher off PATH points at with $name", ({ recorded, cut }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" });
      yield* TestClock.setTime(Duration.toMillis(Duration.days(1)));
      for (const version of ["1.0.0", "2.0.0"]) {
        const directory = path.join(root, "runtime/versions", version);
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* fs.writeFileString(path.join(directory, "liverary"), "");
        yield* fs.writeFileString(path.join(directory, ".install-complete"), `${version}\n`);
        yield* fs.utimes(path.join(directory, ".install-complete"), 0, 0);
      }
      if (recorded !== undefined) {
        yield* fs.writeFileString(path.join(root, "runtime/launchers"), recorded);
      }
      // A launcher in the Liverary home itself, which neither PATH nor the default bin dir reaches.
      const launcher = path.join(root, "liverary");
      yield* fs.symlink(path.join(root, "runtime/versions/1.0.0/liverary"), launcher);

      const launchersFile = path.join(root, "runtime/launchers");
      yield* repointLauncher({
        launchedAs: launcher,
        baseDir: root,
        targetEntryPath: path.join(root, "runtime/versions/2.0.0/liverary"),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (file, encoding) =>
            fs
              .readFileString(file, encoding)
              .pipe(
                Effect.tap(() =>
                  cut === undefined || file !== launchersFile
                    ? Effect.void
                    : fs.writeFileString(file, cut, { flag: "a" }),
                ),
              ),
        }),
      );
      // A later server start prunes with no idea how this machine launches liverary.
      const removed = yield* prunePinnedRuntimes({ baseDir: root, keep: [] }).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, unrelatedLsof),
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );

      assert.deepStrictEqual(removed, ["1.0.0"]);
      assert.equal(
        yield* readPosixLauncherTarget(launcher),
        path.join(root, "runtime/versions/2.0.0/liverary"),
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("leaves a plain copy or a foreign symlink alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" });
      const newExe = path.join(root, "runtime/versions/2.0.0/liverary");
      const copy = path.join(root, "copy/liverary");
      const foreign = path.join(root, "foreign/liverary");
      const elsewhere = path.join(root, "elsewhere/liverary");
      const otherHome = path.join(root, "other/runtime/versions/1.0.0/liverary");
      const otherLauncher = path.join(root, "other/bin/liverary");
      for (const file of [newExe, copy, elsewhere, otherHome]) {
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "");
      }
      yield* fs.makeDirectory(path.dirname(foreign), { recursive: true });
      yield* fs.symlink(elsewhere, foreign);
      yield* fs.makeDirectory(path.dirname(otherLauncher), { recursive: true });
      yield* fs.symlink(otherHome, otherLauncher);

      for (const launchedAs of [copy, foreign, otherLauncher, undefined]) {
        const repointed = yield* repointLauncher({
          launchedAs,
          baseDir: root,
          targetEntryPath: newExe,
        });
        assert.equal(repointed._tag, "None", launchedAs ?? "undefined");
      }
      assert.equal(yield* fs.readLink(foreign), elsewhere);
      assert.equal(yield* fs.readLink(otherLauncher), otherHome);
    }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect("finds the launcher a bare command name resolved to on PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const delimiter = (yield* HostProcess.Platform) === "win32" ? ";" : ":";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" });
      const launcher = path.join(root, "bin/liverary");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(launcher, "", { mode: 0o755 });

      const bare = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "liverary"),
        Effect.provideService(HostProcess.Environment, {
          PATH: [path.join(root, "missing"), path.join(root, "bin")].join(delimiter),
        }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const relative = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "./bin/liverary"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );
      const absent = yield* resolveLauncherPath.pipe(
        Effect.provideService(HostProcess.InvokedAs, "liverary"),
        Effect.provideService(HostProcess.Environment, { PATH: path.join(root, "missing") }),
        Effect.provideService(HostProcess.WorkingDirectory, root),
      );

      assert.equal(bare, launcher);
      assert.equal(relative, launcher);
      assert.equal(absent, undefined);
    }),
  );
});

// Without terminals, update skips its restart prompt whatever runs the test.
const withoutTerminals = Effect.acquireRelease(
  Effect.sync(() =>
    [process.stdin, process.stdout].map((stream) => {
      const descriptor = Object.getOwnPropertyDescriptor(stream, "isTTY");
      Object.defineProperty(stream, "isTTY", { configurable: true, value: false });
      return { stream, descriptor };
    }),
  ),
  (saved) =>
    Effect.sync(() => {
      for (const { stream, descriptor } of saved) {
        if (descriptor === undefined) Reflect.deleteProperty(stream, "isTTY");
        else Object.defineProperty(stream, "isTTY", descriptor);
      }
    }),
);

it.layer(NodeServices.layer)("liverary update with a background service", (it) => {
  it.effect.each(["direct", "alias"] as const)(
    "names the version a service with a pending restart still runs through a %s home",
    (homeKind) =>
      Effect.gen(function* () {
        yield* withoutTerminals;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" });
        const baseDir = path.join(root, ".liverary");
        const installedBaseDir = homeKind === "alias" ? path.join(root, "linked-home") : baseDir;
        const version = packageJson.version;
        const runtime = pinnedRuntimePaths(path, baseDir, version, "linux");
        yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
        yield* fs.writeFileString(runtime.entryPath, "");
        yield* fs.writeFileString(runtime.sentinelPath, `${version}\n`);
        if (homeKind === "alias") yield* fs.symlink(baseDir, installedBaseDir);
        const unitPath = path.join(baseDir, "liverary.service");
        const logPath = path.join(baseDir, "boot-service.log");
        // An earlier `liverary update` pointed the service at this version without restarting it.
        const service = Layer.mock(BootService.BootService, {
          status: Effect.succeed<BootService.BootServiceStatus>({
            supported: true,
            installed: true,
            current: false,
            installedVersion: version,
            installedBaseDir,
            problems: ["restart-pending"],
            unitPath,
            logPath,
          }),
          install: () =>
            Effect.succeed({ program: [runtime.entryPath], baseDir, unitPath, logPath }),
        });
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(BootService, "layer").mockReturnValue(service)),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        const runner = ProcessRunner.ProcessRunner.of({
          run: (input) =>
            input.args?.includes("__service-preflight") === true
              ? unrelatedLsof.run(input).pipe(
                  Effect.map((result) => ({
                    ...result,
                    stdout: JSON.stringify({
                      status: "ready",
                      version,
                      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                    }),
                  })),
                )
              : unrelatedLsof.run(input),
        });

        const output = yield* runUpdate({
          baseDir,
          logsDir: baseDir,
          databasePath: path.join(baseDir, "statev2.sqlite"),
          serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
          requestedVersion: version,
          allowDowngrade: false,
          assumeYes: false,
        }).pipe(
          Effect.andThen(TestConsole.logLines),
          Effect.map((lines) => lines.join("\n")),
          Effect.provide(
            Layer.mergeAll(
              service,
              Layer.succeed(ProcessRunner.ProcessRunner, runner),
              ManagedPolicy.layerTest(),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unexpected release lookup")),
              ),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        );

        assert.include(
          output,
          `Background service still running the version before ${version}. Run \`liverary service restart\` when you are ready to switch it to ${version}.`,
        );
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, { PATH: "" }),
      ),
  );
});

it.layer(NodeServices.layer)("liverary update checks the database before switching", (it) => {
  const preflightOutput = (stdout: string, code = 0) => ({
    stdout,
    stderr: code === 0 ? "" : "Unknown command: __service-preflight",
    code: ChildProcessSpawner.ExitCode(code),
    timedOut: false,
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  });
  const blockedReason =
    "This database has migrations that liverary@0.1.8 does not know: 79_example.";

  it.effect.each([
    {
      name: "installs an older target that accepts this database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "ready", version: "0.1.8", launcherProtocol: 3 }),
      ),
      failure: undefined,
    },
    {
      name: "refuses an older target the database is too new for",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput(
        JSON.stringify({ status: "blocked", version: "0.1.8", reason: blockedReason }),
      ),
      failure: blockedReason,
    },
    {
      // 2.3.1 and earlier look for the service under its old name and would add a second one.
      name: "refuses an older target that cannot manage the renamed service",
      targetVersion: "0.1.8",
      launcherProtocol: undefined,
      installedVersion: "3-beta",
      preflight: preflightOutput(""),
      failure:
        "Liverary CLI 0.1.8 manages the background service under an older name, so it cannot take over this one. Nothing was changed. Run `liverary service uninstall` first, repeat this command, then run `liverary service install`.",
    },
    {
      name: "refuses an older target too old to check the database",
      targetVersion: "0.1.8",
      launcherProtocol: 3,
      preflight: preflightOutput("", 1),
      failure:
        "Liverary CLI 0.1.8 could not confirm it supports this database (its check exited with code 1), so Liverary CLI did not switch to it.",
    },
    {
      // Newer builds keep accepting the current launcher protocol, which may drop 3.
      name: "checks a newer target with the current launcher protocol",
      targetVersion: "99.0.0",
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      preflight: preflightOutput(
        JSON.stringify({
          status: "ready",
          version: "99.0.0",
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }),
      ),
      failure: undefined,
    },
  ])("$name", ({ targetVersion, launcherProtocol, installedVersion, preflight, failure }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-update-" });
      const databasePath = path.join(baseDir, "data", "statev2.sqlite");
      const runtime = pinnedRuntimePaths(path, baseDir, targetVersion, "linux");
      yield* fs.makeDirectory(runtime.versionDir, { recursive: true });
      yield* fs.writeFileString(runtime.entryPath, "");
      yield* fs.writeFileString(runtime.sentinelPath, `${targetVersion}\n`);
      const service =
        installedVersion === undefined
          ? emptyBootServiceLayer({ baseDir, logsDir: baseDir })
          : Layer.mock(BootService.BootService, {
              status: Effect.succeed<BootService.BootServiceStatus>({
                supported: true,
                installed: installedVersion !== undefined,
                current: false,
                ...(installedVersion === undefined
                  ? {}
                  : { installedVersion, installedBaseDir: baseDir }),
                unitPath: path.join(baseDir, "liverary.service"),
                logPath: path.join(baseDir, "boot-service.log"),
              }),
            });

      const preflightArgs: Array<ReadonlyArray<string>> = [];
      const runner = ProcessRunner.ProcessRunner.of({
        run: (input) => {
          if (input.args?.includes("__service-preflight") === true) {
            preflightArgs.push(input.args);
            return Effect.succeed(preflight);
          }
          // A target's --version always answers, whatever its database support.
          return input.args?.includes("--version") === true
            ? Effect.succeed(preflightOutput(`liverary v${targetVersion}\n`))
            : unrelatedLsof.run(input);
        },
      });

      const exit = yield* runUpdate({
        baseDir,
        logsDir: baseDir,
        databasePath,
        serverRuntimeStatePath: path.join(baseDir, "server-runtime.json"),
        requestedVersion: targetVersion,
        allowDowngrade: true,
        assumeYes: true,
      }).pipe(
        Effect.exit,
        Effect.provide(
          Layer.mergeAll(
            service,
            Layer.succeed(ProcessRunner.ProcessRunner, runner),
            ManagedPolicy.layerTest(),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("unexpected release lookup")),
            ),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

      const error = Option.getOrUndefined(Exit.findErrorOption(exit));
      assert.equal(error?.message, failure);
      assert.equal(Exit.isSuccess(exit), failure === undefined);
      assert.deepEqual(
        preflightArgs,
        launcherProtocol === undefined
          ? []
          : [
              [
                "__service-preflight",
                "--database-path",
                databasePath,
                "--launcher-protocol",
                String(launcherProtocol),
              ],
            ],
      );
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: "" }),
    ),
  );
});

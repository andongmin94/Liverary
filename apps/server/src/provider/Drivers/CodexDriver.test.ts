import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSessionId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ModelManifest from "../ModelManifest.ts";
import {
  createProviderVersionAdvisory,
  resolveLatestProviderVersion,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import { CodexDriver } from "./CodexDriver.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-codex-driver-maintenance-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    Layer.mock(CodexAdapterV2.CodexAppServerClientFactory)({
      open: () => Effect.die("Maintenance resolution must not open a Codex session"),
    }),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ResetCreditCoordinator.layerTest),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Disabled Codex must not make an HTTP request")),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(Layer.provideMerge(layerDeps));

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const noAppxPackage = Layer.mock(ChildProcessSpawner.ChildProcessSpawner)({
  string: (command) =>
    command._tag === "StandardCommand" &&
    command.args.some((arg) => typeof arg === "string" && arg.includes("Get-AppxPackage"))
      ? Effect.succeed("")
      : Effect.die("Expected only a Windows package lookup"),
});

const isolatedCliEnvironment = Layer.merge(
  noAppxPackage,
  Layer.succeed(HostProcess.Environment, { PATH: "" }),
);

it.layer(layerTest)("CodexDriver", (it) => {
  it.effect(
    "lists the desktop CLI and separate PATH installs while a custom executable is selected",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const base = yield* fs.makeTempDirectoryScoped();
        const desktop = NodePath.join(base, "OpenAI", "Codex", "bin", "0123456789abcdef");
        const npm = NodePath.join(base, "npm bin");
        for (const [dir, name] of [
          [desktop, "codex.exe"],
          [npm, "codex.CMD"],
        ] as const) {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(NodePath.join(dir, name), "");
        }
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-custom"),
          displayName: "Custom",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: NodePath.join(base, "custom.exe"),
            homePath: NodePath.join(base, "home"),
          },
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(HostProcess.Environment, {
            LOCALAPPDATA: base,
            Path: `${desktop};"${npm}";${npm}`,
            PATHEXT: ".EXE;.CMD",
          }),
          Effect.provide(noAppxPackage),
        );
        const snapshot = yield* instance.snapshot.getSnapshot;
        expect(snapshot.resolvedBinaryPath).toBeUndefined();
        expect(snapshot.detectedExecutables).toEqual([
          { source: "desktop", path: NodePath.join(desktop, "codex.exe") },
          { source: "path", path: NodePath.join(npm, "codex.CMD") },
        ]);
      }),
  );

  const standaloneExecutable = windowsHost ? "codex.EXE" : "codex";

  it.effect.skipIf(!symlinksSupported)(
    "updates a standalone CLI selected from PATH against its shared home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = NodePath.join(tempDir, "codex-home");
        const shadowHome = NodePath.join(tempDir, "codex-shadow");
        const binaryPath = NodePath.join(
          sharedHome,
          "packages",
          "standalone",
          "bin",
          standaloneExecutable,
        );
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "", { mode: 0o755 });

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [{ name: "PATH", value: NodePath.dirname(binaryPath), sensitive: false }],
          config: {
            ...CodexDriver.defaultConfig(),
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          },
        }).pipe(
          Effect.provideService(HostProcess.HomeDirectory, tempDir),
          Effect.provideService(HostProcess.Platform, windowsHost ? "win32" : "linux"),
        );

        expect((yield* instance.snapshot.getSnapshot).resolvedBinaryPath).toBe(binaryPath);
        const capabilities = yield* instance.snapshot.resolveMaintenance();
        expect(capabilities.update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provide(isolatedCliEnvironment)),
  );

  it.effect("points a shadow home's bundled marketplace at the shadow CODEX_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      const sharedHome = NodePath.join(tempDir, "codex home");
      const shadowHome = NodePath.join(tempDir, "codex shadow");
      const launches: Array<
        Parameters<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-shadow"),
        displayName: "Codex test",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          homePath: sharedHome,
          shadowHomePath: shadowHome,
          launchArgs: "-c model_auto_compact_token_limit=250000",
        },
      }).pipe(
        Effect.provideService(
          CodexAdapterV2.CodexAppServerClientFactory,
          CodexAdapterV2.CodexAppServerClientFactory.of({
            open: (launch) =>
              Effect.sync(() => launches.push(launch)).pipe(
                Effect.andThen(Effect.die("The fixture stops after recording the launch")),
              ),
          }),
        ),
      );

      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("shadow-home-thread"),
          providerSessionId: ProviderSessionId.make("shadow-home-session"),
          modelSelection: { instanceId: instance.instanceId, model: "gpt-5.4" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: tempDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);

      expect(launches).toHaveLength(1);
      const settings = launches[0]!.settings;
      expect(settings.homePath).toBe(shadowHome);
      const bundledSource = NodePath.join(
        shadowHome,
        ".tmp",
        "bundled-marketplaces",
        "openai-bundled",
      );
      expect(codexAppServerArgs(settings.launchArgs)).toEqual([
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        `marketplaces.openai-bundled.source=${JSON.stringify(bundledSource)}`,
        "-c",
        "model_auto_compact_token_limit=250000",
      ]);
    }).pipe(Effect.provide(isolatedCliEnvironment), Effect.scoped),
  );

  it.effect("runs the standalone updater against the home that holds a shared install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      // One standalone install, linked onto PATH and used by two account homes.
      // `İ` gets longer when lowercased, so the home must not be sliced from a
      // lowercased copy of the path.
      const installHome = NodePath.join(tempDir, "codex-İnstall");
      const realBinaryPath = NodePath.join(
        installHome,
        "packages",
        "standalone",
        "releases",
        windowsHost ? "0.162.1-x86_64-pc-windows-msvc" : "0.162.1-x86_64-unknown-linux-musl",
        "bin",
        standaloneExecutable,
      );
      const binaryPath = NodePath.join(tempDir, "bin", standaloneExecutable);
      yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
      yield* fs.writeFileString(realBinaryPath, "", { mode: 0o755 });
      if (windowsHost) {
        NodeFS.symlinkSync(
          NodePath.dirname(realBinaryPath),
          NodePath.dirname(binaryPath),
          "junction",
        );
      } else {
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.symlink(realBinaryPath, binaryPath);
      }

      const updates = yield* Effect.forEach(["codex-p", "codex-vm"], (account) =>
        Effect.gen(function* () {
          const homePath = NodePath.join(tempDir, `home-${account}`);
          yield* fs.makeDirectory(homePath, { recursive: true });
          const instance = yield* CodexDriver.create({
            instanceId: ProviderInstanceId.make(account),
            displayName: account,
            enabled: false,
            environment: [],
            config: { ...CodexDriver.defaultConfig(), binaryPath, homePath },
          });
          return (yield* instance.snapshot.resolveMaintenance()).update;
        }),
      );

      for (const update of updates) {
        expect(update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: installHome },
        });
      }
    }).pipe(Effect.provide(isolatedCliEnvironment)),
  );

  it.effect("derives the standalone update home from either command path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-update-home-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const linkedInstallHome = NodePath.join(tempDir, "install");
      const fixtures = [
        { binary: standaloneExecutable, realPath: "/packages/standalone/bin/codex", home: "/" },
        {
          binary: standaloneExecutable,
          realPath: "C:\\Packages\\Standalone\\bin\\codex.exe",
          home: "C:\\",
        },
        // The standalone tree itself is a symlink, so only the resolved path names its home.
        {
          binary: NodePath.join("install", "packages", "standalone", "bin", standaloneExecutable),
          realPath: "/disk/codex/releases/0.163.0/bin/codex",
          home: linkedInstallHome,
        },
      ];

      for (const fixture of fixtures) {
        const binaryPath = NodePath.join(tempDir, fixture.binary);
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "", { mode: 0o755 });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-update-home"),
          displayName: "Codex update home",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: tempDir },
        }).pipe(
          // Virtualize only the executable target: these trees do not belong to this test.
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            realPath: (path) =>
              path === binaryPath ? Effect.succeed(fixture.realPath) : fs.realPath(path),
          }),
        );
        expect((yield* instance.snapshot.resolveMaintenance()).update?.env).toEqual({
          CODEX_HOME: fixture.home,
        });
      }
    }).pipe(Effect.provide(isolatedCliEnvironment)),
  );

  // regression: #23937 `codex update` installs the native channel's release, which can lag npm.
  it.effect("does not advertise npm's latest Codex to a standalone install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = NodePath.join(tempDir, "codex-home");
      const binaryPath = NodePath.join(
        home,
        "packages",
        "standalone",
        "current",
        "bin",
        standaloneExecutable,
      );
      yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
      yield* fs.writeFileString(binaryPath, "", { mode: 0o755 });
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-standalone-latest"),
        displayName: "Codex standalone",
        enabled: false,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), binaryPath, homePath: home },
      }).pipe(
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                request.url === "https://releases.openai.com/codex/channels/latest"
                  ? Response.json({ tag_name: "rust-v0.163.0", assets: [] })
                  : new Response(null, { status: 404 }),
              ),
            ),
          ),
        ),
      );
      const capabilities = yield* instance.snapshot.resolveMaintenance();
      expect(capabilities.update?.lockKey).toBe("codex-native");

      const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
        Effect.provideServiceEffect(
          ProviderLatestVersions.ProviderLatestVersions,
          ProviderLatestVersions.make([["@openai/codex", "0.164.0"]]),
        ),
      );
      expect(latestVersion).toBe("0.163.0");
      expect(
        createProviderVersionAdvisory({
          driver: CodexDriver.driverKind,
          currentVersion: "0.163.0",
          latestVersion,
          maintenanceCapabilities: capabilities,
        }).status,
      ).not.toBe("behind_latest");
    }).pipe(Effect.provide(isolatedCliEnvironment)),
  );

  it.effect("preserves each instance's CODEX_HOME and prepares new direct homes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-driver-" });
      for (const [index, [account, homeMode]] of (
        [
          ["work", undefined],
          ["personal", "direct"],
          ["work ", undefined],
        ] as const
      ).entries()) {
        const codexHome = NodePath.join(tempDir, account);
        const environmentHome = homeMode ? NodePath.join(tempDir, "ignored-env") : codexHome;
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make(`account-${index}`),
          displayName: account,
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: environmentHome, sensitive: false }],
          config: {
            ...CodexDriver.defaultConfig(),
            ...(homeMode ? { homePath: codexHome, homeMode } : {}),
          },
        });
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
        expect(yield* fs.exists(codexHome)).toBe(homeMode === "direct");
        if (homeMode) expect(yield* fs.exists(environmentHome)).toBe(false);
      }
    }).pipe(Effect.provide(noAppxPackage)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "shares state from the environment CODEX_HOME in a shadow home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const codexHome = NodePath.join(tempDir, "custom-codex");
        const shadowHome = NodePath.join(tempDir, "shadow");
        yield* fs.makeDirectory(codexHome, { recursive: true });
        yield* fs.writeFileString(NodePath.join(codexHome, "config.toml"), 'model = "custom"\n');
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("env-shadow"),
          displayName: "env-shadow",
          enabled: false,
          environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
          config: { ...CodexDriver.defaultConfig(), shadowHomePath: shadowHome },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, NodePath.join(tempDir, "user")));
        expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
        yield* fs.writeFileString(NodePath.join(codexHome, "config.toml"), 'model = "updated"\n');
        expect(yield* fs.readFileString(NodePath.join(shadowHome, "config.toml"))).toBe(
          'model = "updated"\n',
        );
        yield* fs.writeFileString(NodePath.join(shadowHome, "sessions", "turn.jsonl"), "{}\n");
        expect(yield* fs.readFileString(NodePath.join(codexHome, "sessions", "turn.jsonl"))).toBe(
          "{}\n",
        );
      }).pipe(Effect.provide(noAppxPackage)),
  );

  it.effect.each([
    {
      name: "leaves mise npm-backend installations manual-only",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "leaves mise tool aliases backed by npm manual-only",
      installSegments: ["mise", "installs", "codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "keeps npm updates for globals in a mise Node installation",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    {
      name: "keeps npm updates for ordinary global installations",
      installSegments: ["npm-global"],
      npmOwned: true,
    },
  ])("$name", (fixture) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-codex-installer-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const installPath = NodePath.join(tempDir, ...fixture.installSegments);
      const packageDir = NodePath.join(
        installPath,
        ...(windowsHost ? [] : ["lib"]),
        "node_modules",
        "@openai",
        "codex",
      );
      const realBinaryPath = NodePath.join(packageDir, "bin", "codex.js");
      const binaryPath = windowsHost
        ? NodePath.join(installPath, "codex.cmd")
        : NodePath.join(tempDir, "bin", "codex");
      yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
      yield* fs.writeFileString(realBinaryPath, "#!/usr/bin/env node\n");
      if (windowsHost) {
        yield* fs.writeFileString(
          NodePath.join(packageDir, "package.json"),
          '{"name":"@openai/codex"}',
        );
        yield* fs.writeFileString(
          binaryPath,
          '@node "%~dp0node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
        );
      } else {
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.chmod(realBinaryPath, 0o755);
        yield* fs.symlink(realBinaryPath, binaryPath);
      }

      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-installer"),
        displayName: "Codex installer test",
        enabled: false,
        environment: [],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath,
          homePath: NodePath.join(tempDir, "codex-home"),
        },
      });

      const capabilities = yield* instance.snapshot.resolveMaintenance();
      if (fixture.npmOwned) {
        expect(capabilities.update).toMatchObject({
          executable: "npm",
          args: [
            "install",
            "-g",
            "--prefix",
            installPath,
            "--allow-scripts=@openai/codex",
            "@openai/codex@latest",
          ],
        });
      } else {
        expect(capabilities.installPath).toBe(windowsHost ? binaryPath : realBinaryPath);
        expect(capabilities.update).toBeNull();
      }
    }).pipe(Effect.provide(isolatedCliEnvironment)),
  );

  it.effect.each([
    {
      name: "conventional shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "custom data directory",
      dataRoot: "custom-tool-data",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "renamed configured command",
      dataRoot: "mise",
      commandName: "custom-codex",
      version: "0.153.4",
      nodeFirst: false,
    },
    {
      name: "outdated provider",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.3",
      nodeFirst: false,
    },
    {
      name: "npm before shim",
      dataRoot: "mise",
      commandName: "codex",
      version: "0.153.4",
      nodeFirst: true,
    },
  ])(
    "does not mistake Homebrew mise for Codex's installer: $name",
    (fixture) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-codex-mise-shim-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const brewPrefix = NodePath.join(tempDir, "homebrew");
        const brewPath = NodePath.join(brewPrefix, "bin", "brew");
        const misePath = NodePath.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
        const shimDir = NodePath.join(tempDir, fixture.dataRoot, "shims");
        const npmPrefix = NodePath.join(tempDir, "mise", "installs", "node", "24.13.0");
        const npmBin = NodePath.join(npmPrefix, "bin");
        const npmPath = NodePath.join(npmBin, "npm");
        const npmEntry = NodePath.join(
          npmPrefix,
          "lib",
          "node_modules",
          "@openai",
          "codex",
          "bin",
          "codex.js",
        );
        for (const file of [brewPath, misePath, npmPath, npmEntry]) {
          yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
          yield* fs.writeFileString(file, "#!/bin/sh\n");
          yield* fs.chmod(file, 0o755);
        }
        yield* fs.makeDirectory(shimDir, { recursive: true });
        yield* fs.makeDirectory(npmBin, { recursive: true });
        yield* fs.symlink(misePath, NodePath.join(shimDir, fixture.commandName));
        yield* fs.symlink(npmEntry, NodePath.join(npmBin, fixture.commandName));
        const lookupPath = [
          ...(fixture.nodeFirst ? [npmBin, shimDir] : [shimDir, npmBin]),
          NodePath.dirname(brewPath),
        ].join(NodePath.delimiter);
        const probes: Array<ReadonlyArray<string>> = [];
        const metadataSpawner = ChildProcessSpawner.make((command) => {
          const isNpmOutdated =
            ChildProcess.isStandardCommand(command) &&
            command.command === npmPath &&
            command.args[0] === "outdated";
          if (
            !ChildProcess.isStandardCommand(command) ||
            (command.command !== brewPath && !isNpmOutdated)
          ) {
            return Effect.die("Provider resolution must not execute a provider or updater");
          }
          if (!isNpmOutdated) probes.push(command.args.map(String));
          const stdout = isNpmOutdated
            ? JSON.stringify({ "@openai/codex": { latest: "0.153.4" } })
            : command.args[0] === "--prefix"
              ? brewPrefix
              : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.encodeText(Stream.make(stdout)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-mise-shim"),
          displayName: "Codex shim test",
          enabled: false,
          environment: [{ name: "PATH", value: lookupPath, sensitive: false }],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath: fixture.commandName,
            homePath: NodePath.join(tempDir, "codex-home"),
          },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));
        const capabilities = yield* instance.snapshot
          .resolveMaintenance()
          .pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
        const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
          Effect.provideServiceEffect(
            ProviderLatestVersions.ProviderLatestVersions,
            ProviderLatestVersions.make([["@openai/codex", "0.153.4"]]),
          ),
        );
        expect(probes).toEqual([]);
        expect(latestVersion).toBe("0.153.4");
        expect(
          createProviderVersionAdvisory({
            driver: CodexDriver.driverKind,
            currentVersion: fixture.version,
            latestVersion,
            maintenanceCapabilities: capabilities,
          }),
        ).toMatchObject({
          status: fixture.version === "0.153.4" ? "current" : "behind_latest",
          currentVersion: fixture.version,
          latestVersion: "0.153.4",
          canUpdate: fixture.nodeFirst,
        });
        if (fixture.nodeFirst) {
          expect(capabilities.update).toMatchObject({
            executable: "npm",
            args: expect.arrayContaining([
              "--prefix",
              yield* fs.realPath(npmPrefix),
              "@openai/codex@latest",
            ]),
          });
        } else {
          expect(capabilities.update).toBeNull();
        }
      }),
    { skip: windowsHost },
  );

  it.effect("probes again when auth.json in the Codex home changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-auth-watch-" });
      const watchedPath = yield* Deferred.make<string>();
      const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const probes = yield* Queue.unbounded<void>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-auth-watch"),
        displayName: "Codex auth watch",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        // OS watchers can miss events written right after they start, so the test supplies them.
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          watch: (path) =>
            Stream.unwrap(
              Deferred.succeed(watchedPath, path).pipe(Effect.as(Stream.fromQueue(homeEvents))),
            ),
        }),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
              ? Queue.offer(probes, undefined)
              : Effect.void
            ).pipe(
              Effect.andThen(
                PlatformError.badArgument({
                  module: "ChildProcessSpawner",
                  method: "spawn",
                  description: "The fixture has no Codex executable",
                }),
              ),
            ),
          ),
        ),
      );
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* Queue.take(probes);

      yield* Queue.offer(homeEvents, { _tag: "Update", path: "auth.json" });
      yield* TestClock.adjust("250 millis");

      yield* Queue.take(probes);
    }),
  );
});

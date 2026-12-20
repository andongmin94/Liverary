import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { resolveProviderExecutables } from "./providerExecutables.ts";

it.live.each([
  {
    command: "claude",
    desktop: "2.1.330 (Claude Code)",
    terminal: "2.1.332 (Claude Code)",
    winner: "path",
  },
  {
    command: "codex",
    desktop: "codex-cli 0.171.0-alpha.9",
    terminal: "codex-cli 0.171.0-alpha.13.2",
    winner: "path",
  },
  {
    command: "codex",
    desktop: "codex-cli 0.171.0",
    terminal: "codex-cli 0.171.0-alpha.13.2",
    winner: "desktop",
  },
  { command: "grok", desktop: undefined, terminal: "1.0.0", later: "2.0.0", winner: "later" },
  {
    command: "pi",
    desktop: undefined,
    terminal: "1.0.0",
    later: "1.3.0",
    sameDirOnWindows: true,
    winner: "later",
  },
  { command: "codex", desktop: "1.0.0", terminal: "unknown", later: "1.1.0", winner: "later" },
  { command: "claude", desktop: "2.1.332", terminal: "2.1.332", winner: "desktop" },
  { command: "claude", desktop: "unknown", terminal: "2.1.332", winner: "path" },
  { command: "codex", desktop: "codex-cli 0.170.0", terminal: "error", winner: "desktop" },
] as const)("compares $command --version from Desktop ($desktop) and PATH ($terminal)", (fixture) =>
  Effect.gen(function* () {
    const { command, desktop, terminal, winner } = fixture;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const windows = (yield* HostProcess.Platform) === "win32";
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "provider cli " });
    const writeCli = (directory: string, output: string, extension = ".CMD") =>
      Effect.gen(function* () {
        const folder = path.join(root, directory);
        yield* fs.makeDirectory(folder, { recursive: true });
        const binary = path.join(folder, windows ? command + extension : command);
        const version = output === "error" ? "99.0.0" : output;
        const code = output === "error" ? 1 : 0;
        const script = windows
          ? [
              "@echo off",
              'if not "%~1"=="--version" exit /b 2',
              `echo ${version}`,
              `exit /b ${code}`,
            ].join("\r\n")
          : [
              "#!/bin/sh",
              '[ "$1" = "--version" ] || exit 2',
              `echo "${version}"`,
              `exit ${code}`,
            ].join("\n");
        yield* fs.writeFileString(binary, script, { mode: 0o755 });
        return binary;
      });
    const bundled = desktop ? yield* writeCli("desktop", desktop) : undefined;
    const onPath = yield* writeCli("terminal", terminal);
    const sameDir = windows && "sameDirOnWindows" in fixture;
    const shadowed = yield* writeCli(
      sameDir ? "terminal" : "shadowed",
      "later" in fixture ? fixture.later : "0.0.1",
      sameDir ? ".BAT" : ".CMD",
    );
    const env = {
      ...process.env,
      PATHEXT: ".CMD;.BAT;.EXE",
      PATH: [path.dirname(onPath), path.dirname(shadowed)].join(windows ? ";" : ":"),
    };
    const { resolvedBinaryPath, detectedExecutables, desktopManaged } =
      yield* resolveProviderExecutables({
        command,
        configuredPath: command,
        desktopPaths: [bundled],
        env,
        enabled: true,
        cwd: root,
      });
    const expected = winner === "later" ? shadowed : winner === "path" ? onPath : bundled;
    expect(resolvedBinaryPath).toBe(expected);
    expect(desktopManaged).toBe(winner === "desktop");
    expect(detectedExecutables.map((entry) => entry.path)).toEqual(
      bundled ? [bundled, onPath, shadowed] : [onPath, shadowed],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

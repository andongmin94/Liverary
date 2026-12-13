// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the filesystem boundary.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { cli } from "../binCli.ts";

vi.mock("node:fs", { spy: true });

// Windows chmod cannot force these directory or file permission failures.

const runCli = (
  args: ReadonlyArray<string>,
  updateFileSystem: (fileSystem: FileSystem.FileSystem) => FileSystem.FileSystem = (value) => value,
) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.updateService(FileSystem.FileSystem, updateFileSystem),
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  );

const runCliIn = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = process.cwd();
      process.chdir(cwd);
      return previous;
    }),
    () => runCli(args),
    (previous) => Effect.sync(() => process.chdir(previous)),
  );

const makeBaseDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "liverary-theme-cli-"));

const settingsPathFor = (baseDir: string) => NodePath.join(baseDir, "data", "settings.json");

const NIGHTFALL_THEME_JSON = `${JSON.stringify({
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
})}\n`;
const JUNK_THEME_JSON = `${JSON.stringify({ name: "Junk" })}\n`;

const readSettings = (baseDir: string): Record<string, unknown> => {
  const raw = NodeFS.readFileSync(settingsPathFor(baseDir), "utf8");
  return JSON.parse(raw) as Record<string, unknown>;
};

const writeSettings = (baseDir: string, settings: Record<string, unknown>) => {
  NodeFS.mkdirSync(NodePath.dirname(settingsPathFor(baseDir)), { recursive: true });
  NodeFS.writeFileSync(settingsPathFor(baseDir), `${JSON.stringify(settings, null, 2)}\n`);
};

describe("liverary theme", () => {
  it.effect("preserves settings it does not recognise", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      writeSettings(baseDir, {
        enableProviderUpdateChecks: false,
        somethingFromANewerBuild: { nested: true },
      });

      yield* runCli(["theme", "set", "ocean", "--base-dir", baseDir]);

      const settings = readSettings(baseDir);
      assert.equal(settings.defaultTheme, "ocean");
      assert.equal(settings.enableProviderUpdateChecks, false);
      assert.deepEqual(settings.somethingFromANewerBuild, { nested: true });
    }),
  );

  it.effect.each([{ extension: "json", relativePath: null }])(
    "publishes a .$extension theme file under its filename and sets it",
    ({ extension, relativePath }) =>
      Effect.gen(function* () {
        const baseDir = makeBaseDir();
        const themeFile = NodePath.join(baseDir, `nightfall.${extension}`);
        NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

        yield* runCliIn(baseDir, [
          "theme",
          "set",
          relativePath ?? themeFile,
          "--base-dir",
          baseDir,
        ]);

        const published = NodePath.join(baseDir, "data", "themes", "nightfall.json");
        assert.equal(NodeFS.readFileSync(published, "utf8"), NIGHTFALL_THEME_JSON);
        assert.equal(readSettings(baseDir).defaultTheme, "nightfall");
        const residue = NodeFS.readdirSync(NodePath.dirname(published)).filter(
          (entry) => !entry.endsWith(".json"),
        );
        assert.deepEqual(residue, []);
      }),
  );

  it.effect("rejects a file that is not a theme and sets nothing", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      const themeFile = NodePath.join(baseDir, "junk.json");
      NodeFS.writeFileSync(themeFile, JUNK_THEME_JSON);

      const failure = yield* runCli(["theme", "set", themeFile, "--base-dir", baseDir]).pipe(
        Effect.flip,
      );

      assert.include(String(failure), "not a valid theme file");
      assert.equal(NodeFS.existsSync(NodePath.join(baseDir, "data", "themes")), false);
      assert.equal(NodeFS.existsSync(settingsPathFor(baseDir)), false);
    }),
  );

  it.effect("restores the previous theme when a re-publish fails to set", () =>
    Effect.gen(function* () {
      const baseDir = makeBaseDir();
      writeSettings(baseDir, {});
      const dataDir = NodePath.dirname(settingsPathFor(baseDir));
      const themesDir = NodePath.join(dataDir, "themes");
      NodeFS.mkdirSync(themesDir, { recursive: true });
      const publishedPath = NodePath.join(themesDir, "nightfall.json");
      const previous =
        '{ "name": "Old Nightfall", "appearance": "dark", "canvas": "#000000", "accent": "#ffffff" }\n';
      NodeFS.writeFileSync(publishedPath, previous);
      const themeFile = NodePath.join(baseDir, "nightfall.json");
      NodeFS.writeFileSync(themeFile, NIGHTFALL_THEME_JSON);

      // Inject the filesystem boundary failure so this also exercises rollback as root or on Windows.
      const failure = yield* runCli(
        ["theme", "set", themeFile, "--base-dir", baseDir],
        (fileSystem) => ({
          ...fileSystem,
          makeTempDirectory: (options) =>
            options?.directory === dataDir
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "makeTempDirectory",
                    pathOrDescriptor: dataDir,
                  }),
                )
              : fileSystem.makeTempDirectory(options),
        }),
      ).pipe(Effect.flip);
      assert.include(String(failure), "Could not write");
      assert.equal(NodeFS.readFileSync(publishedPath, "utf8"), previous);
      assert.deepEqual(readSettings(baseDir), {});
    }),
  );
});

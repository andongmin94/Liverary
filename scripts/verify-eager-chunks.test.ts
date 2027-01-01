import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  MissingManifestEntryError,
  eagerChunkFiles,
  checkStartupBytes,
} from "../apps/web/scripts/verify-eager-chunks.ts";

it.effect("counts static imports and their CSS once, excluding lazy chunks", () =>
  Effect.gen(function* () {
    const manifest = {
      "src/main.tsx": {
        file: "main.js",
        imports: ["shared", "view"],
        dynamicImports: ["lazy"],
        css: ["base.css"],
      },
      shared: { file: "shared.js", imports: ["src/main.tsx"], css: ["base.css"] },
      view: { file: "view.js", imports: ["shared"], css: ["view.css"] },
      lazy: { file: "lazy.js", css: ["lazy.css"] },
      ko: { file: "assets/messages-ko-test.json" },
      other: { file: "assets/not-initial.json" },
    };
    const result = yield* eagerChunkFiles(manifest);
    assert.deepStrictEqual(result, {
      files: ["main.js", "shared.js", "view.js"],
      styles: ["base.css", "view.css"],
      documents: ["index.html", "assets/messages-ko-test.json"],
    });
    const threadManifest = {
      ...manifest,
      "src/browser/HostedBrowserWebview.tsx": { file: "webview.js" },
      "src/components/chat/MermaidDiagram.tsx": { file: "diagram.js" },
      "src/components/chat/readAloudPlayer.ts": { file: "player.js", imports: ["speech"] },
      speech: { name: "speech-playback", file: "speech.js" },
      "src/components/files/AttachmentFilePreview.tsx": { file: "attachment.js" },
      "src/components/chat/ThreadDetailsPrRows.tsx": { file: "pr.js" },
      shell: { name: "shell-scripts", file: "parser.js" },
      palette: { name: "palette-search", file: "search.js" },
      list: { name: "pr-list", file: "list.js" },
      "src/routes/_chat.tsx?tsr-split=component": { file: "chat.js", imports: ["shared"] },
      "src/components/WorkspaceShell.tsx": { file: "workspace.js", imports: ["shared"] },
      "src/components/ThreadRouteView.tsx": {
        file: "thread.js",
        imports: ["view"],
        css: ["view.css", "thread.css"],
      },
    };
    const thread = yield* eagerChunkFiles(threadManifest, "thread");
    assert.deepStrictEqual(thread.files, [
      "chat.js",
      "main.js",
      "shared.js",
      "thread.js",
      "view.js",
      "workspace.js",
    ]);
    assert.deepStrictEqual(thread.styles, ["base.css", "thread.css", "view.css"]);
    const extra = Array.from({ length: 100 }, (_, index) => `piece-${index}.js`);
    const fragmented = {
      ...threadManifest,
      ...Object.fromEntries(extra.map((file) => [file, { file }])),
      view: { file: "view.js", imports: extra },
    };
    assert.match(
      String(yield* eagerChunkFiles(fragmented, "thread").pipe(Effect.flip)),
      /thread startup chunk budget/i,
    );
    for (const lazy of [
      "src/browser/HostedBrowserWebview.tsx",
      "src/components/chat/MermaidDiagram.tsx",
      "src/components/chat/readAloudPlayer.ts",
      "speech",
      "src/components/files/AttachmentFilePreview.tsx",
      "src/components/chat/ThreadDetailsPrRows.tsx",
      "shell",
      "palette",
      "list",
    ]) {
      const eager = { ...threadManifest, view: { file: "view.js", imports: [lazy] } };
      const error = yield* eagerChunkFiles(eager, "thread").pipe(Effect.flip);
      assert.match(String(error), /loaded on demand/);
    }
    const missing = yield* eagerChunkFiles({ "src/main.tsx": manifest["src/main.tsx"] }).pipe(
      Effect.flip,
    );
    assert.instanceOf(missing, MissingManifestEntryError);
    for (const file of ["assets/other.json", "assets/messages-ko-second.json"]) {
      const bad = file.includes("second")
        ? { ...manifest, extra: { file } }
        : { ...manifest, ko: { file } };
      assert.match(
        String(yield* eagerChunkFiles(bad).pipe(Effect.flip)),
        /one Korean startup catalog/,
      );
    }
  }),
);

it.effect("checks both byte limits independently and sums individually gzipped responses", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dist = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(dist, "main.js"), "abc");
    yield* fs.writeFileString(path.join(dist, "base.css"), "{}");
    const check = (raw: number, gzip: number) =>
      checkStartupBytes(dist, ["main.js", "base.css"], { raw, gzip });
    assert.deepStrictEqual(yield* check(5, 45), { raw: 5, gzip: 45 });
    assert.match(String(yield* check(4, 45).pipe(Effect.flip)), /raw/);
    assert.match(String(yield* check(5, 44).pipe(Effect.flip)), /gzip/);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

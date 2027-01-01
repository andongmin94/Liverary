#!/usr/bin/env node
// Fails when the app's startup chunk graph grows past a budget. Every page downloads these chunks
// before it renders, and Rolldown can silently scatter the main bundle into many of them.
import * as NodeZlib from "node:zlib";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";

// 20 on 2026-12-13; a stray import() once made it 30. Raise it only for a split you meant.
const maxEagerChunks = 24;
// Allow about 6% over the measured 4.12 MB raw / 1.22 MB gzip JS and CSS graph.
const startupBudget = { raw: 4_350_000, gzip: 1_300_000 };
// The initial document and the Korean catalog are fetched outside the static import graph.
const documentBudget = { raw: 850_000, gzip: 285_000 };
// Electron preloads these three views when reopening a thread (see src/main.tsx).
// Include the startup graph once so moving code between entries cannot bypass the limit.
const threadBudget = { raw: 9_270_000, gzip: 3_045_000 };
const maxThreadChunks = 100;
export const threadStartupEntries = [
  "src/routes/_chat.tsx?tsr-split=component",
  "src/components/WorkspaceShell.tsx",
  "src/components/ThreadRouteView.tsx",
];

const Manifest = Schema.Record(
  Schema.String,
  Schema.Struct({
    file: Schema.String,
    name: Schema.optionalKey(Schema.String),
    css: Schema.optional(Schema.Array(Schema.String)),
    imports: Schema.optional(Schema.Array(Schema.String)),
  }),
);
type Manifest = typeof Manifest.Type;
const decodeManifest = Schema.decodeEffect(Schema.fromJsonString(Manifest));

export class ManifestReadError extends Schema.TaggedError<ManifestReadError>()(
  "ManifestReadError",
  { manifestPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `No build manifest at ${this.manifestPath}. Run the web build first.`;
  }
}

export class MissingManifestEntryError extends Schema.TaggedError<MissingManifestEntryError>()(
  "MissingManifestEntryError",
  { entryKey: Schema.String },
) {
  override get message(): string {
    return `The build manifest has no entry for ${this.entryKey}.`;
  }
}

export class EagerChunkBudgetError extends Schema.TaggedError<EagerChunkBudgetError>()(
  "EagerChunkBudgetError",
  { files: Schema.Array(Schema.String), budget: Schema.Number },
) {
  override get message(): string {
    return [
      `The app loads ${this.files.length} chunks at startup, over the budget of ${this.budget}:`,
      ...this.files.map((file) => `  ${file}`),
      "",
      "A common cause is an import() in a module that a second entry (epub-preview.html) also",
      "bundles: Rolldown then moves the main bundle's modules into shared chunks. Compare these",
      "chunks with main's build and move the import() into code only the main app reaches.",
    ].join("\n");
  }
}

export const eagerChunkFiles = Effect.fn("verifyEagerChunks.eagerChunkFiles")(function* (
  manifest: Manifest,
  route: "main" | "thread" = "main",
) {
  const eager = new Set<string>();
  const files = new Set<string>();
  const styles = new Set<string>();
  const pending = ["src/main.tsx"];
  if (route === "thread") pending.push(...threadStartupEntries);
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    if (eager.has(key)) continue;
    const chunk = manifest[key];
    if (chunk === undefined) {
      return yield* new MissingManifestEntryError({ entryKey: key });
    }
    eager.add(key);
    files.add(chunk.file);
    for (const css of chunk.css ?? []) styles.add(css);
    pending.push(...(chunk.imports ?? []));
  }
  if (route === "thread") {
    if (files.size > maxThreadChunks) {
      return yield* Effect.fail(
        `Exceeded the thread startup chunk budget (${files.size}/${maxThreadChunks} including main).`,
      );
    }
    const deferred = {
      "Desktop webview": manifest["src/browser/HostedBrowserWebview.tsx"],
      "Read aloud": manifest["src/components/chat/readAloudPlayer.ts"],
      "Speech playback": Object.values(manifest).find((chunk) => chunk.name === "speech-playback"),
      "Mermaid diagram": manifest["src/components/chat/MermaidDiagram.tsx"],
      "Attachment preview": manifest["src/components/files/AttachmentFilePreview.tsx"],
      "Pull request details": manifest["src/components/chat/ThreadDetailsPrRows.tsx"],
      "Command palette search": Object.values(manifest).find(
        (chunk) => chunk.name === "palette-search",
      ),
      "Pull request list": Object.values(manifest).find((chunk) => chunk.name === "pr-list"),
      "Shell script parser": Object.values(manifest).find(
        (chunk) => chunk.name === "shell-scripts",
      ),
    };
    for (const [name, chunk] of Object.entries(deferred)) {
      if (!chunk || files.has(chunk.file)) {
        return yield* Effect.fail(
          `${name} must be loaded on demand outside the thread startup graph.`,
        );
      }
    }
  }
  const catalogs = [
    ...new Set(
      Object.values(manifest)
        .map((chunk) => chunk.file)
        .filter((file) => /(?:^|\/)messages-ko-[^/]+\.json$/.test(file)),
    ),
  ];
  if (catalogs.length !== 1)
    return yield* Effect.fail(`Expected one Korean startup catalog, found ${catalogs.length}.`);
  return {
    files: [...files].toSorted(),
    styles: [...styles].toSorted(),
    documents: ["index.html", ...catalogs],
  };
});

export const checkStartupBytes = Effect.fn("verifyEagerChunks.checkStartupBytes")(function* (
  dist: string,
  files: readonly string[],
  budget = startupBudget,
  label = "Startup JS and CSS",
  initial = { raw: 0, gzip: 0 },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let { raw, gzip } = initial;
  for (const file of files) {
    const bytes = yield* fs.readFile(path.join(dist, file));
    raw += bytes.byteLength;
    gzip += NodeZlib.gzipSync(bytes).byteLength;
  }
  if (raw > budget.raw || gzip > budget.gzip) {
    return yield* Effect.fail(
      `${label} exceed the byte budget (raw ${raw}/${budget.raw}, gzip ${gzip}/${budget.gzip}).`,
    );
  }
  return { raw, gzip };
});

export const verifyEagerChunks = Effect.fn("verifyEagerChunks")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dist = yield* path.fromFileUrl(new URL("../dist/", import.meta.url));
  const manifestPath = path.join(dist, ".vite", "manifest.json");
  const raw = yield* fs
    .readFileString(manifestPath)
    .pipe(Effect.mapError((cause) => new ManifestReadError({ manifestPath, cause })));
  const manifest = yield* decodeManifest(raw);
  const { files, styles, documents } = yield* eagerChunkFiles(manifest);
  const picker = Object.values(manifest).find((chunk) => chunk.name === "picker-icons");
  if (!picker || files.includes(picker.file)) {
    return yield* Effect.fail(
      "Keep the full icon picker catalog in its own lazy chunk. Check ui-icons minShareCount.",
    );
  }
  yield* Console.log(`The app loads ${files.length} chunks at startup (budget ${maxEagerChunks}).`);
  if (files.length > maxEagerChunks) {
    return yield* new EagerChunkBudgetError({ files, budget: maxEagerChunks });
  }
  const shell = yield* checkStartupBytes(
    dist,
    documents,
    documentBudget,
    "Startup HTML and Korean catalog",
  );
  const base = new Set([...files, ...styles]);
  const { raw: rawBytes, gzip } = yield* checkStartupBytes(dist, [...base]);
  const thread = yield* eagerChunkFiles(manifest, "thread");
  yield* Console.log(
    `Thread startup loads ${thread.files.length} JS chunks including main (budget ${maxThreadChunks}).`,
  );
  const extra = [...new Set([...thread.files, ...thread.styles])].filter((file) => !base.has(file));
  const total = yield* checkStartupBytes(dist, extra, threadBudget, "Thread startup JS and CSS", {
    raw: rawBytes,
    gzip,
  });
  yield* Console.log(
    `Thread startup JS and CSS in bytes including main (raw ${total.raw}/${threadBudget.raw}, gzip ${total.gzip}/${threadBudget.gzip}).`,
  );
  yield* Console.log(
    `Startup JS and CSS in bytes (raw ${rawBytes}/${startupBudget.raw}, gzip ${gzip}/${startupBudget.gzip}).`,
  );
  yield* Console.log(
    `Startup HTML and Korean catalog in bytes (raw ${shell.raw}/${documentBudget.raw}, gzip ${shell.gzip}/${documentBudget.gzip}). Total startup bytes (raw ${rawBytes + shell.raw}, gzip ${gzip + shell.gzip}).`,
  );
});

const command = Command.make("verify-eager-chunks", {}, () => verifyEagerChunks());

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}

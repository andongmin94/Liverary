// oxlint-disable effecttsgo/node-builtin-import -- Vite emits build assets directly from local package files.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Plugin } from "vite-plus";

// The speech engine also ships a ko.json. Preload only the UI catalog.
const UI_CATALOG = "messages-ko.json";

// The initial Korean catalog and lazy TextMate grammars are data. Keep them out of the
// JS parser and let the browser cache the same grammar for the UI and diff worker.
export function jsonDataPlugin(): Plugin {
  return {
    name: "liverary:json-data",
    apply: "build",
    enforce: "post",
    transform: {
      filter: {
        id: /[/\\](?:web[/\\]src[/\\]i18n[/\\]translations[/\\]ko\.json|@shikijs[/\\]langs[/\\]dist[/\\](?:cpp(?:-macro)?|emacs-lisp)\.mjs)$/,
      },
      handler(code, id) {
        const catalog = id.endsWith(".json");
        // Shiki freezes a single JSON.parse result. Keep the imports and language array intact.
        const grammar = catalog ? undefined : /JSON\.parse\((".*")\)/.exec(code);
        if (!catalog && !grammar) return;
        const ref = this.emitFile({
          type: "asset",
          name: catalog ? UI_CATALOG : NodePath.basename(id).replace(/\.mjs$/, ".json"),
          source: grammar
            ? (JSON.parse(grammar[1]!) as string)
            : JSON.stringify(JSON.parse(NodeFS.readFileSync(id, "utf8"))),
        });
        const load = `await (await fetch(import.meta.ROLLUP_FILE_URL_${ref})).json()`;
        return {
          code: grammar ? code.replace(grammar[0], load) : `export default ${load};`,
          map: null,
        };
      },
    },
    // Start the locale request with the entry, before the browser discovers the JS imports.
    transformIndexHtml(_, { bundle }) {
      const locale = Object.values(bundle ?? {}).find(
        (file) => file.type === "asset" && file.names.includes(UI_CATALOG),
      );
      if (locale)
        return [
          {
            tag: "link",
            attrs: {
              rel: "preload",
              as: "fetch",
              href: "/" + locale.fileName,
              crossorigin: "anonymous",
            },
          },
        ];
    },
  };
}

// @betteroffice/fonts-cjk lists each CJK face twice: whole (`<Face>.otf.zst`) and as progressive
// slices (`<Face>/...`), 27 MB each. Our Office previews hand the engines whole faces through
// `loadBundledFontBytes` and never a sliced provider, so only the whole files are ever fetched.
const CJK_SLICE_ENTRY = /^[ \t]*"[^"\n/]+\/[^"\n]*": \(\) => new URL\([^\n]*\),?[ \t]*$/gm;

// Better Office's asynchronous session factories spin up their own workers.
// Preview already runs the synchronous APIs inside a worker. Vite builds every
// literal worker URL before tree shaking, even for the discarded factories.
const OFFICE_SESSION_WORKER = /\.\/(?:docxWorker|pptxSessionWorker|xlsxSessionWorker)\.mjs/;
const OFFICE_SESSION_WORKER_URL = new RegExp(
  `new URL\\((["']${OFFICE_SESSION_WORKER.source}["'])`,
  "g",
);
const OFFICE_ASSET = /new URL\(["'](\.\.?\/[\w./-]+\.(?:wasm|zst))["'],\s*import\.meta\.url\)/g;

export function officeAssetsPlugin(): Plugin {
  return {
    name: "liverary:office-assets",
    transform: {
      order: "pre",
      filter: {
        id: /[/\\]@betteroffice[/\\](?:docx|pptx|xlsx|fonts(?:-cjk|-latin)?)[/\\]dist[/\\]/,
        code: /new URL\(/,
      },
      handler(code, id) {
        if (/[/\\]fonts-cjk[/\\]dist[/\\]index\.js$/.test(id)) {
          const stripped = code.replace(CJK_SLICE_ENTRY, "");
          if (stripped === code) this.warn("found no CJK font slice entries to drop");
          code = stripped;
        }
        if (this.environment.config.command !== "build") return { code, map: null };
        // Emit the worker assets directly. Importing each font through a JS module would
        // schedule a separate Vite load hook for every face in the two catalogs.
        code = code
          .replace(OFFICE_SESSION_WORKER_URL, "new URL(/* @vite-ignore */ $1")
          .replace(OFFICE_ASSET, (_, path: string) => {
            const file = NodePath.resolve(NodePath.dirname(id), path);
            this.addWatchFile(file);
            const ref = this.emitFile({
              type: "asset",
              name: NodePath.basename(file),
              source: NodeFS.readFileSync(file),
            });
            return `new URL(import.meta.ROLLUP_FILE_URL_${ref}, import.meta.url)`;
          });
        return { code, map: null };
      },
    },
    renderChunk: {
      filter: { code: OFFICE_SESSION_WORKER },
      handler() {
        this.error(
          "Office preview now uses a session worker. Remove the unused-worker optimization before building it.",
        );
      },
    },
  };
}

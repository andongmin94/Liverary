// oxlint-disable effecttsgo/node-builtin-import -- plain Node script CI runs against the built client.
// Boots the built web client in headless Chromium and fails if it reaches showBootError.
// Source-level browser tests never run the production chunk graph, where boot breaks hide.
import * as NodeAssert from "node:assert";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { chromium } from "playwright";
import { threadStartupEntries } from "./verify-eager-chunks.ts";

const distDir = NodeURL.fileURLToPath(new URL("../dist/", import.meta.url));
const origin = "http://liverary-boot.test";
// With no server, the client retries its session for about 15s before it renders.
const timeoutMs = 60_000;

if (!NodeFS.existsSync(NodePath.join(distDir, "index.html"))) {
  console.error(`No web build at ${distDir}. Run the web build first.`);
  process.exit(1);
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const errors: string[] = [];
  // An offline boot intentionally gets API errors. Uncaught renderer exceptions are fatal.
  const exceptions: Error[] = [];
  page.on("pageerror", (error) => {
    exceptions.push(error);
    errors.push(error.stack ?? error.message);
  });
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });

  // Serve dist with an SPA fallback; the client has no server here, so other requests fail fast.
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const file = NodePath.join(distDir, decodeURIComponent(url.pathname));
    const isAsset =
      file.startsWith(distDir) && NodeFS.statSync(file, { throwIfNoEntry: false })?.isFile();
    if (isAsset) return route.fulfill({ path: file });
    if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/.well-known/")) {
      return route.fulfill({ status: 503 });
    }
    return route.fulfill({ path: NodePath.join(distDir, "index.html") });
  });

  await page.goto(`${origin}/`);
  // React replaces the static #boot-shell splash when it mounts; showBootError fills it instead.
  const settled = await page.waitForSelector("#root > :not(#boot-shell), #boot-error-reload", {
    timeout: timeoutMs,
  });

  if (await settled.evaluate((node) => node.id === "boot-error-reload")) {
    console.error("The built web client failed to boot:");
    for (const error of errors) console.error(error);
    process.exitCode = 1;
  } else {
    const catalogs = await page.evaluate(
      () =>
        performance
          .getEntriesByType("resource")
          .filter(({ name }) => /\/messages-ko-[^/]+\.json$/.test(name)).length,
    );
    NodeAssert.strictEqual(catalogs, 1, "The renderer should load the Korean catalog once");
    console.log("The built web client loaded Korean and mounted React.");

    // Production extracts these large grammars. Exercise the emitted imports in Chromium,
    // including the embedded C++ grammar used by the diff worker.
    const manifest: Record<string, { file: string; name?: string }> = JSON.parse(
      NodeFS.readFileSync(NodePath.join(distDir, ".vite", "manifest.json"), "utf8"),
    );
    // Import the same three views the desktop client preloads when reopening a thread.
    const entries = threadStartupEntries.map((key) => {
      const chunk = manifest[key];
      NodeAssert.ok(chunk, "Missing thread entry " + key);
      return chunk.file;
    });
    const loaded = await page.evaluate(async (files) => {
      performance.clearResourceTimings();
      const start = performance.now();
      await Promise.all(files.map((file) => import("/" + file)));
      const ms = Math.round(performance.now() - start);
      const scripts = performance
        .getEntriesByType("resource")
        .filter((resource) => resource.name.endsWith(".js"));
      return { ms, count: scripts.length };
    }, entries);
    console.log(
      `Thread views loaded in Chromium (${loaded.count} additional JS requests, ${loaded.ms} ms).`,
    );

    for (const language of ["cpp", "emacs-lisp"]) {
      const grammars = new Set(
        Object.values(manifest)
          .filter((asset) => asset.name === language && asset.file.endsWith(".js"))
          .map((asset) => asset.file),
      );
      NodeAssert.ok(grammars.size > 0, "Missing syntax grammar for " + language);
      for (const entry of grammars) {
        const names = await page.evaluate(async (file) => {
          const exports: Record<string, unknown> = await import("/" + file);
          return Object.values(exports)
            .filter(Array.isArray)
            .flat()
            .filter((grammar) => grammar?.patterns?.length)
            .map((grammar) => grammar.name);
        }, entry);
        NodeAssert.ok(names.includes(language), "Missing grammar data in " + entry);
        if (language === "cpp")
          NodeAssert.ok(names.includes("cpp-macro"), "Missing macro grammar in " + entry);
      }
    }
    if (exceptions.length)
      throw new AggregateError(exceptions, "Uncaught exceptions in built web client");
    console.log("The built syntax grammars loaded in Chromium.");
  }
} finally {
  await browser.close();
}

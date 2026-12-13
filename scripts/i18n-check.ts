#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
// Liverary also keeps each app on English source messages with a Korean-only catalog.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const APPS = ["apps/web", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
const problems: string[] = [];

for (const app of APPS) {
  const appDir = NodePath.join(root, app);
  const config = JSON.parse(NodeFS.readFileSync(NodePath.join(appDir, "gt.config.json"), "utf8"));
  if (config.defaultLocale !== "en" || JSON.stringify(config.locales) !== '["ko"]') {
    problems.push(`${app}: use English source messages and a Korean-only translation catalog`);
  }
  const catalogDir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
  for (const file of NodeFS.readdirSync(catalogDir)) {
    if (file.endsWith(".json") && file !== "en.json" && file !== "ko.json") {
      problems.push(`${app}: unexpected language catalog ${file}`);
    }
  }

  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: appDir, encoding: "utf8" },
  );
  if (gt.status !== 0) {
    const detail =
      gt.error?.message ??
      (`${gt.stdout ?? ""}${gt.stderr ?? ""}`.trim() || `exit ${gt.signal ?? gt.status}`);
    problems.push(`${app}: catalogs are out of date\n${detail}`);
  }
}

if (problems.length > 0) {
  console.error(problems.join("\n"));
  console.error(
    "\nRun `vp run i18n:generate` in the app, then update ko.json using the upstream Korean wording for equivalent messages.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}

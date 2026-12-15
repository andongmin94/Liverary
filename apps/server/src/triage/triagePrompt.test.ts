// oxlint-disable effecttsgo/node-builtin-import -- reads the repository playbook synchronously to compare it with the bundled copy
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";

import {
  buildTriageContext,
  buildTriageLaunchPrompt,
  type TriageContextInput,
  TRIAGE_PLAYBOOK,
} from "./triagePrompt.ts";

it("stays byte-identical to .github/triage/PLAYBOOK.md", () => {
  // Older releases fetch the repository playbook.
  const canonicalPath = NodePath.join(
    import.meta.dirname,
    "../../../../.github/triage/PLAYBOOK.md",
  );
  assert.equal(TRIAGE_PLAYBOOK, NodeFS.readFileSync(canonicalPath, "utf8"));
  assert.include(TRIAGE_PLAYBOOK, "https://github.com/andongmin94/Liverary");
  assert.notInclude(TRIAGE_PLAYBOOK, "pingdotgg/t3code");
});

it("launch prompt stays a single argv-safe line naming the prompt file", () => {
  // Windows .cmd shims cannot carry multiline argv.
  const launch = buildTriageLaunchPrompt(
    String.raw`C:\Users\a b\.liverary\userdata\triage\x\prompt.md`,
  );
  assert.notInclude(launch, "\n");
  assert.include(launch, String.raw`C:\Users\a b\.liverary\userdata\triage\x\prompt.md`);
  assert.isBelow(launch.length, 1_000);
});

it("context file labels the CLI version as the CLI's, not the user's build", () => {
  const context = buildTriageContext({
    ...contextInput,
    entry: { kind: "cli", cliVersion: "0.0.42", launchedAs: "liverary triage" },
    server: "running (pid 42, http://127.0.0.1:3773, version 1.2.14)",
  });
  assert.notInclude(context, "Installed version");
  assert.notInclude(context, "Release tag");
  assert.include(context, "- Triage CLI version: 0.0.42 (");
  assert.include(context, "version 1.2.14");
  assert.notInclude(context, "runs inside Liverary");
  assert.include(context, "- Repo: https://github.com/andongmin94/Liverary");
});

it("in-app context warns the agent off its own server and points at the clone in progress", () => {
  const context = buildTriageContext({
    ...contextInput,
    entry: { kind: "app", client: "Liverary Desktop version 0.1.1 on macos" },
    server: "running (pid 42, version 0.1.1); this session runs inside it",
    sourceClone: {
      _tag: "cloning",
      directory: "/home/u/.liverary/source/abc123",
      ref: "v0.1.1",
      commit: "abc123",
      serverVersion: "0.1.1",
    },
  });
  assert.notInclude(context, "Triage CLI version");
  assert.include(context, "- Started from: Liverary Desktop version 0.1.1 on macos (");
  assert.include(context, "## This session runs inside Liverary");
  assert.include(context, "/home/u/.liverary/source/abc123  (v0.1.1, commit abc123)");
  assert.include(context, "Wait for it instead of\ncloning again.");
});

const contextInput = {
  generatedAt: "2026-09-24T00:00:00.000Z",
  os: "linux x64 (7.2.0)",
  nodeVersion: "v26.8.2",
  paths: {
    stateDir: "/home/u/.liverary/userdata",
    dbPath: "/home/u/.liverary/userdata/state.sqlite",
    settingsPath: "/home/u/.liverary/userdata/settings.json",
    logsDir: "/home/u/.liverary/userdata/logs",
    serviceLogPath: "/home/u/.liverary/userdata/logs/boot-service.log",
    desktopBackendLogGlob: "/home/u/.liverary/userdata/logs/server-child*.log*",
    serverTracePath: "/home/u/.liverary/userdata/logs/server.trace.ndjson",
    providerEventLogPath: "/home/u/.liverary/userdata/logs/provider/events.log",
    terminalLogsDir: "/home/u/.liverary/userdata/logs/terminals",
    providerStatusCacheDir: "/home/u/.liverary/caches",
    secretsDir: "/home/u/.liverary/userdata/secrets",
    sourceCacheDir: "/home/u/.liverary/source",
  },
} satisfies Omit<TriageContextInput, "entry" | "server">;

import { expect, it } from "vite-plus/test";

import {
  auditBranding,
  auditMigrationRegistrations,
  auditUpstreamSource,
  brandingMatches,
  excludedTreeOf,
  isExcludedSharedField,
  isTestPath,
  isUiSourcePath,
  oneSidedResolutions,
  parseAddedLines,
  parseMigrationEntries,
  restrictedDependencies,
  restrictedWorkspaceDependencies,
  readWorkspaceConfig,
  workspaceManifests,
  upstreamKoreanDifferences,
  uiLiterals,
} from "./audit-upstream-merge.ts";
import { partialResolutions } from "./lib/upstream-merge-hunks.ts";
import { rewriteLiveraryNames } from "./liverary-names.ts";

it("checks the source revision on every merge and the release metadata when publishing", () => {
  const sha = "a".repeat(40);
  const previous = "b".repeat(40);
  const source = { tag: "v0.1.8", sha };
  const tags = [source.tag];
  const request = { upstream_tag: source.tag, upstream_sha: sha };
  expect(auditUpstreamSource(sha, tags, source)).toEqual([]);
  expect(auditUpstreamSource(sha, tags, source, request)).toEqual([]);
  expect(auditUpstreamSource(sha, tags, { tag: "v0.1.7", sha })).toHaveLength(1);
  expect(auditUpstreamSource(sha, [], source)).toHaveLength(1);
  expect(auditUpstreamSource(previous, tags, source)).toHaveLength(1);
  expect(auditUpstreamSource(sha, tags, { tag: "v0.1.8-preview.1", sha })).toHaveLength(1);
  expect(
    auditUpstreamSource(sha, tags, source, { ...request, upstream_tag: "v0.1.7" }),
  ).toHaveLength(1);
  expect(
    auditUpstreamSource(sha, tags, source, { ...request, upstream_sha: previous }),
  ).toHaveLength(1);
});

it.each([
  ["apps/server/package.json", '"@t3tools/contracts"', '"@liverary/contracts"'],
  [
    "packages/contracts/src/rpc.ts",
    "t3/contracts/RpcScopeAuthorization",
    "liverary/contracts/RpcScopeAuthorization",
  ],
  [
    "packages/shared/src/mcpApp.ts",
    'host.postMessage({t3:"t3-mcp-app-document"',
    'host.postMessage({liverary:"liverary-mcp-app-document"',
  ],
  ["apps/web/src/components/chat/mcpAppDocumentLink.ts", "event.data?.t3", "event.data?.liverary"],
  [
    "packages/shared/src/mcpApp.ts",
    'const LEGACY_MCP_APP_DOCUMENT_KEY = "t3";',
    'const LEGACY_MCP_APP_DOCUMENT_KEY = "t3";',
  ],
  ["vite.config.ts", '"oxlint-plugin-t3code"', '"oxlint-plugin-liverary"'],
  ["apps/web/src/vite-env.d.ts", "t3dev?: {};", "liveraryDev?: {};"],
  [
    "apps/server/src/vcs/GitVcsDriverCore.test.ts",
    "assert.match(renamed.branch, /^t3\\/run-nightly-sync/);",
    "assert.match(renamed.branch, /^liverary\\/run-nightly-sync/);",
  ],
  [
    "apps/server/src/vcs/GitVcsDriverCore.test.ts",
    'oldBranch: "t3/recorded",',
    'oldBranch: "t3/recorded",',
  ],
  ["apps/web/src/index.ts", "// oxlint-disable t3code/no-log", "// oxlint-disable liverary/no-log"],
  [
    "scripts/scenarios/example.ts",
    'import { T3 } from "./t3.ts";',
    'import { Liverary } from "./liverary.ts";',
  ],
  [
    "apps/server/src/provider/CodexProvider.ts",
    'const CODEX_CLIENT_NAME = "T3 Code";',
    'const CODEX_CLIENT_NAME = "Liverary";',
  ],
  ["apps/web/scripts/ghostty-write-pty.zig", "fn t3_write_pty()", "fn liverary_write_pty()"],
  [
    "apps/web/src/themePalette.ts",
    'const T3_CHAT_THEME_ID = "t3-chat";',
    'const LIVERARY_CHAT_THEME_ID = "liverary-chat";',
  ],
  [
    "apps/web/src/themePalette.ts",
    '"t3-chat": LIVERARY_CHAT_THEME_ID',
    '"t3-chat": LIVERARY_CHAT_THEME_ID',
  ],
  ["apps/server/src/workflows/WorkflowRuntime.ts", "T3: liverary,", "T3: liverary,"],
  ["scripts/scenarios/example.ts", "https://app.t3.codes", "https://app.t3.codes"],
  ["apps/web/src/App.tsx", "T3 Code for GitHub", "T3 Code for GitHub"],
  ["apps/web/src/App.tsx", "T3 Chat", "T3 Chat"],
  [
    "packages/shared/src/themePalettes.ts",
    'id: "t3-chat", label: "T3 Chat"',
    'id: "liverary-chat", label: "Liverary Chat"',
  ],
  ["README.md", "https://github.com/pingdotgg/t3code", "https://github.com/pingdotgg/t3code"],
])("normalizes only owned names in %s (%s)", (path, input, expected) => {
  expect(rewriteLiveraryNames(path, input)).toBe(expected);
  expect(rewriteLiveraryNames(path, expected)).toBe(expected);
});

it("flags a divergent shared edit kept verbatim from just one side", () => {
  const changed = (path: string) => ({ path, status: "M" });
  const shared = ["fork.ts", "원본.ts", "combined.ts", "same.ts", "deleted.ts"].map(changed);
  const deleted = { path: "deleted.ts", status: "D" };
  const lost = { path: "lost.ts", status: "D" };
  const restored = { path: "restored.ts", status: "D" };
  expect(
    oneSidedResolutions({
      fork: [
        ...shared,
        changed("fork-only.ts"),
        { path: "removed.ts", status: "D" },
        changed(lost.path),
        restored,
      ],
      upstream: [
        ...shared,
        changed("upstream-only.ts"),
        changed("removed.ts"),
        lost,
        changed(restored.path),
      ],
      fromFork: [
        changed("원본.ts"),
        changed("combined.ts"),
        changed("upstream-only.ts"),
        deleted,
        lost,
        { path: restored.path, status: "A" },
      ],
      fromUpstream: [
        changed("fork.ts"),
        changed("combined.ts"),
        changed("fork-only.ts"),
        deleted,
        changed("removed.ts"),
      ],
    }),
  ).toEqual([
    { path: "fork.ts", kept: "fork" },
    { path: "원본.ts", kept: "upstream" },
    { path: "lost.ts", kept: "upstream", deletedBy: "upstream" },
    { path: "restored.ts", kept: "upstream", deletedBy: "fork" },
  ]);
});

it("finds missing changes inside a mixed file by base coordinates, including a deleted and a new line", () => {
  const path = "apps/web/공통 화면.tsx";
  const changes = {
    fork: [
      "@@ -2 +2 @@",
      "-old",
      "+local",
      "@@ -5 +4,0 @@",
      "-obsolete",
      "@@ -7 +6 @@",
      "-title",
      "+new title",
      "@@ -9 +8 @@",
      "-before",
      "+from fork",
      "@@ -13 +12 @@",
      "-stable",
      "+same change",
      "@@ -16 +15 @@",
      "-unwanted",
      "+fixed",
      "@@ -20 +19 @@",
      "-item",
      "+local wording",
      "@@ -24 +23 @@",
      "-label",
      "+fork label",
    ],
    upstream: [
      "@@ -2 +2 @@",
      "-old",
      "+remote",
      "@@ -7,0 +8 @@",
      "+new from upstream",
      "@@ -9 +10 @@",
      "-before",
      "+from upstream",
      "@@ -13 +14 @@",
      "-stable",
      "+same change",
      "@@ -16 +17 @@",
      "-unwanted",
      "+fixed",
      "@@ -24,0 +26 @@",
      "+appended",
    ],
    head: [
      "@@ -2 +2 @@",
      "-old",
      "+remote",
      "@@ -7 +7 @@",
      "-title",
      "+new title",
      "@@ -9 +9 @@",
      "-before",
      "+from fork",
      "@@ -13 +13 @@",
      "-stable",
      "+same change",
      "@@ -19,3 +19 @@",
      "-first",
      "-item",
      "-last",
      "+combined wording",
      "@@ -24 +22,2 @@",
      "-label",
      "+fork label",
      "+appended",
    ],
  };
  expect(
    partialResolutions(new Set([path]), (side) =>
      [
        `diff --git a/${path} b/${path}`,
        `--- a/${path}\t`,
        `+++ b/${path}\t`,
        ...changes[side],
        "diff --git a/whole.ts b/whole.ts",
        "--- a/whole.ts",
        "+++ b/whole.ts",
        "@@ -1 +1 @@",
        "-old",
        `+${side}`,
      ].join("\n"),
    ),
  ).toEqual([
    { path, line: 2, missing: "fork" },
    { path, line: 5, missing: "fork" },
    { path, line: 7, missing: "upstream" },
    { path, line: 9, missing: "upstream" },
    { path, line: 16, missing: "fork" },
    { path, line: 16, missing: "upstream" },
  ]);
});

it("reports upstream Korean wording for shared messages, including moved keys and locale-only edits", () => {
  const upstream = {
    en: { open: "Open", state: "Open", moved: "Save", name: "Git", newText: "Retry" },
    ko: { open: "열기", state: "열림", moved: "저장", name: "Git" },
  };
  const fork = {
    en: { open: "Open", other: "Open", save: "Save", name: "Git", newText: "Retry", local: "Mine" },
    ko: {
      open: "열림",
      other: "열림",
      save: "저장하기",
      name: "깃",
      newText: "재시도",
      local: "내 항목",
    },
  };
  expect(upstreamKoreanDifferences(fork, upstream)).toEqual([
    { key: "open", english: "Open", local: "열림", upstream: ["열기"] },
    { key: "save", english: "Save", local: "저장하기", upstream: ["저장"] },
  ]);
});

it("numbers added lines per file and ignores removed lines and headers", () => {
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -3,2 +3,2 @@ context",
    "-old",
    "+new one",
    "++++ looks like a header",
    "diff --git a/gone.ts b/gone.ts",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-removed",
    "diff --git a/new.ts b/new.ts",
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +10 @@",
    "+first",
    "diff --git a/src/도움 말.ts b/src/도움 말.ts",
    "--- a/src/도움 말.ts\t",
    "+++ b/src/도움 말.ts\t",
    "@@ -1 +1,2 @@",
    "--- old heading",
    "+++ new heading",
    "+const scheme = 't3code://app';",
  ].join("\n");
  expect(parseAddedLines(diff)).toEqual([
    { path: "src/a.ts", line: 3, text: "new one" },
    { path: "src/a.ts", line: 4, text: "+++ looks like a header" },
    { path: "new.ts", line: 10, text: "first" },
    { path: "src/도움 말.ts", line: 1, text: "++ new heading" },
    { path: "src/도움 말.ts", line: 2, text: "const scheme = 't3code://app';" },
  ]);
});

it.each([
  ['expect(out).toContain("This host is ready for T3\'s browser.");', ["T3's"]],
  ["`Stop T3 Code server process ${pid}`", ["T3 Code"]],
  ['expect(stdout).toBe("t3code wsl runtime test server 0.0.0\\n");', ["t3code"]],
  ['path.join(home, ".t3")', [".t3 path"]],
  ['NodePath.join(home, ".t3/ssh-launch/test-target")', [".t3 path"]],
  ['toContain("versions/1.2.5/t3")', ["t3 executable", "versions/<v>/t3"]],
  ['path.join(baseDir, "runtime/versions", version, "t3")', ["t3 executable"]],
  ['NodePath.join(state, "run-t3.sh")', ["t3 script"]],
  ['const scheme = "t3code://app";', ["t3code"]],
  ['appId: "com.t3tools.t3code"', ["t3code", "com.t3tools"]],
  ['install: "t3 service install",', ["t3 CLI hint"]],
  ['hint: "Run t3 workflow list"', ["t3 CLI hint"]],
  ['msg("Send to a T3 thread")', ["T3 name"]],
  ['msg("Open t-3")', ["T3 name"]],
  ["const branch = `t3code/pr-${number}`;", ["t3code"]],
  ["const branch = `t3/${slug}`;", ["t3 branch prefix"]],
  ["<code>t3.json</code>", ["legacy config example"]],
  [
    "process.env.T3CODE_HOME ?? T3CODE_DEV_AUTH_TOKEN",
    ["product identifier", "T3 environment variable"],
  ],
  ["config.devRemoteT3ServerEntryPath", ["product identifier"]],
  ["const icon = value.isT3Storage;", ["product identifier"]],
  ["cause.raisedByT3 !== true", ["product identifier"]],
  ['const marker = "__T3_ANTIGRAVITY_AUTH_URL__";', ["internal product marker"]],
  ["declare const __T3CODE_SERVER_ASSETS__: Record<string, string>;", ["internal product marker"]],
  ["merged.groups.allT3.currentCpuPercent", ["product identifier"]],
  ["  t3Home: Schema.optional(Schema.String),", ["product identifier"]],
  ["parsed.t3codeCommitHash", ["product identifier"]],
  ["const result = { statusT302: 1 };", []],
  ['import { x } from "@t3tools/contracts";', ["workspace package"]],
  ['name: "t3_thread_create",', ["t3 agent tool"]],
  ["// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reason", ["t3code"]],
  ['readLegacy(".t3code/vcs.json", "t3.json")', []],
  ['"https://github.com/pingdotgg/t3code/issues"', []],
  ['"$schema": "https://t3.codes/schema.json"', []],
  ['path.join(home, ".t3code-old")', ["t3code"]],
  ['link: "https://t3.chat", dir: "st3/x"', []],
])("branding in %s", (line, expected) => {
  expect(brandingMatches(line)).toEqual(expected);
});

it("blocks newly added fork-owned names and leaves upstream or compatibility references for review", () => {
  const required = [
    ["apps/desktop/src/snapShot/KdeSnapShot.ts", 'const marker = "X-T3Code-Capture-Helper=true";'],
    ["apps/server/src/process/agentScope.ts", 'const SLICE = "app-t3code-agents.slice";'],
    ["apps/server/src/cloud/serviceProtection.ts", 'const DROP_IN = "90-t3code-protect.conf";'],
    ["apps/server/src/device/script.ts", "path.join(os.homedir(), '.t3', 'device')"],
    [
      "apps/server/src/device/sshDevice.raw.cjs",
      'const root = path.join(os.homedir(), ".t3", "device");',
    ],
    [
      "apps/server/src/device/sshDevice.raw.cjs",
      'const root = path.join(os.homedir(), ".t3/device");',
    ],
    ["apps/desktop/scripts/dev-electron.mjs", "log(`T3 Code (Dev) exited`);"],
    ["apps/server/src/peer/handoff/HandoffGit.ts", 'const MOVED_BRANCH_PREFIX = "t3code/moved/";'],
    ["apps/server/src/mcp/tools.ts", '.annotate(Tool.Title, "Force stop a T3 thread")'],
    [
      "packages/source-control-github/src/server/GitHubCredentials.ts",
      'return "T3 Code used the active account.";',
    ],
    [
      "apps/web/vite/desktopFrontend.ts",
      'const dir = path.join(os.homedir(), ".t3", "frontend-keys");',
    ],
    ["apps/server/src/orchestration-v2/story/ProviderEvents.ts", "readonly raisedByT3?: boolean;"],
    ["apps/web/src/index.css", "::highlight(t3-thread-find) {"],
    ["apps/web/src/threadPopoutStore.ts", "const name = `t3-thread-popout:${id}`;"],
    ["apps/server/src/binCli.ts", 'description: "Run t3 doctor to check your configuration."'],
    [
      "packages/provider-core/src/server/runtimeInstructions.ts",
      'return "Use t3 thread list to see your work.";',
    ],
    ["apps/web/src/components/Pair.tsx", 'placeholder="t3-code://connect"'],
    ["apps/desktop/src/app/Protocol.ts", 'const scheme = "t-3-code://app";'],
    ["apps/server/package.json", '"t3": "./dist/entry.mjs"'],
    [
      "scripts/build-desktop-artifact.ts",
      'return platform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";',
    ],
    ["packages/shared/src/theme.ts", "export const T3_CODE_DARK_THEME_COLORS = {"],
    [
      "packages/provider-core/src/server/instructions.ts",
      "export function t3CodeOrchestrationSections() {",
    ],
    ["packages/contracts/src/project.ts", "export type T3ProjectFile = typeof schema.Type;"],
    ["apps/server/src/vcs/GitVcsDriverCore.ts", 'source: "t3.json",'],
    ["apps/desktop/src/wsl/DesktopWslEnvironment.ts", "const home = `printf 't3Home:%s'`;"],
    ["apps/desktop/src/wsl/DesktopWslEnvironment.ts", 'parseAbsolutePathField(stdout, "t3Home");'],
    ["packages/shared/src/projectSettings.ts", 'export type Source = "project" | "t3.json";'],
    ["apps/web/src/project.ts", 'const file = join(root, "t3.json");'],
    ["apps/server/src/project/config.ts", "const readT3ProjectFile = Effect.fn("],
    ["apps/web/src/app.ts", "export interface T3CodeWindowOptions {"],
    ["packages/shared/src/tools.ts", "const T3_MCP_TOOL_NAMES = new Set();"],
    ["apps/server/src/provider/codex.ts", "const CODEX_T3_INSTRUCTIONS = []"],
    ["apps/web/src/components/Install.tsx", "export function InstallT3Commands() {"],
    ["apps/web/src/components/tools.ts", "export const isAgentMcpServerInT3 = () => true;"],
    ["packages/shared/src/tools.ts", "export type T3McpToolPresentation = {"],
    ["packages/client-runtime/src/tools.ts", "function t3ToolSummary() {"],
    [
      "apps/desktop/src/app/DesktopEnvironment.ts",
      "readonly devRemoteT3ServerEntryPath: Option.Option<string>;",
    ],
    [
      "apps/desktop/src/app/DesktopConfig.ts",
      'devRemoteT3ServerEntryPath: trimmedString("T3CODE_DEV_REMOTE_T3_SERVER_ENTRY_PATH"),',
    ],
    ["apps/server/src/resourceTelemetry/HostResources.ts", "readonly isT3Storage: boolean;"],
    [
      "packages/provider-core/src/server/ProviderAdapter.ts",
      "    raisedByT3: Schema.optional(Schema.Boolean),",
    ],
    [
      "apps/server/src/provider/antigravityAuthSupport.ts",
      'export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";',
    ],
    ["packages/ssh/src/tunnel.ts", "export interface RemoteT3RunnerOptions {"],
    ["packages/ssh/src/tunnel.ts", "t3_runtime_ready() {"],
    ["packages/ssh/src/tunnel.ts", "T3_NODE_BIN=/bin/node"],
    ["packages/ssh/src/tunnel.ts", "ARCHIVE=@@T3_ARCHIVE_VERSION@@"],
    ["apps/desktop/src/app/DesktopCliShim.ts", "'set \"t3_exit=%ERRORLEVEL%\"'"],
    ["packages/shared/src/tools.ts", 'logo: "t3-code",'],
    ["apps/web/src/components/settings/Example.tsx", "<T>Welcome to T3 Code</T>"],
    ["apps/desktop/src/dialog.ts", 'msg("T3 Code will restart after the update.")'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "T3 Code에 오신 것을 환영합니다."'],
    ["apps/desktop/src/i18n/translations/ko.json", '"key": "T3 Code가 다시 시작됩니다."'],
    ["apps/desktop/package.json", '"productName": "T3 Code"'],
    ["apps/desktop/src/electron/ElectronProtocol.ts", 'export const DESKTOP_SCHEME = "t3code";'],
    ["apps/server/src/httpCors.ts", 'const origin = "t3code://app";'],
    ["apps/web/src/components/Share.ts", 'return "t3://prompt?text=" + text;'],
    ["scripts/build-desktop-artifact.ts", 'schemes: ["t3code"],'],
    ["scripts/build-desktop-artifact.ts", 'const DESKTOP_APP_ID = "com.t3tools.t3code";'],
    ["scripts/build-desktop-artifact.ts", "t3codeCommitHash: commitHash,"],
    [
      "scripts/build-desktop-artifact.ts",
      "...(macWebAuthn ? { t3codeWebAuthn: macWebAuthn } : {}),",
    ],
    ["apps/desktop/src/app/DesktopAppIdentity.ts", "parsed.t3codeCommitHash"],
    ["apps/desktop/src/preview/Passkeys.ts", "t3codeWebAuthn: Schema.optional("],
    ["apps/web/src/components/New.ts", "const t3codeToolbar = createToolbar();"],
    ["apps/desktop/src/app/DesktopEnvironment.ts", 'appId: "com.t3tools.t3code.dev",'],
    ["apps/web/src/components/Share.ts", 'return gt("Open in T3Code");'],
    ["apps/server/package.json", '"t3": "./dist/bin.mjs"'],
    ["apps/server/package.json", '"name": "t3"'],
    ["apps/server/src/binCli.ts", 'Command.make("t3", flags)'],
    [
      "apps/web/src/components/onboarding/WelcomePage.tsx",
      'Run <code className="font-mono">t3</code>',
    ],
    ["apps/server/src/cloud/bootService.ts", 'restart: "t3 service restart",'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "t3@{version} 업데이트가 적용되었습니다."'],
    ["apps/web/src/state/desktopCliCommand.ts", 'return m(msg("The t3 command is unavailable."));'],
    [
      "apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx",
      "const NEW_FILE = `const { workflow, step } = T3;",
    ],
    [
      "packages/provider-core/src/server/runtimeInstructions.ts",
      "return `you are running in T3 Code through the ${harness} harness`;",
    ],
    ["apps/web/src/components/settings/Example.tsx", "<code>t3 workflow list</code>"],
    ["apps/web/src/components/settings/Example.tsx", 'gt("Run `t3 triage` from this terminal.")'],
    ["skills/liverary-workflows/SKILL.md", "t3 workflow list --tag pull-request"],
    ["skills/liverary-workflows/SKILL.md", "Run `t3 workflow list`."],
    ["apps/web/src/i18n/translations/ko.json", '"key": "T3 Code에서 프로젝트를 엽니다."'],
    ["apps/web/src/components/Thread.tsx", 'msg("Send to a T3 thread")'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "T3에서 열기"'],
    ["apps/desktop/src/i18n/translations/en.json", '"key": "Open in t3code."'],
    ["apps/web/src/i18n/translations/en.json", '"key": "Welcome to T3."'],
    ["packages/shared/src/git.ts", 'export const WORKTREE_BRANCH_PREFIX = "t3";'],
    ["apps/server/src/git/Handoff.ts", 'const PROBE_BRANCH = "t3-handoff-init";'],
    ["apps/server/src/preview/Browser.ts", 'worldName: "t3-preview"'],
    ["apps/server/src/preview/Browser.ts", 'const origin = "http://t3-page.localhost"'],
    ["apps/desktop/src/platform.ts", 'const library = "t3-user32-raw-input"'],
    ["apps/desktop/src/electron/WindowsForeground.ts", 'const kernel32 = "t3-kernel32";'],
    ["apps/server/src/process/windowsJob.ts", 'const KERNEL32 = "t3-kernel32";'],
    [
      "apps/server/src/process/windowsProcessEnvironment.ts",
      "public static class T3ProcessEnvironment {",
    ],
    ["apps/desktop/src/preview/Annotation.css", "  --t3-primary: red;"],
    ["apps/desktop/src/preview/PickPreload.ts", 'const key = "data-t3code-annotation-ui";'],
    ["apps/desktop/src/preview/GuestProtocol.ts", 'const arg = "--t3code-preview-passkey-bridge";'],
    ["apps/desktop/src/preview/BrowserSession.ts", 'const key = "t3code-preview-ephemeral-";'],
    ["apps/server/src/cli/help.ts", 'return "Try t3 thread list";'],
    ["apps/server/src/terminal/Manager.ts", 'spawnEnv.TERM_PROGRAM = "t3code";'],
    ["packages/source-control-github/src/server/api.ts", '"User-Agent": "t3code"'],
    ["apps/server/src/cliCompileCache.ts", 'path.join(root, "t3code", "compile-cache")'],
    ["scripts/lib/cache.ts", 'Symbol.for("t3code.preparedServerCache")'],
    ["apps/web/scripts/build.sh", 'cache="${HOME}/.cache/t3code/tools"'],
    ["apps/web/vite/warm.ts", 'logger.warn("[t3code] startup failed");'],
    ["apps/desktop/vite.config.ts", 'name: "t3code:page-world",'],
    ["scripts/scenarios/example.e2e.ts", 'screen.getByRole("link", "T3 Code home")'],
    ["apps/server/src/git/Files.ts", "`t3code-pr-body-${id}.md`"],
    ["apps/server/src/git/Files.ts", 'prefix: "tmp_objdir-t3code-"'],
    ["apps/server/src/git/Files.ts", "const branch = `t3/${slug}`;"],
    ["apps/server/src/vcs/GitVcsDriverCore.test.ts", "assert.match(renamed.branch, /^t3\\/task/);"],
    ["apps/desktop/src/import.ts", 'tempPrefix = "t3code-cookie-import-"'],
    ["apps/server/src/unknown.ts", 'makeTempDirectory({ prefix: "t3-future-job-" })'],
    ["apps/server/src/cli/pair.test.ts", 'const dir = yield* makeTempDir("t3-pair-test-");'],
    ["packages/shared/src/files.test.ts", 'prefix: "t3code-example-",'],
    ["apps/web/src/editor.test.ts", 'mkdtempSync(join(tmpdir(), "t3-test-folder-"))'],
    ["apps/desktop/src/app/Cache.ts", 'makeTempDir("t3-job-")'],
    ["scripts/build.ts", 'mkdtempSync(path.join(root, ".t3-install-"))'],
    ["scripts/build-cli-archive.ts", "return `t3-${version}-${platformKey}`;"],
    ["scripts/build-desktop-artifact.ts", "  `t3-${version}-linux-${arch}`;"],
    ["packages/shared/src/cliRelease.ts", "const stem = `t3-${version}-${platformKey}`;"],
    ["apps/server/src/mcp/core.test.ts", 'options: [{ id: "_t3/session-mode", value: "ask" }]'],
    ["apps/server/src/agent.ts", 'const empty = "_t3/empty";'],
    ["apps/server/src/project/setup.ts", 'const done = "__T3_SETUP_DONE__";'],
    ["packages/shared/src/shell.ts", "return `__T3CODE_ENV_${name}_START__`;"],
    ["packages/shared/src/shell.ts", 'const assignment = "__T3CODE_PRINTENV=$(";'],
    ["scripts/profile-startup-modules.mjs", 'const key = "__t3codeStartupModuleProfiler";'],
    ["apps/server/vite.config.ts", '__T3CODE_BUILD_CHANNEL__: JSON.stringify("latest"),'],
    ["evals/mcp-tool-use/devices.ts", "const appHome = `${home}/.t3`;"],
    [
      "evals/mcp-tool-use/run.ts",
      "const fileFor = (id) => `${home}/.t3/data/secrets/files/${id}`;",
    ],
    ["evals/mcp-tool-use/devices.ts", 'const entry = path.join(home, ".t3", "tools");'],
    [
      "packages/shared/src/devHome.ts",
      'export const resolveWorktreeLiveraryHome = Effect.fn("devHome.resolveWorktreeT3Home")(',
    ],
    ["packages/provider-core/src/server/runtimeInstructions.ts", 'const server = "t3-code";'],
    ["evals/mcp-tool-use/run.ts", 'mcpServers: { "t3-code": server }'],
    ["packages/shared/src/tools.ts", 'name: "t3_thread_read",'],
    [
      "packages/terminal-ghostty/src/runtime.ts",
      "        t3_other_pty: (_terminal: number, userdata: number, pointer: number, length: number) => {",
    ],
    ["apps/server/src/adapter.ts", 'name: "mcp__t3_code__t3_thread_list",'],
    ["packages/ssh/src/tunnel.ts", 'T3CODE_HOME="$HOME/.liverary"'],
    ["apps/desktop/src/config.ts", "const home = process.env.T3CODE_HOME"],
    ["apps/server/src/provider/acp.ts", "const serverName = 't3-code';"],
    ["apps/web/src/components/Timeline.tsx", 'const icon = appName === "t3-code";'],
    [
      "apps/desktop/src/app/DesktopConfig.ts",
      'devRemoteLiveraryServerEntryPath: trimmedString("T3CODE_DEV_REMOTE_T3_SERVER_ENTRY_PATH"),',
    ],
    ["apps/server/src/config.ts", 'serviceName: "t3code-server",'],
    ["apps/server/src/git/GitManager.ts", "`branch.${branch}.t3-merge-base-ref`"],
    ["apps/server/src/mcp/server.ts", 'name: "t3-code"'],
    ["apps/web/src/store.ts", 'const KEY = "t3code:composer-drafts:v1";'],
    ["apps/web/src/sidebar.ts", 'name: "t3code:sidebar:v1"'],
    ["apps/desktop/src/preview/BrowserSession.ts", 'const key = "persist:t3code-preview-";'],
    ["apps/web/src/store.ts", 'const KEY = "t3.pullRequests.preferences";'],
    ["apps/server/src/vcs/GitVcsDriver.ts", "const ref = `refs/t3/checkpoints/${id}`;"],
    [
      "packages/contracts/src/environmentHttp.ts",
      'get("descriptor", "/.well-known/t3/environment")',
    ],
    ["packages/contracts/src/environment.ts", 'const HEADER = "x-t3-orchestration-protocol";'],
    [
      "packages/provider-core/src/server/instructions.ts",
      "Link threads as t3-thread://v2/<env>/<id>.",
    ],
    ["apps/server/src/provider/CodexProvider.ts", 'const CODEX_CLIENT_NAME = "T3 Code";'],
    ["apps/server/src/provider/compatibility.ts", "const t3CodeVersion = release.version;"],
    ["apps/web/src/components/T3AppIcon.tsx", "export function T3AppIcon() {"],
    ["apps/server/src/provider/compatibility.ts", "const t3CodeRange = entry.range;"],
    ["packages/shared/src/theme.ts", "export const T3_CHAT_THEME = { id: 't3-chat' };"],
    [
      "packages/terminal-ghostty/src/runtime.ts",
      "        t3_write_pty: (_terminal: number, userdata: number, pointer: number, length: number) => {",
    ],
    ["apps/server/src/device/ExpoApi.graphql.ts", "export type T3ExpoViewer = {};"],
    ["apps/server/src/notes.ts", "// Open the T3 home."],
    ["apps/web/scripts/ghostty-write-pty.zig", 'extern "env" fn t3_write_pty() void;'],
    ["apps/server/src/workflows/Example.test.ts", 'T3.workflow("todo", {});'],
    ["scripts/scenarios/example.ts", 'import { T3 } from "./t3.ts";'],
    [".github/workflows/ci.yml", "run: pnpm --filter @t3tools/web build"],
    ["apps/web/src/index.ts", "// oxlint-disable t3code/namespace-import"],
    ["package.json", '"oxlint-plugin-t3code": "workspace:*"'],
    ["packages/contracts/src/resourceTelemetry.ts", "  allT3: ResourceTelemetryAggregate,"],
    [
      "apps/server/src/resourceTelemetry/Model.ts",
      "allT3: aggregate(ordered, counters.liveraryProcesses),",
    ],
  ] as const;
  const allowed = [
    [
      "apps/server/src/device/sshDevice.raw.cjs",
      'const legacyRoot = path.join(os.homedir(), ".t3", "device");',
    ],
    ["apps/server/src/notes.ts", "// Legacy T3 home."],
    ["packages/shared/src/liveraryMcpToolPresentation.ts", '  "t3-code",'],
    ["packages/shared/src/threadLinks.ts", 'const RECORDED_THREAD_LINK_PROTOCOL = "t3-thread";'],
    ["apps/web/src/links.ts", 'const schema = "https://t3.codes/schema/t3.json";'],
    [
      "apps/server/src/binCli.ts",
      'const example = "Run liverary doctor to check your configuration."',
    ],
    ["packages/shared/src/devHome.ts", 'return path.join(worktreePath, ".t3");'],
    ["evals/mcp-tool-use/secret-grading.ts", 'const legacy = "/home/user/.t3/data/secrets/files";'],
    ["packages/shared/src/cliRelease.ts", "return `t3-${version}-${platformKey}.tar.gz`;"],
    [
      "scripts/build-desktop-artifact.ts",
      "const names = [canonicalStem, `t3-${version}-linux-${arch}`];",
    ],
    ["apps/web/src/components/settings/Example.tsx", 'gt("Welcome to T3 Code for GitHub")'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "이 앱에 포함된 T3 Code 버전"'],
    ["apps/web/src/i18n/translations/en.json", '"key": "The latest stable T3 Code release"'],
    [
      "apps/web/src/state/desktopCliCommand.test.ts",
      'expect(message).toBe("The t3 command is unavailable.")',
    ],
    ["apps/server/src/workflows/WorkflowRuntime.ts", "T3: liverary,"],
    ["apps/server/src/binCli.ts", '// Command.make("t3", flags) was the old entry point.'],
    [".github/ISSUE_TEMPLATE/via-triage.yml", "placeholder: claude via t3 triage"],
    [
      "apps/web/src/components/settings/Example.tsx",
      'gt("With upstream T3 Code, run `t3 triage`.")',
    ],
    [
      "apps/web/src/components/settings/Example.tsx",
      "The legacy command was <code>t3 workflow list</code>.",
    ],
    [
      "apps/web/src/components/settings/Example.tsx",
      'gt("Run `liverary triage` from this terminal.")',
    ],
    ["apps/web/src/i18n/translations/en.json", '"key": "Upstream package t3@{version}"'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "T3 Code 기능 반영"'],
    ["packages/contracts/src/desktopBootstrap.ts", "  t3Home: Schema.optional(Schema.String),"],
    [
      "packages/contracts/src/resourceTelemetry.ts",
      "  isT3Storage: Schema.optionalKey(Schema.Boolean),",
    ],
    [
      "apps/server/src/resourceTelemetry/HostResources.ts",
      "...(entry.isLiveraryStorage ? { isT3Storage: true } : {}),",
    ],
    [
      "apps/server/src/project/config.ts",
      "const parseLiveraryProjectFile = Schema.decodeExit(schema);",
    ],
    ["apps/server/src/project/config.ts", 'const span = "T3ProjectFileLoader.readProjectFile";'],
    ["apps/desktop/src/app/DesktopRendererStorage.ts", 'const legacyScheme = "liverary-dev";'],
    [
      "apps/desktop/src/electron/ElectronProtocol.test.ts",
      'expect(canOpen("t3code://app")).toBe(false);',
    ],
    ["apps/server/src/cloud/bootService.ts", 'const label = "com.t3tools.t3code.service";'],
    ["apps/server/src/cloud/service.ts", 'const service = "t3code.service"'],
    ["apps/server/src/provider/locks.ts", 'path.join(os.tmpdir(), "t3code-provider-updates")'],
    ["apps/web/src/components/Tools.tsx", 'gt("Connect to T3 Chat")'],
    ["apps/server/src/git/Files.test.ts", 'expect(path).toContain("t3code-pr-body-")'],
    [
      "packages/provider-acp/src/server/sessionConfig.ts",
      'const RECORDED_SESSION_MODE_OPTION_ID = "_t3/session-mode";',
    ],
    ["packages/provider-acp/src/server/sessionConfig.test.ts", 'read({ id: "_t3/session-mode" });'],
    ["apps/server/src/cli/pair.test.ts", 'const dir = yield* makeTempDir("liverary-pair-");'],
    ["scripts/audit-upstream-merge.test.ts", '["apps/foo.ts", \'prefix: "t3-legacy-"\']'],
    ["apps/server/src/git/Files.ts", 'prefix: "liverary-commit-index-"'],
    [
      "packages/contracts/src/liveraryProjectFile.ts",
      'export const LEGACY_PROJECT_FILE_NAME = "t3.json";',
    ],
    [
      "packages/contracts/src/liveraryProjectFile.ts",
      'const url = "https://t3.codes/schema/t3.json";',
    ],
    ["apps/server/src/vcs/Lookup.test.ts", 'await write("t3.json", "{}");'],
    ["apps/server/src/terminal/Manager.ts", 'spawnEnv.TERM_PROGRAM = "liverary";'],
  ] as const;
  const added = [...required, ...allowed].map(([path, text], i) => ({ path, line: i + 1, text }));
  const report = auditBranding(added);
  expect(report.required.map(({ at }) => at)).toEqual(
    required.map(([path], i) => path + ":" + (i + 1)),
  );
  expect(
    report.source.some(({ at }) => at.startsWith(".github/ISSUE_TEMPLATE/via-triage.yml:")),
  ).toBe(true);
  // Empty files and binary assets have no added text lines. Git reports renames as delete/add.
  const newPaths = [
    "oxlint-plugin-t3code/rules/t3code-logo.ts",
    "apps/web/src/components/InstallT3Commands.tsx",
    "apps/web/src/branding/t-3-logo.svg",
    "assets/custom/t3code.ico",
    "apps/web/deps/t3code-helper.ts",
    "apps/desktop/src/t3/worker.ts",
    "apps/desktop/src/t3codeMetadata.ts",
    "scripts/run-t3.ps1",
    "packages/shared/src/t3McpToolPresentation.ts",
    "apps/web/src/components/T3AppIcon.tsx",
    "assets/prod/t3-black-web-apple-touch-180.png",
    "scripts/scenarios/t3.ts",
    "packages/shared/src/t3McpToolPresentation.test.ts",
    "oxlint-plugin-t3code/rules/require-error-cause.ts",
  ];
  const paths = auditBranding(
    [],
    [
      ...newPaths,
      "apps/web/deps/pierre-words-0.2.2-t3.4-7c04b7f1.tgz",
      "apps/web/src/components/Part3.tsx",
      "assets/custom/shot302.png",
      "apps/web/src/components/LiveraryLogo.tsx",
      "apps/server/test/fixtures/t3.json",
    ],
  );
  expect(paths.required.map(({ at }) => at)).toEqual(newPaths);
});

it("classifies paths", () => {
  expect(
    [
      "apps/server/src/cli/browser.test.ts",
      "packages/ssh/src/launcherTestHarness.ts",
      "apps/server/src/orchestration-v2/testkit/fixtures/simple/a.ndjson",
      "apps/server/src/orchestration-v2/story/specs/schedule.story.ts",
      "apps/web/src/components/Chat.browser.test.tsx",
      "apps/server/src/cloud/bootService.ts",
      "apps/server/src/update/LatestVersion.ts",
    ].map(isTestPath),
  ).toEqual([true, true, true, true, true, false, false]);
  expect(
    [
      "docs/guide.md",
      "apps/web/src/i18n/translations/ko.json",
      "apps/mobile/src/app.tsx",
      "apps/mobile-nitro/Modules/Clipboard.nitro.ts",
      "packages/client-runtime/src/welcomeMotion.ts",
      "apps/web/src/components/onboarding/DesktopSignInStep.tsx",
      "apps/server/src/orchestration-v2/testkit/fixtures/pi_late_extension_output/input.ts",
      "scripts/whats-new-clip.ts",
      ".agents/skills/record-feature-clip/SKILL.md",
      "apps/web/src/components/clerk/A.tsx",
      "apps/docs/Sidebar.astro",
      ".task-cache.json",
      "scripts/npm-launcher/t3.mjs",
      ".github/workflows/deploy-relay.yml",
      "apps/server/src/mobileDevice/DeviceControl.ts",
      "apps/server/src/cloud/alwaysOn.ts",
      "packages/client-runtime/src/state/steadyShells.test.ts",
      "scripts/mobile-device-control.ts",
      ".github/workflows/mobile-simulator-controls.yml",
      ".github/workflows/mobile-eas-production.yml",
      "packages/provider-opencode/src/server/driver.ts",
      "packages/issue-tracker-new-host/src/driver.ts",
      "packages/source-control-gitlab/src/server/driver.ts",
    ].map(excludedTreeOf),
  ).toEqual([
    "docs/",
    undefined,
    "apps/mobile/",
    "apps/mobile-nitro/",
    "packages/client-runtime/src/welcomeMotion.ts",
    "apps/web/src/components/onboarding/DesktopSignInStep.",
    "apps/server/src/orchestration-v2/testkit/fixtures/pi_",
    "scripts/whats-new-clip.ts",
    ".agents/skills/record-feature-clip/",
    "apps/web/src/components/clerk/",
    "apps/docs/",
    ".task-cache.json",
    "scripts/npm-launcher/",
    ".github/workflows/deploy-relay.yml",
    undefined,
    "apps/server/src/cloud/alwaysOn.",
    "packages/client-runtime/src/state/steadyShells.",
    undefined,
    undefined,
    ".github/workflows/mobile-eas-production.yml",
    "packages/provider-opencode/",
    "packages/issue-tracker-new-host/",
    undefined,
  ]);
  expect(
    [
      "apps/web/src/components/A.tsx",
      "apps/web/src/lib/a.ts",
      "apps/desktop/src/menu.ts",
      "apps/desktop/src/menu.test.ts",
    ].map(isUiSourcePath),
  ).toEqual([true, false, true, false]);
});

it.each([
  [
    "packages/client-runtime/src/connection/catalog.ts",
    'pairedOver: Schema.optionalKey(Schema.Literal("t3-connect")),',
    true,
  ],
  ["packages/contracts/src/ipc.ts", "readonly connectConfig?: {", true],
  ["packages/contracts/src/ipc.ts", "  readonly relayUrl: string;", true],
  ["packages/contracts/src/environment.ts", "clerkPublishableKey: Schema.String,", true],
  ["packages/contracts/src/ipc.ts", "readonly clerkJwtTemplate: string;", true],
  ["packages/contracts/src/ipc.ts", "readonly isCustomFrontend?: () => boolean;", false],
  ["packages/contracts/src/environment.ts", "alwaysOn: Schema.optionalKey(Schema.Boolean),", true],
  ["packages/client-runtime/src/connection/model.ts", " readonly confirmedResumes?: number;", true],
  ["packages/contracts/src/orchestrationV2ShellWire.ts", 'pendingGuestMessageCount: "keep",', true],
  ["packages/contracts/src/environment.ts", "environmentName: EnvironmentName,", false],
  ["packages/client-runtime/src/connection/model.ts", "// confirmedResumes: mobile only", false],
  ["apps/desktop/src/window.ts", "  alwaysOn: true,", false],
])("excluded mobile, cloud and guest fields in %s: %s", (path, text, expected) => {
  expect(isExcludedSharedField(path, text)).toBe(expected);
});

it.each([
  [
    "apps/web/src/A.tsx",
    '<Button aria-label="Close panel" title={"Reply"}>',
    ["Close panel", "Reply"],
  ],
  ["apps/web/src/A.tsx", "<span>Clone failed</span>", ["Clone failed"]],
  ["apps/web/src/A.tsx", "          Find on page in browser", ["Find on page in browser"]],
  [
    "apps/desktop/src/menu.ts",
    '{ label: "Check for Updates…", role: "about" }',
    ["Check for Updates…"],
  ],
  ["apps/web/src/A.tsx", '<Input placeholder="검색" label={copy.label} title="API_KEY" />', []],
  ["apps/web/src/A.tsx", "  readonly onUpdate: (next: Config) => Promise<boolean>;", []],
  ["apps/web/src/A.tsx", '<div className="flex gap-2">{count > 1 && <Badge />}</div>', []],
  ["apps/web/src/A.tsx", '<Item title="settings.general" label="chat-view" />', []],
  ["apps/desktop/src/a.ts", "          Plain words in a ts file", []],
  [
    "apps/desktop/src/backend/Startup.ts",
    'yield* reportStartupFailure("Server did not start.");',
    ["Server did not start."],
  ],
  [
    "apps/desktop/src/backend/Startup.ts",
    "reportStartupFailure(`Server failed (${reason}).`, managedPolicy)",
    ["Server failed (${reason})."],
  ],
  [
    "apps/desktop/src/backend/Startup.ts",
    'reportStartupFailure(m(msg("Server did not start.")))',
    [],
  ],
  [
    "apps/desktop/src/main.ts",
    'dialog.showErrorBox("Startup failed", error.message)',
    ["Startup failed"],
  ],
])("UI literals in %s: %s", (path, line, expected) => {
  expect(uiLiterals(path, line)).toEqual(expected);
});

it("reads migration entries and newly added restricted dependencies", () => {
  const source = [
    "const migrationEntries = [",
    '  [81, "ProjectionMessageSearchText", Migration0081],',
    '  [82, "NativeSessionSync", Migration0082],',
    '  [\n    82, "NewSessionIndex", Migration0082b],',
    "] as const;",
  ].join("\n");
  expect([...parseMigrationEntries(source)]).toEqual([
    ["ProjectionMessageSearchText", 81],
    ["NativeSessionSync", 82],
    ["NewSessionIndex", 82],
  ]);

  const base = JSON.stringify({ dependencies: { "@clerk/shared": "1", react: "19" } });
  const head = JSON.stringify({
    dependencies: {
      "@clerk/shared": "1",
      "@clerk/react": "5",
      react: "19",
      "gt-react": "1",
      "react-native": "1",
    },
    devDependencies: {
      generaltranslation: "1",
      "gt-reactive": "1",
      cache: "npm:@t3tools/task-cache@1",
      renamedCache: "workspace:@liverary/task-cache@*",
      renamedProvider: "npm:@liverary/provider-opencode@1",
      legacyProvider: "npm:@t3tools/provider-opencode@1",
      internalProvider: "workspace:@t3tools/provider-opencode@*",
      supportedProvider: "workspace:@t3tools/provider-codex@*",
      local: "workspace:*",
      "@cursor/sdk": "1",
      "@t3tools/provider-acp": "workspace:*",
    },
  });
  expect(restrictedDependencies(base, head)).toEqual([
    "@clerk/react",
    "react-native",
    "cache",
    "renamedCache",
    "renamedProvider",
    "legacyProvider",
    "internalProvider",
    "@cursor/sdk",
  ]);
  expect(restrictedDependencies("", JSON.stringify({ dependencies: { "@clerk/x": "1" } }))).toEqual(
    ["@clerk/x"],
  );
});

it("checks dependency changes in the root and candidate workspaces, including new packages", () => {
  const workspace = "packages:\n  - apps/*\n  - packages/*\n  - scripts\ncatalog:\n  other: 1";
  const paths = [
    "package.json",
    "apps/server/package.json",
    "packages/new/package.json",
    "scripts/package.json",
    "apps/web/test/fixtures/package.json",
    "examples/package.json",
  ];
  expect(workspaceManifests(paths, readWorkspaceConfig(workspace))).toEqual(paths.slice(0, 4));
  const before = 'overrides:\n  "sdk>@clerk/backend": "-"\n';
  const after = before + '  "sdk>expo-audio@1": 1.2.0\ncatalog:\n  "@clerk/react": 6.19.6\n';
  expect(
    restrictedWorkspaceDependencies(readWorkspaceConfig(before), readWorkspaceConfig(after)),
  ).toEqual(["catalog @clerk/react", "overrides sdk>expo-audio@1"]);
});

it("preserves registered migration pairs and assigns fresh IDs to conflicting upstream entries", () => {
  const entries = (...rows: Array<[number, string]>) =>
    parseMigrationEntries(rows.map(([id, name]) => `[${id}, "${name}", Migration],`).join("\n"));
  const before = entries([4, "Shared"]);
  const base = entries([4, "Shared"], [6, "Local"]);
  const upstream = entries([4, "Shared"], [5, "Excluded"], [6, "Incoming"]);
  const broken = entries(
    [4, "Shared"],
    [5, "Incoming"],
    [6, "Replacement"],
    [6, "Another"],
    [7, "Shared"],
  );
  const report = auditMigrationRegistrations(before, base, upstream, broken);
  expect(report.required.join("\n")).toContain("6 Local");
  expect(report.required.join("\n")).toContain("5 Incoming");
  expect(report.required.join("\n")).toContain("Duplicate ID 6");
  expect(report.required.join("\n")).toContain("Duplicate name Shared");
  expect(report.upstreamAdded.find((row) => row.name === "Incoming")?.suggestedId).toBeGreaterThan(
    7,
  );
  const corrected = entries([4, "Shared"], [6, "Local"], [8, "Incoming"]);
  expect(auditMigrationRegistrations(before, base, upstream, corrected).required).toEqual([]);
  const twoIncoming = entries([4, "Shared"], [6, "Incoming"], [7, "DependsOnIncoming"]);
  const reversed = entries([4, "Shared"], [6, "Local"], [8, "DependsOnIncoming"], [9, "Incoming"]);
  const reordered = auditMigrationRegistrations(before, base, twoIncoming, reversed);
  expect(reordered.required.join("\n")).toContain("8 DependsOnIncoming");
  expect(reordered.upstreamAdded[1]?.suggestedId).toBe(10);
});

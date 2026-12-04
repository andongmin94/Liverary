import { expect, it } from "vite-plus/test";

import {
  auditBranding,
  auditMigrationRegistrations,
  brandingMatches,
  excludedTreeOf,
  isTestPath,
  isUiSourcePath,
  parseAddedLines,
  parseMigrationEntries,
  restrictedDependencies,
  restrictedWorkspaceDependencies,
  readWorkspaceConfig,
  workspaceManifests,
  upstreamKoreanDifferences,
  uiLiterals,
} from "./audit-upstream-merge.ts";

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
  ].join("\n");
  expect(parseAddedLines(diff)).toEqual([
    { path: "src/a.ts", line: 3, text: "new one" },
    { path: "src/a.ts", line: 4, text: "+++ looks like a header" },
    { path: "new.ts", line: 10, text: "first" },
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
  ["process.env.T3CODE_HOME ?? T3CODE_DEV_AUTH_TOKEN", []],
  ['import { x } from "@t3tools/contracts";', []],
  ['name: "t3_thread_create",', []],
  ["// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reason", []],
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
    ["apps/web/src/components/settings/Example.tsx", "<T>Welcome to T3 Code</T>"],
    ["apps/desktop/src/dialog.ts", 'msg("T3 Code will restart after the update.")'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "T3 Code에 오신 것을 환영합니다."'],
    ["apps/desktop/src/i18n/translations/ko.json", '"key": "T3 Code가 다시 시작됩니다."'],
    ["apps/desktop/package.json", '"productName": "T3 Code"'],
    ["apps/server/package.json", '"t3": "./dist/bin.mjs"'],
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
  ] as const;
  const allowed = [
    ["apps/web/src/components/settings/Example.tsx", 'gt("Welcome to T3 Code for GitHub")'],
    ["apps/web/src/i18n/translations/ko.json", '"key": "이 앱에 포함된 T3 Code 버전"'],
    ["apps/web/src/i18n/translations/en.json", '"key": "The latest stable T3 Code release"'],
    [
      "apps/web/src/state/desktopCliCommand.test.ts",
      'expect(message).toBe("The t3 command is unavailable.")',
    ],
    ["apps/server/package.json", '"name": "t3"'],
    ["apps/server/src/provider/CodexProvider.ts", 'const CODEX_CLIENT_NAME = "T3 Code";'],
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
  ] as const;
  const added = [...required, ...allowed].map(([path, text], i) => ({ path, line: i + 1, text }));
  const report = auditBranding(added);
  expect(report.required.map(({ at }) => at)).toEqual(
    required.map(([path], i) => path + ":" + (i + 1)),
  );
  expect(
    report.source.some(({ at }) => at.startsWith(".github/ISSUE_TEMPLATE/via-triage.yml:")),
  ).toBe(true);
});

it("classifies paths", () => {
  expect(
    [
      "apps/server/src/cli/browser.test.ts",
      "packages/ssh/src/launcherTestHarness.ts",
      "apps/server/src/orchestration-v2/testkit/fixtures/simple/a.ndjson",
      "apps/web/src/components/Chat.browser.test.tsx",
      "apps/server/src/cloud/bootService.ts",
      "apps/server/src/update/LatestVersion.ts",
    ].map(isTestPath),
  ).toEqual([true, true, true, true, false, false]);
  expect(
    [
      "docs/guide.md",
      "apps/web/src/i18n/translations/ko.json",
      "apps/mobile/src/app.tsx",
      "apps/web/src/components/clerk/A.tsx",
      "apps/docs/x",
      ".task-cache.json",
      "scripts/npm-launcher/t3.mjs",
      ".github/workflows/deploy-relay.yml",
      "apps/server/src/mobileDevice/DeviceControl.ts",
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
    "apps/web/src/components/clerk/",
    undefined,
    ".task-cache.json",
    "scripts/npm-launcher/",
    ".github/workflows/deploy-relay.yml",
    undefined,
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
      legacyProvider: "npm:@t3tools/provider-opencode@1",
      "@cursor/sdk": "1",
      "@t3tools/provider-acp": "workspace:*",
    },
  });
  expect(restrictedDependencies(base, head)).toEqual([
    "@clerk/react",
    "react-native",
    "cache",
    "legacyProvider",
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

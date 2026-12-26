// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone report over local git objects.
// Audit of an upstream release merge: branding leftovers, excluded-feature
// resurrection, migration id shifts, new English UI literals, and delete/modify cases.
//
//   node scripts/audit-upstream-merge.ts --base <sha> --upstream <sha> [--head <tree-ish>] [--check-integration] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { fromYaml } from "@liverary/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { auditNativeBuild } from "./audit-upstream-native.ts";
import { rewriteLiveraryNames } from "./liverary-names.ts";
import { diffHunkLines, partialResolutions } from "./lib/upstream-merge-hunks.ts";
import {
  requiredKoreanCorrections,
  unchangedTranslationContext,
} from "./lib/upstream-korean-corrections.ts";

export interface AddedLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

interface BrandingFinding {
  readonly at: string;
  readonly patterns: string[];
  readonly comment: boolean;
  readonly text: string;
}

const CLI_HINT =
  /(?<![\w./-])t3 (?:service|connect|pair|serve|doctor|config|project|thread|auth|update|login|browser|ssh|wsl|up|workflow|triage|environment|--[\w-]+)\b/;

// Restrict this to declarations. Old installation keys and protocol names also occur in values.
const PRODUCT_DECLARATION =
  /^\s*(?:(?:export|default|declare|abstract|async|public|static)\s+)*(?:const|let|var|function\*?|class|interface|type|enum)\s+((?:\w+_)?T3_\w+|(?:\w*[a-z]T3|[Tt]3)(?:code)?(?:[A-Z]\w*)?)\b/;
const PRODUCT_IDENTIFIER = /\b(?:\w*[a-z]T3(?:code)?(?:[A-Z]\w*)?|[Tt]3(?:code)?[A-Z]\w*)\b/;
const INTERNAL_PRODUCT_MARKER = /\b__t3(?:code|_)/i;
const ACP_OPTION = /\b_t3\/(?:session-mode|empty)\b/;
const SCRIPT_NAME = /@@T3_\w+@@|\bt3_\w+\(\)\s*\{|(?:^\s*|\bset\s+"?)t3_\w+=|%t3_\w+%/i;

export const brandingPatterns: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }> = [
  { id: "workspace package", pattern: /@t3tools\//i },
  { id: "product declaration", pattern: PRODUCT_DECLARATION },
  { id: "product identifier", pattern: PRODUCT_IDENTIFIER },
  { id: "T3 Code", pattern: /\bT3 Code\b/i },
  { id: "T3's", pattern: /\bT3's\b/ },
  { id: "t3code", pattern: /\bt3code\b/i },
  { id: ".t3 path", pattern: /(?<![\w.-])\.t3(?![\w-])/ },
  { id: "t3 executable", pattern: /(?<=["'`/\\])t3(?:\.exe|\.cmd|\.sh)?(?=["'`]|$)/ },
  { id: "t3 script", pattern: /-t3\.(?:sh|cmd|ps1|exe)\b/ },
  { id: "t3 version label", pattern: /\bt3@(?=\$?\{|\d)/ },
  { id: "t3 branch prefix", pattern: /["'`]t3\/(?=\$\{|[a-f\d]{8}\b)/ },
  { id: "t3 generated name", pattern: /\bt3-(?=[a-z$`"'])|\bt3\/pr-/i },
  { id: "internal product marker", pattern: INTERNAL_PRODUCT_MARKER },
  { id: "ACP option", pattern: ACP_OPTION },
  { id: "legacy config example", pattern: /<code\b[^>]*>t3\.json<\/code>/ },
  { id: "versions/<v>/t3", pattern: /\bversions\/[^/\s"'`]+\/t3\b/ },
  { id: "com.t3tools", pattern: /\bcom\.t3tools\b/ },
  { id: "t3 CLI hint", pattern: CLI_HINT },
  { id: "T3 environment variable", pattern: /(?<![A-Za-z0-9_])T3(?:CODE)?_[A-Z]/ },
  { id: "t3 agent tool", pattern: /(?<![A-Za-z0-9])t3_[a-z]/ },
];

export const brandingAllowlist: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  { pattern: /\.t3code\/vcs\.json/g, reason: "legacy VCS selection reader" },
  { pattern: /\bT3 (?:Code for GitHub|Chat)\b/g, reason: "external product name" },
  { pattern: /\bpingdotgg\/t3code[\w./#-]*/g, reason: "upstream repository attribution" },
  { pattern: /[\w.@-]*\bt3\.codes\b[\w./#-]*/g, reason: "upstream schema/service URL" },
];

const integrationWorkspace = /^(?:provider|source-control|issue-tracker)-/;
const supportedIntegrationWorkspaces = new Set([
  "provider-acp",
  "provider-core",
  "provider-testing",
  "provider-antigravity",
  "provider-claude",
  "provider-codex",
  "source-control-core",
  "source-control-definitions",
  "source-control-testing",
  "source-control-github",
  "source-control-gitlab",
  "issue-tracker-github",
  "issue-tracker-gitlab",
]);

const isExcludedIntegration = (name: string) =>
  integrationWorkspace.test(name) && !supportedIntegrationWorkspaces.has(name);

export const excludedTrees = [
  "docs/",
  ".repos/",
  ".agents/skills/record-feature-clip/",
  "apps/docs/",
  "apps/marketing/",
  "apps/mobile/",
  "apps/mobile-nitro/",
  "apps/server/src/orchestration-v2/testkit/fixtures/pi_",
  "apps/web/src/components/onboarding/DesktopSignInStep.",
  "apps/web/vercel.ts",
  "apps/web/public/.well-known/assetlinks.json",
  "apps/web/public/.well-known/apple-app-site-association.json",
  "scripts/npm-launcher/",
  "scripts/build-npm-launcher.",
  "scripts/sync-reference-repos.",
  ".github/actions/eas-local-build/",
  ".github/workflows/relay-preview",
  ".github/workflows/desktop-macos-preview",
  ".github/scripts/check-nightly-release.",
  "assets/nightly/",
  "apps/desktop/src/app/DesktopClerk.",
  "apps/server/src/relay/",
  "apps/server/src/guest/",
  "apps/server/src/cloud/CloudLink",
  "apps/server/src/cloud/CliTokenManager",
  "apps/server/src/cloud/ManagedEndpointRuntime",
  "apps/server/src/cloud/ConnectReachability",
  "apps/server/src/cloud/alwaysOn.",
  "apps/server/src/telemetry/AnalyticsService",
  "apps/server/src/telemetry/FeatureUsage",
  "apps/server/src/telemetry/Identify",
  "apps/server/src/telemetry/ProviderUsageAnalytics",
  "apps/server/src/telemetry/ProviderDimensions.",
  "apps/server/src/telemetry/DelegatedTaskAnalytics",
  "packages/client-runtime/src/relay/",
  "packages/client-runtime/src/state/relay",
  "packages/client-runtime/src/state/steadyShells.",
  "packages/shared/src/relay",
  "packages/shared/src/telemetryId",
  "packages/shared/src/connectAuth",
  "apps/web/src/components/guest/",
  "infra/relay/",
  "infra/task-cache/",
  "packaging/aur/",
  "apps/web/src/components/clerk/",
];

const EXCLUDED_FILES = new Set([
  ".task-cache.json",
  ".github/workflows/deploy-relay.yml",
  ".github/workflows/publish-aur.yml",
  ".github/scripts/set-mobile-version.cjs",
  ".github/scripts/relay-state-output.test.cjs",
  "scripts/lib/reference-repos.ts",
  "scripts/whats-new-clip.ts",
  "scripts/resolve-nightly-release.ts",
  "apps/desktop/resources/dmg/dmg-background-nightly.svg",
  "packages/client-runtime/src/welcomeMotion.ts",
]);
const MOBILE_TOOL = /^(?:scripts|\.github\/(?:scripts|workflows))\/mobile-/;
const MOBILE_CLIENT_TOOL =
  /^(?:scripts\/mobile-(?:audit|behavior|e2e|native-client|native-static-check|showcase)|\.github\/workflows\/mobile-(?:android-apk|dev-client|eas|fingerprint|showcase)|\.github\/scripts\/mobile-(?:ios-preview|preview-comment))[./-]/;
const RESTRICTED_DEPENDENCY =
  /^(?:@clerk\/|expo(?:$|-)|@expo(?:\/|-)|react-native(?:$|-)|@react-native(?:\/|-)|@(?:t3tools|liverary)\/task-cache$|t3code-relay$)/;
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__|testkit|fixtures|e2e)\/|\.(?:test|spec|story)\.[cm]?[jt]sx?$|TestHarness\.[cm]?[jt]sx?$/i;
const MIGRATIONS_FILE = "apps/server/src/persistence/Migrations.ts";

export const brandingSkippedPaths: ReadonlyArray<{
  readonly prefix: string;
  readonly reason: string;
}> = [
  {
    prefix: ".github/",
    reason: "fork automation and release request kept from the pre-merge fork",
  },
  { prefix: "AGENTS.md", reason: "fork-owned maintenance rules" },
  { prefix: "CLAUDE.md", reason: "fork-owned maintenance rules" },
  { prefix: "patches/", reason: "dependency patch attribution comments" },
];

export const isTestPath = (path: string) => TEST_PATH.test(path);

const isBrandingSkipped = (path: string) =>
  !/^\.github\/(?:ISSUE_TEMPLATE|triage)\//.test(path) &&
  brandingSkippedPaths.some(({ prefix }) => path.startsWith(prefix));

export function excludedTreeOf(path: string) {
  if (EXCLUDED_FILES.has(path) || MOBILE_CLIENT_TOOL.test(path)) return path;
  const workspace = /^packages\/([^/]+)\//.exec(path);
  if (workspace && isExcludedIntegration(workspace[1]!)) return workspace[0];
  return excludedTrees.find((tree) => path.startsWith(tree));
}

export function isExcludedSharedField(path: string, text: string) {
  if (!path.startsWith("packages/") || isTestPath(path)) return false;
  const field = /^\s*(?:readonly\s+)?(\w+)\??\s*:/.exec(text)?.[1];
  return (
    field === "clerkPublishableKey" ||
    field === "clerkJwtTemplate" ||
    ((field === "connectConfig" || field === "relayUrl") &&
      path === "packages/contracts/src/ipc.ts") ||
    (field === "alwaysOn" && path === "packages/contracts/src/environment.ts") ||
    (field === "pendingGuestMessageCount" && path.startsWith("packages/contracts/src/")) ||
    ((field === "confirmedResumes" || field === "pairedOver") &&
      path.startsWith("packages/client-runtime/src/connection/"))
  );
}

export function parseAddedLines(diff: string): AddedLine[] {
  const added: AddedLine[] = [];
  let line = 0;
  for (const { path, line: raw } of diffHunkLines(diff)) {
    if (raw.startsWith("@@ ")) {
      line = Number(/\+(\d+)/.exec(raw)?.[1] ?? 0);
    } else if (raw.startsWith("+")) {
      added.push({ path, line, text: raw.slice(1) });
      line++;
    } else if (raw.startsWith(" ")) {
      line++;
    }
  }
  return added;
}

export function brandingMatches(text: string): string[] {
  let stripped = text;
  for (const { pattern } of brandingAllowlist) stripped = stripped.replace(pattern, " ");
  const matches = brandingPatterns
    .filter(({ pattern }) => pattern.test(stripped))
    .map(({ id }) => id);
  // Output checks also cover compound spellings with no standalone product token.
  if (
    !matches.length &&
    [...PRODUCT_OUTPUTS, ...RUNTIME_NAMES].some((pattern) => pattern.test(stripped))
  )
    matches.push("product output");
  // Check declarations before the allowlist can hide local shell names as MCP tool IDs.
  if (SCRIPT_NAME.test(text)) matches.push("script name");
  if (!matches.length && /(?<![\w./-])t-?3(?![\w/-]|\.\w)/i.test(stripped)) matches.push("T3 name");
  return matches;
}

// Match archive creation, leaving legacy download names and WSL input aliases readable.
const BUILD_ARCHIVE_NAME = /^\s*(?:return\s+|const\s+\w+\s*=\s*)?`t3(?:code)?-\$\{/i;
const FORK_DEFAULTS: Readonly<Record<string, RegExp>> = {
  "scripts/build-cli-archive.ts": BUILD_ARCHIVE_NAME,
  "scripts/build-desktop-artifact.ts": BUILD_ARCHIVE_NAME,
  "packages/shared/src/cliRelease.ts": /\bconst\s+stem\s*=\s*`t3(?:code)?-\$\{/i,
  "apps/desktop/package.json": /"productName"\s*:\s*"t3(?: ?code)?"/i,
  "apps/desktop/src/app/DesktopConfig.ts": /^\s*\w*[a-z]T3[A-Z]\w*\s*:/,
  "apps/desktop/src/wsl/DesktopWslEnvironment.ts": /["'`]t3Home(?=[:'"`])/,
  "apps/server/package.json":
    /"t3(?:code)?"\s*:\s*"(?:\.\/)?(?:dist|bin)\/[^"]+"|"name"\s*:\s*"t3(?:code)?"/i,
  "apps/server/src/binCli.ts": /\bCommand\.make\(["']t3["']/,
  "apps/web/src/branding.ts": /\bAPP_BASE_NAME\b.*["']t3(?: ?code)?["']/i,
  "packages/shared/src/git.ts": /\bWORKTREE_BRANCH_PREFIX\s*=\s*["'`]t3(?:code)?["'`]/i,
  "apps/server/src/cloud/bootService.ts": /^\s*(?:install|restart):\s*["']t3 service\b/,
  "apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx":
    /\bNEW_FILE\s*=.*\bworkflow\b.*\}\s*=\s*T3\b/,
  "packages/provider-core/src/server/ProviderAdapter.ts":
    /^\s*\w*[a-z]T3(?:[A-Z]\w*)?\??\s*:\s*Schema\./,
  "packages/provider-core/src/server/runtimeInstructions.ts":
    /you are running in T3(?: Code)? through the /i,
};

const INSTRUCTION_SURFACE =
  /^(?:apps\/(?:web|desktop)\/src\/(?:.*\.[jt]sx?|i18n\/translations\/(?:en|ko)\.json)|apps\/server\/(?:(?:src\/cli|integration)\/.*|src\/binCli)\.ts|packages\/provider-core\/src\/server\/runtimeInstructions\.ts|scripts\/(?:metrics|scenarios)\/.*\.ts|skills\/[^/]+\/SKILL\.md|\.cursor\/rules\/.*\.mdc)$/;
const REFERENCE_CONTEXT =
  /\b(?:upstream|legacy|compatibility|formerly|deprecated)\b|원본|업스트림|레거시|호환|이전 버전|T3 Code (?:releases?\b|repository|version|feature integration|기능 반영|정식 릴리스|저장소|버전)|T3 Code .*\btag\b.*Liverary/i;
const CLI_EXAMPLE =
  /<code\b[^>]*>\s*t3(?:\s+[^<]+)?\s*<\/code>|\b(?:[Rr]un|[Uu]se|[Tt]ype|[Ee]nter) (?:\\?`t3(?:\\?`|\s)|t3 (?=[a-z-]))|^\s*(?:\$ )?t3 (?:[a-z][\w-]*|--[\w-]+)\b/;
const APP_COPY =
  /(?<![\w.-])T3 ?Code\b(?! for GitHub)|\bT3's\b|\bt3@\{version\}|\b[Tt]he t3 command\b|\bFailed to load the t3 command state\b/;
const UI_NAME = /(?<![\w./-])T-?3(?![\w/-]|\.\w| (?:Chat|Connect|Custom|Code for GitHub)\b)/;

const TEMPORARY_NAMES = [
  /\b(?:prefix|tempPrefix)\s*[:=]\s*["'`]\.?(?:tmp_objdir-)?t3(?:code)?-/i,
  /\b(?:mkdtemp(?:Sync)?|makeTempDir(?:ectory)?(?:Scoped)?|tmpdir|mktemp)\b.*["'`\s]\.?t3(?:code)?-[\w-]+-["'`$]|\bmktemp -t t3-/i,
];

// Check the values we emit, not similarly named protocol fields and persisted keys.
const PRODUCT_OUTPUTS = [
  ...TEMPORARY_NAMES,
  /\b(?:logo|icon|summaryToolIcon)\??\s*:\s*["'\x60]t3-code["'\x60]/,
  /\bt-?3(?:-?code)?:\/\//i,
  /\bt3code\/moved\/|\bacp-server-t3-|\bt3-(?:thread-popout:|(?:thread-find|file-find|assistant-citation|read-aloud|tree-icon|file-icon)\b)/,
  /\bhomedir\(\),\s*["']\.t3["'],\s*["']frontend-keys["']/,
  /\braisedByT3\b/,
  /\bt3(?:code)?-(?:resource-monitor|apple-speech|browser-secret|(?:hyprland|kde)-snap-shot)\b/i,
  /\b(?:DESKTOP_SCHEME|schemes?)["']?\s*[:=]\s*\[?\s*["'`]t3(?:code)?["'`]/i,
  /["'`]com\.t3tools\.t3code(?:\.dev)?["'`]/i,
  // Names registered with the operating system, which an installed T3 Code also uses.
  /\bapp-t3code\b|\b90-t3code-protect\b|\bt3tools[./](?:T3Code[./])?KdeCapture\b|\bX-T3Code-Capture-Helper\b/,
  /\bhomedir\(\),\s*["']\.t3["'],\s*["']device["']|(?:\$HOME\/|["'])\.t3\/device\b/,
  /\b(?:TERM_PROGRAM|user-agent|userAgent|DISPLAY)["']?\s*[:=]\s*["'`]t3(?: ?code)?(?:["'`/]|$)/i,
  /\b[Tt]3[Cc]ode(?:CommitHash|WebAuthn)\b/,
  INTERNAL_PRODUCT_MARKER,
  /\b\w*Liverary\w*\s*=\s*Effect\.fn\(\s*["'\x60][\w.]*[a-z]T3[A-Z]\w*/,
  /\[(?:t3|t3code)\]|\bt3code\.preparedServerCache\b/i,
  /\.cache\/t3(?:code)?\/|["'`]t3(?:code)?["'`],\s*["'`]compile-cache["'`]/i,
  /["'`]t3(?:code)?-(?:pr-body|(?:handoff|checkpoint|commit|review)-index|ssh-askpass|startup-warmup)\b|\.t3-(?:setup|refresh)\b/i,
  /["'`]t3(?:code)?\/(?:pr-|\$\{)|\bt3-[\w-]+\.(?:localhost|test)\b/i,
  /\b(?:worldName|\w+_WORLD|\w+_BRANCH|library|kernel32|KERNEL32|user32|USER32|SOCKET)\s*[:=]\s*["'`]t3(?:code)?-/,
  /--t3(?:code)?-|data-t3(?:code)?-(?:annotation|recording)-|\bt3code-preview-ephemeral-/i,
  /["'`]t3-(?:agent|claude|acp-cgroup-wrapper|create-\$\{)|-t3\.(?:sh|cmd|ps1|exe)\b/,
];

// Names a running T3 Code also sets or reads. Liverary uses its own for all of these.
const RUNTIME_NAMES = [
  /(?<![A-Za-z0-9_])T3(?:CODE)?_[A-Z]/,
  /(?<![A-Za-z0-9])t3_[a-z]/,
  /["'`]t3-code(?:-direct)?["'`]|\bmcp(?:_servers\.|_{1,2})t3[-_]?code/,
  /\bt3-(?:merge-base|pull-request|snap-shot-)|["'`]t3code-(?:server|desktop|web)["'`]/,
  /["']service\.namespace["']\s*:\s*["']t3code["']/,
  // Stored state, Git refs, message links and the endpoints between machines.
  /["'`](?:t3code[:.]|t3[.:])(?!\/\/)(?=[a-z])(?!(?:codes|ts|json|project|service|sh|exe|cmd)\b)|\bpersist:t3code-/,
  /\brefs\/t3(?:code)?\b|["'`]t3code\/moved\//,
  /\.well-known\/t3\/|\bx-t3(?:code)?-|\burn:t3:/,
  /\bt3-(?:thread|context|citation):|\bt3-(?:mode-limit|sender-thread|link-expires-at|link-label|tool-exposure|direct-tools)\b/i,
  /\bt3McpApp\b|\bsnap-shot@t3\.codes\b|\bT3SnapShot\b/,
];
/** Files that read the old names from existing installs, conversations and repositories. */
const RUNTIME_NAME_READERS =
  /^(?:apps\/server\/src\/(?:cloud\/service(?:Protocol|Protection)|provider\/antigravityAuthSupport|provider\/Drivers\/ClaudeHome|persistence\/Migrations\/(?:081|098)_\w+|scheduledTasks\/webhookTemplate|storageCleanup|vcs\/VcsDriver)|packages\/shared\/src\/(?:assistantCitations|composerContextReferences|liveraryMcpToolPresentation|htmlRender|markdownHast|mcpApp|threadLinks)|packages\/provider-acp\/src\/server\/sessionConfig)(?:\.test)?\.ts$|^scripts\/audit-upstream-merge(?:\.test)?\.ts$/;

function requiresBrandingFix({ path, text }: AddedLine): boolean {
  if (!RUNTIME_NAME_READERS.test(path) && RUNTIME_NAMES.some((pattern) => pattern.test(text)))
    return true;
  const declaration = PRODUCT_DECLARATION.exec(text)?.[1];
  if (declaration && /\.[cm]?[jt]sx?$/.test(path)) return true;
  // Local configuration and view models own their field names. Protocol fields stay review-only.
  if (
    /^apps\/(?:desktop\/src\/app|server\/src\/resourceTelemetry|web\/src\/components)\//.test(
      path,
    ) &&
    /^\s*readonly\s+\w*[a-z]T3[A-Z]\w*\??\s*:/.test(text)
  )
    return true;
  if (SCRIPT_NAME.test(text) || FORK_DEFAULTS[path]?.test(text)) return true;
  // Newly generated eval paths use the installed product's home. Keep recorded upstream samples readable.
  if (
    path.startsWith("evals/") &&
    /\$\{home\}\/\.t3(?=\/|\x60)|\b(?:join|resolve)\(\s*home\s*,\s*["']\.t3["']/.test(text)
  )
    return true;
  // Through 2.3.1 this helper left an owner-specific host directory. Keep its lookup in the review report.
  if (
    path === "apps/server/src/device/sshDevice.raw.cjs" &&
    /^const legacyRoot = path\.join\(os\.homedir\(\), "\.t3", "device"\);$/.test(text.trim())
  )
    return false;
  if (PRODUCT_OUTPUTS.some((pattern) => pattern.test(text))) return true;
  if (/(?:\/vite[./]|^scripts\/lib\/)/.test(path) && /\bname:\s*["'`]t3(?:code)?:/i.test(text))
    return true;
  if (REFERENCE_CONTEXT.test(text)) return false;
  // Provider errors, tool titles and development launchers also display product copy.
  if (
    /^(?:apps\/(?:server|desktop)\/(?:src|scripts)|packages\/[^/]+\/src)\//.test(path) &&
    (APP_COPY.test(text) || /\bT3 thread\b/.test(text))
  )
    return true;
  if (!INSTRUCTION_SURFACE.test(path)) return false;
  if (path.endsWith(".json") && /(?<![\w./-])t-?3(?:code)?(?![\w/:-]|\.\w)/i.test(text))
    return true;
  return (
    CLI_EXAMPLE.test(text) ||
    APP_COPY.test(text) ||
    CLI_HINT.test(text) ||
    (/^apps\/(?:desktop|web)\//.test(path) && UI_NAME.test(text))
  );
}

// A binary asset or an empty file contributes no lines to the text diff.
const PRODUCT_PATH = /(?:^|[/._ -])t-?3(?:-?code)?(?=$|[/._ -])/i;

export function auditBranding(
  added: ReadonlyArray<AddedLine>,
  newPaths: ReadonlyArray<string> = [],
) {
  const source: BrandingFinding[] = [];
  const test: BrandingFinding[] = [];
  const required: BrandingFinding[] = [];
  for (const path of newPaths) {
    if (
      excludedTreeOf(path) ||
      isBrandingSkipped(path) ||
      (path.startsWith("apps/web/deps/") && path.endsWith(".tgz")) ||
      (!PRODUCT_PATH.test(path) && !PRODUCT_IDENTIFIER.test(path))
    )
      continue;
    const finding = { at: path, patterns: ["product path"], comment: false, text: "new file" };
    if (isTestPath(path) || path.endsWith(".testkit.ts")) test.push(finding);
    else source.push(finding);
    if (!(isTestPath(path) && path.endsWith("/t3.json"))) required.push(finding);
  }
  for (const entry of added) {
    if (excludedTreeOf(entry.path) || entry.path === "scripts/liverary-names.ts") continue;
    const internal =
      /t3/i.test(entry.text) && rewriteLiveraryNames(entry.path, entry.text) !== entry.text;
    if (!internal && isBrandingSkipped(entry.path)) continue;
    const patterns = brandingMatches(entry.text);
    if (internal && !patterns.length) patterns.push("internal name");
    // Only the compatibility constant owns this literal. Callers must select the actual file.
    const legacyFile =
      /^(?:apps|packages)\/[^/]+\/src\//.test(entry.path) &&
      /["'`]t3\.json["'`]/i.test(entry.text) &&
      !(
        entry.path === "packages/contracts/src/liveraryProjectFile.ts" &&
        /^\s*export const LEGACY_PROJECT_FILE_NAME = "t3\.json";\s*$/.test(entry.text)
      );
    if (legacyFile) patterns.push("legacy project file");
    if (!patterns.length) continue;
    const at = `${entry.path}:${entry.line}`;
    const text = entry.text.trim();
    const comment = /^(?:\/\/|\/\*|\{\/\*|\*|#)/.test(text);
    const isTest = isTestPath(entry.path) || entry.path.endsWith(".testkit.ts");
    const finding = { at, patterns, comment, text };
    (isTest ? test : source).push(finding);
    if (internal) {
      required.push(finding);
      continue;
    }
    if (comment) {
      if (
        /^(?:apps|packages|evals)\//.test(entry.path) &&
        !REFERENCE_CONTEXT.test(text) &&
        /\bT3(?:'s)? (?:home|tools?|threads?|turns?|server|client|workspace|app|process|session|settings)\b/i.test(
          text,
        )
      )
        required.push(finding);
      continue;
    }
    // Application and package tests create real temporary paths. Keep protocol fixtures
    // and the audit's own negative examples for review.
    const obsoleteOption =
      /^(?:apps|packages)\//.test(entry.path) &&
      ACP_OPTION.test(text) &&
      !/^packages\/provider-acp\/src\/server\/sessionConfig(?:\.test)?\.ts$/.test(entry.path);
    const needsFix =
      obsoleteOption ||
      (isTest
        ? /^(?:apps|packages)\//.test(entry.path) &&
          TEMPORARY_NAMES.some((pattern) => pattern.test(text))
        : legacyFile || requiresBrandingFix(entry));
    if (needsFix) required.push(finding);
  }
  return { required, source, test };
}

const UI_ATTRIBUTE =
  /\b(?:aria-label|title|placeholder|label)=(?:\{\s*)?(["'`])([^"'`{}]+)\1|\b(?:label|title|placeholder)\s*:\s*(["'`])([^"'`{}]+)\3/g;
const DESKTOP_ERROR_MESSAGE = /\b(?:reportStartupFailure|showErrorBox)\(\s*(["'`])(.+?)\1/g;
const JSX_TEXT = /(?<![=-])>\s*([^<>{}]+?)\s*</g;
const BARE_TEXT_LINE = /^\s*([A-Z][A-Za-z']*(?: [A-Za-z'][\w'-]*)*[.!?…]?)\s*$/;

export function isEnglishUiText(value: string): boolean {
  const text = value.trim();
  if (!/^[A-Za-z]/.test(text) || !/[A-Za-z]{2,}/.test(text) || /[가-힣]/.test(text)) return false;
  if (/^[A-Z0-9_]+$/.test(text) || text === "Liverary") return false;
  if (!text.includes(" ")) return /^[A-Z][a-z]+$/.test(text);
  return !/^[\w.:/-]+$/.test(text) && !/[=;()[\]]|=>|&&|\|\|/.test(text);
}

export function uiLiterals(path: string, text: string): string[] {
  const found: string[] = [];
  if (path.startsWith("apps/desktop/src/")) {
    // A diagnostic in parentheses can follow the localized message.
    for (const match of text.matchAll(DESKTOP_ERROR_MESSAGE)) {
      const message = match[2] ?? "";
      if (isEnglishUiText(message.split(" (")[0] ?? "")) found.push(message);
    }
  }
  for (const match of text.matchAll(UI_ATTRIBUTE)) {
    const value = match[2] ?? match[4] ?? "";
    if (isEnglishUiText(value)) found.push(value);
  }
  if (path.endsWith(".tsx")) {
    for (const match of text.matchAll(JSX_TEXT)) {
      if (isEnglishUiText(match[1] ?? "")) found.push(match[1] ?? "");
    }
    const bare = BARE_TEXT_LINE.exec(text)?.[1];
    if (bare && bare.includes(" ") && isEnglishUiText(bare)) found.push(bare);
  }
  return [...new Set(found)];
}

export const isUiSourcePath = (path: string) =>
  !isTestPath(path) &&
  ((path.startsWith("apps/web/src/") && path.endsWith(".tsx")) ||
    (path.startsWith("apps/desktop/src/") && /\.tsx?$/.test(path)));

type MigrationEntry = readonly [name: string, id: number];

export function parseMigrationEntries(source: string): MigrationEntry[] {
  return Array.from(
    source.matchAll(/^\s*\[\s*(\d+),\s*["']([^"']+)["']/gm),
    (match) => [match[2]!, Number(match[1])] as const,
  );
}

export function auditMigrationRegistrations(
  before: MigrationEntry[],
  base: MigrationEntry[],
  upstream: MigrationEntry[],
  head: MigrationEntry[],
) {
  const required: string[] = [];
  const baseByName = new Map(base);
  const headByName = new Map<string, number>();
  const headById = new Map<number, string>();
  const duplicateIds = new Set<number>();
  const highestRecorded = Math.max(0, ...baseByName.values());
  for (const [name, id] of head) {
    if (headById.has(id)) {
      duplicateIds.add(id);
      required.push(`Duplicate ID ${id}: ${headById.get(id)}, ${name}`);
    }
    if (headByName.has(name))
      required.push(`Duplicate name ${name}: ${headByName.get(name)}, ${id}`);
    if (id <= highestRecorded && !baseByName.has(name)) {
      required.push(
        `New registration ${id} ${name} must follow the pre-merge maximum ${highestRecorded}`,
      );
    }
    headById.set(id, name);
    headByName.set(name, id);
  }
  for (const [name, id] of base) {
    if (!head.some(([headName, headId]) => headName === name && headId === id)) {
      required.push(`Restore the pre-merge registration ${id} ${name}`);
    }
  }
  const beforeByName = new Map(before);
  const upstreamByName = new Map(upstream);
  let nextId = Math.max(highestRecorded, ...headById.keys()) + 1;
  let precedingNewId = highestRecorded;
  const upstreamAdded = upstream
    .filter(([name]) => !beforeByName.has(name))
    .sort(([, left], [, right]) => left - right)
    .map(([name, upstreamId]) => {
      const headId = headByName.get(name) ?? null;
      let suggestedId = null;
      if (!baseByName.has(name)) {
        if (headId !== null && headId > highestRecorded && headId < precedingNewId) {
          required.push(
            `Move ${headId} ${name} after ${precedingNewId} to keep upstream migration order`,
          );
        }
        if (headId === null || headId <= precedingNewId || duplicateIds.has(headId)) {
          suggestedId = Math.max(nextId, upstreamId);
          nextId = suggestedId + 1;
        }
        if (headId !== null) precedingNewId = suggestedId ?? headId;
      }
      return { name, upstreamId, headId, suggestedId };
    });
  const forkOnly = head
    .filter(([name]) => !upstreamByName.has(name))
    .map(([name, id]) => ({ name, id }));
  return { required, upstreamAdded, forkOnly };
}

export function workspaceManifests(changed: string[], config: typeof Workspace.Type) {
  const patterns = config.packages ?? [];
  const included = patterns.filter((pattern) => !pattern.startsWith("!"));
  const excluded = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  return changed.filter((file) => {
    if (file === "package.json") return true;
    if (NodePath.posix.basename(file) !== "package.json") return false;
    const matches = (pattern: string) =>
      NodePath.posix.matchesGlob(NodePath.posix.dirname(file), pattern);
    return included.some(matches) && !excluded.some(matches);
  });
}

export function restrictedDependencies(basePackage: string, headPackage: string): string[] {
  const names = (source: string) => {
    if (source === "") return new Set<string>();
    const manifest = JSON.parse(source) as Record<string, Record<string, string> | undefined>;
    const fields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
    return new Set(
      fields.flatMap((field) =>
        Object.entries(manifest[field] ?? {})
          .filter(([name, spec]) => isRestrictedDependency(name, spec))
          .map(([name]) => name),
      ),
    );
  };
  const base = names(basePackage);
  return [...names(headPackage)].filter((name) => !base.has(name));
}

const excludedProviderSdks = new Set([
  "@cursor/sdk",
  "@muse-code/sdk",
  "@opencode-ai/sdk",
  "@opencode/client",
  "@opencode/protocol",
  "@opencode/schema",
]);

function isRestrictedPackage(name: string) {
  const workspace = /^@(?:liverary|t3tools)\/(.+)$/.exec(name)?.[1];
  return (
    RESTRICTED_DEPENDENCY.test(name) ||
    excludedProviderSdks.has(name) ||
    (workspace !== undefined && isExcludedIntegration(workspace))
  );
}

function isRestrictedDependency(name: string, version: unknown) {
  if (isRestrictedPackage(name)) return true;
  if (typeof version !== "string" || !/^(?:npm|workspace):/.test(version)) return false;
  return isRestrictedPackage(version.slice(version.indexOf(":") + 1).replace(/@[^@/]*$/, ""));
}

const WorkspaceVersions = Schema.optional(Schema.Record(Schema.String, Schema.Unknown));
const Workspace = Schema.Struct({
  packages: Schema.optional(Schema.Array(Schema.String)),
  catalog: WorkspaceVersions,
  overrides: WorkspaceVersions,
});
export const readWorkspaceConfig = Schema.decodeUnknownSync(fromYaml(Workspace));

export function restrictedWorkspaceDependencies(
  base: typeof Workspace.Type,
  candidate: typeof Workspace.Type,
) {
  const declarations = (config: typeof Workspace.Type) => {
    const entries = new Set<string>();
    for (const section of ["catalog", "overrides"] as const) {
      for (const [selector, version] of Object.entries(config[section] ?? {})) {
        const name = selector
          .split(">")
          .at(-1)!
          .replace(/@[^@/]+$/, "");
        if (version !== "-" && isRestrictedDependency(name, version))
          entries.add(`${section} ${selector}`);
      }
    }
    return entries;
  };
  const previous = declarations(base);
  return [...declarations(candidate)].filter((entry) => !previous.has(entry));
}

function git(args: ReadonlyArray<string>, allowMissing = false): string {
  const result = NodeChildProcess.spawnSync("git", ["-c", "core.quotePath=false", ...args], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.status !== 0) {
    if (allowMissing && args[0] === "grep" && result.status === 1) return "";
    if (
      allowMissing &&
      args[0] === "show" &&
      /^fatal: path '.+' (?:does not exist in|exists on disk, but not in) '.+'\s*$/.test(
        result.stderr,
      )
    )
      return "";
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.error?.message}`);
  }
  return result.stdout;
}

const listTree = (rev: string) =>
  new Set(git(["ls-tree", "-r", "--name-only", "-z", rev]).split("\0").filter(Boolean));

const showFile = (rev: string, path: string) => git(["show", `${rev}:${path}`], true);

const releaseRequestPath = ".github/liverary-release.json";

export function auditUpstreamSource(
  upstreamSha: string,
  upstreamTags: readonly string[],
  source: { tag: string; sha: string },
  request?: { upstream_tag: string; upstream_sha: string },
) {
  const required: string[] = [];
  if (
    !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(source.tag) ||
    source.sha !== upstreamSha ||
    !upstreamTags.includes(source.tag)
  ) {
    required.push(
      "Match .github/liverary-upstream.json to a fetched upstream/<stable tag> pointing at the merged commit",
    );
  }
  if (request && (request.upstream_tag !== source.tag || request.upstream_sha !== source.sha)) {
    required.push("Align the release request with the upstream tag and commit embedded in the app");
  }
  return required;
}

function changedFiles(from: string, to: string) {
  const fields = git(["diff", "--name-status", "--no-renames", "-z", from, to]).split("\0");
  const changed = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changed.push({ status: fields[i]!, path: fields[i + 1]! });
  }
  return changed;
}

type Changes = ReturnType<typeof changedFiles>;

// Review only. A deliberate replacement looks the same as a lost change in Git.
export function oneSidedResolutions({
  fork,
  upstream,
  fromFork,
  fromUpstream,
}: {
  fork: Changes;
  upstream: Changes;
  fromFork: Changes;
  fromUpstream: Changes;
}) {
  const forkStatus = new Map(fork.map(({ path, status }) => [path, status]));
  const differsFromFork = new Set(fromFork.map(({ path }) => path));
  const differsFromUpstream = new Set(fromUpstream.map(({ path }) => path));
  const rows = [];
  for (const { path, status } of upstream) {
    const local = forkStatus.get(path);
    if (local === undefined) continue;
    // Both different means a combined edit or deletion. Both equal means the sides agree.
    if (differsFromFork.has(path) === differsFromUpstream.has(path)) continue;
    const kept = differsFromFork.has(path) ? "upstream" : "fork";
    // Upstream changes missing from the fork are already listed in deleteModify.
    if (local === "D" && kept === "fork") continue;
    const deletedBy = local === "D" ? "fork" : status === "D" ? "upstream" : undefined;
    rows.push({ path, kept, deletedBy });
  }
  return rows;
}

interface Catalogs {
  en: Record<string, unknown>;
  ko: Record<string, unknown>;
}

export function upstreamKoreanDifferences(fork: Catalogs, upstream: Catalogs) {
  const keysByEnglish = new Map<string, string[]>();
  for (const [key, english] of Object.entries(upstream.en)) {
    const source = JSON.stringify(english);
    const translated = upstream.ko[key];
    if (translated == null || translated === "" || JSON.stringify(translated) === source) continue;
    const keys = keysByEnglish.get(source);
    if (keys) keys.push(key);
    else keysByEnglish.set(source, [key]);
  }
  return Object.entries(fork.en).flatMap(([key, english]) => {
    const keys = keysByEnglish.get(JSON.stringify(english));
    if (!keys) return [];
    const candidates = keys.includes(key) ? [key] : keys;
    const values = candidates.map((candidate) => upstream.ko[candidate]);
    const local = fork.ko[key];
    if (values.some((value) => NodeUtil.isDeepStrictEqual(value, local))) return [];
    return [{ key, english, local, upstream: values }];
  });
}

function readCatalogs(rev: string, app: string): Catalogs {
  const read = (locale: string) =>
    JSON.parse(showFile(rev, `apps/${app}/src/i18n/translations/${locale}.json`) || "{}");
  return { en: read("en"), ko: read("ko") };
}

export function audit(options: { base: string; upstream: string; head: string }) {
  const { base, upstream, head } = options;
  const mergeBase = git(["merge-base", base, upstream]).trim();
  // Git for Windows can try to extract text from binary fixtures such as locked Office files.
  const diffArgs = [
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--inter-hunk-context=0",
    "-U0",
  ];
  const added = parseAddedLines(git([...diffArgs, base, head]));
  const at = ({ path, line }: AddedLine) => `${path}:${line}`;

  const changed = changedFiles(base, head);
  // The last published request can predate several source-only merges.
  const upstreamSha = git(["rev-parse", "--verify", `${upstream}^{commit}`]).trim();
  const upstreamTags = git(["tag", "--list", "upstream/v*", "--points-at", upstreamSha])
    .trim()
    .split("\n")
    .map((tag) => tag.slice("upstream/".length));
  const upstreamSource = auditUpstreamSource(
    upstreamSha,
    upstreamTags,
    JSON.parse(showFile(head, ".github/liverary-upstream.json") || "{}"),
    changed.some(({ path }) => path === releaseRequestPath)
      ? JSON.parse(showFile(head, releaseRequestPath) || "{}")
      : undefined,
  );
  const present = changed.filter(({ status }) => status !== "D");
  const branding = auditBranding(
    added,
    present.filter(({ status }) => status === "A").map(({ path }) => path),
  );
  const excludedPaths = present.filter(({ path }) => excludedTreeOf(path));
  const sharedFields = added
    .filter(({ path, text }) => isExcludedSharedField(path, text))
    .map((entry) => ({ at: at(entry), text: entry.text.trim() }));
  const mobileTooling = present.filter(
    ({ path }) => MOBILE_TOOL.test(path) && !MOBILE_CLIENT_TOOL.test(path),
  );
  const workspacePath = "pnpm-workspace.yaml";
  const workspace = readWorkspaceConfig(showFile(head, workspacePath) || "{}");
  const manifests = workspaceManifests(
    present.map(({ path }) => path),
    workspace,
  );
  const dependencies = manifests.flatMap((file) =>
    restrictedDependencies(showFile(base, file), showFile(head, file)).map((name) => ({
      file,
      name,
    })),
  );
  if (present.some(({ path }) => path === workspacePath)) {
    const names = restrictedWorkspaceDependencies(
      readWorkspaceConfig(showFile(base, workspacePath) || "{}"),
      workspace,
    );
    dependencies.push(...names.map((name) => ({ file: workspacePath, name })));
  }
  const nightly = added
    .filter(
      ({ path, text }) =>
        /^apps\/(?:desktop|web)\/src\//.test(path) && !isTestPath(path) && /nightly/i.test(text),
    )
    .map((entry) => ({ at: at(entry), text: entry.text.trim() }));

  const upstreamMigrations = parseMigrationEntries(showFile(upstream, MIGRATIONS_FILE));
  const headMigrations = parseMigrationEntries(showFile(head, MIGRATIONS_FILE));
  const registrations = auditMigrationRegistrations(
    parseMigrationEntries(showFile(mergeBase, MIGRATIONS_FILE)),
    parseMigrationEntries(showFile(base, MIGRATIONS_FILE)),
    upstreamMigrations,
    headMigrations,
  );
  const nameById = (entries: MigrationEntry[]) => new Map(entries.map(([name, id]) => [id, name]));
  const upstreamNameById = nameById(upstreamMigrations);
  const headNameById = nameById(headMigrations);
  const literalPattern = /toMigrationInclusive:\s*(\d+)/;
  const allLiterals = git(["grep", "-n", "-E", "toMigrationInclusive:\\s*[0-9]+", head], true)
    .split("\n")
    .filter(Boolean)
    .map((row) =>
      row
        .slice(head.length + 1)
        .split(":")
        .slice(0, 2)
        .join(":"),
    );
  const addedLiterals = added.flatMap((entry) => {
    const value = Number(literalPattern.exec(entry.text)?.[1] ?? NaN);
    if (Number.isNaN(value)) return [];
    const upstreamName = upstreamNameById.get(value) ?? null;
    const headName = headNameById.get(value) ?? null;
    return [
      {
        at: at(entry),
        value,
        headName,
        upstreamName,
        ambiguous: upstreamName !== null && headName !== null && upstreamName !== headName,
      },
    ];
  });

  const uiText = added.flatMap((entry) => {
    if (!isUiSourcePath(entry.path)) return [];
    const literals = uiLiterals(entry.path, entry.text);
    return literals.length === 0 ? [] : [{ at: at(entry), literals }];
  });

  const headTree = listTree(head);
  const upstreamChanges = changedFiles(mergeBase, upstream);
  const fork = changedFiles(mergeBase, base);
  const fromUpstream = changedFiles(upstream, head);
  const revisions = { fork: base, upstream, head };
  // Whole-file choices and deletions already have their own sections.
  const modified = (changes: Changes) =>
    new Set(changes.filter((entry) => entry.status === "M").map((entry) => entry.path));
  const mixedPaths = modified(changed)
    .intersection(modified(fork))
    .intersection(modified(upstreamChanges))
    .intersection(modified(fromUpstream));
  const partial = partialResolutions(mixedPaths, (side) =>
    git([...diffArgs, mergeBase, revisions[side]]),
  );
  const native = auditNativeBuild(
    [...changed, ...upstreamChanges].map(({ path }) => path),
    headTree,
    (file) => showFile(head, file),
    (file) => showFile(upstream, file),
  );
  const catalogs = ["web", "desktop"].map((app) => ({
    app,
    candidate: readCatalogs(head, app),
    upstreamCatalog: readCatalogs(upstream, app),
    baseCatalog: readCatalogs(base, app),
    previousUpstream: readCatalogs(mergeBase, app),
  }));
  const baseTree = listTree(base);
  const deleteModify = upstreamChanges
    .filter(({ status, path }) => status !== "D" && !headTree.has(path))
    .map(({ status, path }) => ({
      path,
      upstreamChange: status === "A" ? "added" : "modified",
      deletedByMerge: baseTree.has(path),
      excluded: excludedTreeOf(path) !== undefined,
    }));

  return {
    revisions: { base, upstream, head, mergeBase },
    upstreamSource,
    branding,
    excluded: { paths: excludedPaths, sharedFields, dependencies, nightly, mobileTooling },
    migrations: {
      ...registrations,
      literalCount: allLiterals.length,
      allLiterals,
      addedLiterals,
    },
    uiText,
    korean: catalogs.flatMap(({ app, candidate, upstreamCatalog }) =>
      upstreamKoreanDifferences(candidate, upstreamCatalog).map((row) => ({
        app,
        ...row,
      })),
    ),
    requiredKorean: catalogs.flatMap(
      ({ app, previousUpstream, upstreamCatalog, baseCatalog, candidate }) =>
        requiredKoreanCorrections(
          previousUpstream,
          upstreamCatalog,
          baseCatalog,
          candidate,
          unchangedTranslationContext(app, upstream, head, git),
        ).map((row) => ({ app, ...row })),
    ),
    native,
    deleteModify,
    oneSided: oneSidedResolutions({
      fork,
      upstream: upstreamChanges,
      fromFork: changed,
      fromUpstream,
    }),
    partial,
  };
}

type Report = ReturnType<typeof audit>;

function formatReport(report: Report): string {
  const out: string[] = [];
  const section = (title: string, rows: ReadonlyArray<string>) => {
    out.push(`\n== ${title} (${rows.length})`);
    out.push(...rows.map((row) => `  ${row}`));
  };
  const {
    revisions,
    branding,
    excluded,
    migrations,
    uiText,
    korean,
    requiredKorean,
    native,
    deleteModify,
    oneSided,
    partial,
  } = report;
  out.push(
    `base ${revisions.base}  upstream ${revisions.upstream}  head ${revisions.head}  merge-base ${revisions.mergeBase}`,
  );
  section("Required upstream version fixes", report.upstreamSource);
  const brandingRow = ({ at, patterns, comment, text }: BrandingFinding) =>
    `${at}  [${patterns.join(", ")}]${comment ? " (comment)" : ""}  ${text}`;
  section(
    "1. Required fixes: use Liverary for product names and liverary for the CLI",
    branding.required.map(brandingRow),
  );
  section("1. Branding leftovers: source", branding.source.map(brandingRow));
  section("1. Branding leftovers: tests", branding.test.map(brandingRow));
  section(
    "2. Excluded trees added/changed",
    excluded.paths.map(({ status, path }) => `${status}\t${path}`),
  );
  section(
    "2. Excluded mobile, cloud or guest fields in shared code",
    excluded.sharedFields.map(({ at, text }) => `${at}  ${text}`),
  );
  section(
    "2. Restricted dependencies added",
    excluded.dependencies.map(({ file, name }) => `${file}: ${name}`),
  );
  section(
    "2. New nightly identifiers",
    excluded.nightly.map(({ at, text }) => `${at}  ${text}`),
  );
  section(
    "2. Mobile tooling (review desktop device control vs. mobile client)",
    excluded.mobileTooling.map(({ status, path }) => `${status}\t${path}`),
  );
  section("3. Required migration registration fixes", migrations.required);
  section(
    "3. Upstream migrations added (best-effort, by name)",
    migrations.upstreamAdded.map(
      ({ name, upstreamId, headId, suggestedId }) =>
        `${name}: upstream ${upstreamId} -> head ${headId ?? "missing"}${suggestedId === null ? "" : `, available ID if retained: ${suggestedId}`}`,
    ),
  );
  section(
    "3. Fork-only migrations in head",
    migrations.forkOnly.map(({ name, id }) => `${id} ${name}`),
  );
  out.push(`  toMigrationInclusive literals in head: ${migrations.literalCount}`);
  section(
    "3. toMigrationInclusive literals added by the merge",
    migrations.addedLiterals.map(
      ({ at, value, headName, upstreamName, ambiguous }) =>
        `${at}  ${value} = head ${headName ?? "none"}${
          ambiguous ? `, upstream ${upstreamName ?? "none"}  CHECK` : ""
        }`,
    ),
  );
  section(
    "4. New English UI literals (heuristic)",
    uiText.map(
      ({ at, literals }) => `${at}  ${literals.map((text) => JSON.stringify(text)).join(", ")}`,
    ),
  );
  section(
    "4. Required upstream Korean corrections",
    requiredKorean.map(
      ({ app, key, expected, actual }) =>
        `apps/${app}/src/i18n/translations/ko.json [${key}]: ${JSON.stringify(actual)} -> ${JSON.stringify(expected)}`,
    ),
  );
  section(
    "4. Korean differences for matching English (review UI context)",
    korean.map(
      ({ app, key, english, local, upstream }) =>
        `${app}/${key}  ${JSON.stringify(english)}  local ${JSON.stringify(local)}  upstream ${JSON.stringify(upstream)}`,
    ),
  );
  section(
    "5. Upstream-changed files missing in head",
    deleteModify.map(
      ({ path, upstreamChange, deletedByMerge, excluded: isExcluded }) =>
        `${path}  (upstream ${upstreamChange}${deletedByMerge ? ", deleted by this merge" : ""}${
          isExcluded ? ", excluded tree" : ""
        })`,
    ),
  );
  section(
    "5. Both sides changed, only one version kept (review)",
    oneSided.map(
      ({ path, kept, deletedBy }) =>
        `${path}  (kept ${kept}${deletedBy ? `, deleted by ${deletedBy}` : ""})`,
    ),
  );
  section(
    "5. Possible partial losses in mixed files (review at merge-base lines)",
    Array.from(
      Map.groupBy(partial, (row) => row.path),
      ([path, rows]) => {
        const groups = Map.groupBy(rows, (row) => row.missing);
        const locations = Array.from(
          groups,
          ([side, findings]) => `${side} ${findings.map((row) => row.line).join(", ")}`,
        );
        return `${path}  (check ${locations.join(" / ")})`;
      },
    ),
  );
  if (native.changed.length > 0) {
    section("6. Changed native build inputs", native.changed);
    section("6. Upstream platform runners", native.upstreamRunners);
    section("6. Fork platform runners", native.forkRunners);
    section("6. macOS deployment targets", native.macTargets);
    section("6. Required native build fixes", native.required);
  }
  return out.join("\n");
}

if (import.meta.main) {
  const usage =
    "Usage: node scripts/audit-upstream-merge.ts --base <sha> --upstream <sha> [--head <tree-ish>] [--check-integration | --check-branding] [--json]";
  let values: {
    base?: string;
    upstream?: string;
    head?: string;
    json?: boolean;
    "check-branding"?: boolean;
    "check-integration"?: boolean;
  };
  try {
    values = NodeUtil.parseArgs({
      options: {
        base: { type: "string" },
        upstream: { type: "string" },
        head: { type: "string", default: "HEAD" },
        "check-branding": { type: "boolean", default: false },
        "check-integration": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    console.error(`${(error as Error).message}\n${usage}`);
    process.exit(2);
  }
  if (!values.base || !values.upstream) {
    console.error(usage);
    process.exit(2);
  }
  try {
    const report = audit({
      base: values.base,
      upstream: values.upstream,
      head: values.head ?? "HEAD",
    });
    console.log(values.json ? JSON.stringify(report, null, 2) : formatReport(report));
    if (
      (values["check-branding"] || values["check-integration"]) &&
      report.branding.required.length
    )
      process.exitCode = 1;
    if (
      values["check-integration"] &&
      (report.upstreamSource.length ||
        report.excluded.paths.length ||
        report.excluded.sharedFields.length ||
        report.excluded.dependencies.length ||
        report.migrations.required.length ||
        report.requiredKorean.length ||
        report.native.required.length)
    )
      process.exitCode = 1;
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - standalone report over local git objects.
// Audit of an upstream release merge: branding leftovers, excluded-feature
// resurrection, migration id shifts, new English UI literals, and delete/modify cases.
//
//   node scripts/audit-upstream-merge.ts --base <sha> --upstream <sha> [--head <tree-ish>] [--check-integration] [--json]
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import { auditNativeBuild } from "./audit-upstream-native.ts";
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

export const brandingPatterns: ReadonlyArray<{ readonly id: string; readonly pattern: RegExp }> = [
  { id: "T3 Code", pattern: /\bT3 Code\b/ },
  { id: "T3's", pattern: /\bT3's\b/ },
  { id: "t3code", pattern: /\bt3code\b/i },
  { id: ".t3 path", pattern: /(?<![\w.-])\.t3(?![\w-])/ },
  { id: "t3 executable", pattern: /(?<=["'`/\\])t3(?:\.exe|\.cmd|\.sh)?(?=["'`]|$)/ },
  { id: "t3 script", pattern: /-t3\.(?:sh|cmd|ps1|exe)\b/ },
  { id: "t3 version label", pattern: /\bt3@(?=\$?\{|\d)/ },
  { id: "t3 branch prefix", pattern: /["'`]t3\/(?=\$\{|[a-f\d]{8}\b)/ },
  { id: "legacy config example", pattern: /<code\b[^>]*>t3\.json<\/code>/ },
  { id: "versions/<v>/t3", pattern: /\bversions\/[^/\s"'`]+\/t3\b/ },
  { id: "com.t3tools", pattern: /\bcom\.t3tools\b/ },
  {
    id: "t3 CLI hint",
    pattern:
      /(?<![\w./-])t3 (?:service|connect|pair|serve|doctor|config|project|thread|auth|update|login|browser|ssh|wsl|up|workflow|triage|environment|--[\w-]+)\b/,
  },
];

export const brandingAllowlist: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly reason: string;
}> = [
  { pattern: /\bT3CODE_\w*/g, reason: "environment variable kept for compatibility" },
  { pattern: /@t3tools\/[\w.-]*/g, reason: "workspace package scope" },
  { pattern: /\bt3_\w+/g, reason: "MCP tool name (model-facing protocol id)" },
  { pattern: /\bt3code\/(?:no-|require-|prefer-|max-)[\w-]+/g, reason: "lint rule id" },
  { pattern: /\boxlint-plugin-t3code\b/g, reason: "lint plugin package" },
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
  "apps/marketing/",
  "apps/mobile/",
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
  "apps/server/src/telemetry/AnalyticsService",
  "apps/server/src/telemetry/FeatureUsage",
  "apps/server/src/telemetry/Identify",
  "apps/server/src/telemetry/ProviderUsageAnalytics",
  "apps/server/src/telemetry/ProviderDimensions.",
  "apps/server/src/telemetry/DelegatedTaskAnalytics",
  "packages/client-runtime/src/relay/",
  "packages/client-runtime/src/state/relay",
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
  "scripts/resolve-nightly-release.ts",
  "apps/desktop/resources/dmg/dmg-background-nightly.svg",
]);
const MOBILE_TOOL = /^(?:scripts|\.github\/(?:scripts|workflows))\/mobile-/;
const MOBILE_CLIENT_TOOL =
  /^(?:scripts\/mobile-(?:audit|behavior|e2e|native-client|native-static-check|showcase)|\.github\/workflows\/mobile-(?:android-apk|dev-client|eas|fingerprint|showcase)|\.github\/scripts\/mobile-(?:ios-preview|preview-comment))[./-]/;
const RESTRICTED_DEPENDENCY =
  /^(?:@clerk\/|expo(?:$|-)|@expo(?:\/|-)|react-native(?:$|-)|@react-native(?:\/|-)|@t3tools\/task-cache$|t3code-relay$)/;
const TEST_PATH =
  /(?:^|\/)(?:test|tests|__tests__|testkit|fixtures|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|TestHarness\.[cm]?[jt]sx?$/i;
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

export function parseAddedLines(diff: string): AddedLine[] {
  const added: AddedLine[] = [];
  let path: string | undefined;
  let line = 0;
  let previous = "";
  for (const raw of diff.split("\n")) {
    const header = previous.startsWith("--- ");
    previous = raw;
    if (header && raw.startsWith("+++ ")) {
      const target = raw.slice(4).replace(/^"(.*)"$/, "$1");
      path = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
    } else if (raw.startsWith("@@ ")) {
      line = Number(/\+(\d+)/.exec(raw)?.[1] ?? 0);
    } else if (raw.startsWith("+") && path !== undefined) {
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
  if (!matches.length && /(?<![\w./-])(?:t3|t-3)(?![\w./-])/i.test(stripped))
    matches.push("T3 name");
  return matches;
}

const FORK_DEFAULTS: Readonly<Record<string, RegExp>> = {
  "apps/desktop/package.json": /"productName"\s*:\s*"(?:t3|t3 code)"/i,
  "apps/server/package.json": /"t3"\s*:\s*"\.\/dist\/bin\.mjs"/,
  "apps/server/src/binCli.ts": /\bCommand\.make\(["']t3["']/,
  "apps/web/src/branding.ts": /\bAPP_BASE_NAME\b.*["'](?:T3|T3 Code)["']/,
  "apps/server/src/cloud/bootService.ts": /^\s*(?:install|restart):\s*["']t3 service\b/,
  "apps/web/src/components/workflows/WorkflowDefinitionEditor.tsx":
    /\bNEW_FILE\s*=.*\bworkflow\b.*\}\s*=\s*T3\b/,
  "packages/provider-core/src/server/runtimeInstructions.ts":
    /you are running in T3(?: Code)? through the /i,
};

const INSTRUCTION_SURFACE =
  /^(?:apps\/(?:web|desktop)\/src\/(?:.*\.[jt]sx?|i18n\/translations\/(?:en|ko)\.json)|skills\/[^/]+\/SKILL\.md)$/;
const REFERENCE_CONTEXT =
  /\b(?:upstream|legacy|compatibility|formerly|deprecated)\b|원본|업스트림|레거시|호환|이전 버전/i;
const CLI_EXAMPLE =
  /<code\b[^>]*>\s*t3(?:\s+[^<]+)?\s*<\/code>|\b(?:[Rr]un|[Uu]se|[Tt]ype|[Ee]nter) (?:\\?`t3(?:\\?`|\s)|t3 (?=[a-z-]))|^\s*(?:\$ )?t3 (?:[a-z][\w-]*|--[\w-]+)\b/;
const APP_COPY =
  /\bWelcome to T3 Code\b(?! for GitHub)|\bT3 Code will restart\b|T3 Code(?:에 오신 것을 환영|가 (?:다시 시작|재시작))|\bt3@\{version\}|\b(?:The t3 command is unavailable|Failed to load the t3 command state)\./;

function requiresBrandingFix({ path, text }: AddedLine): boolean {
  if (FORK_DEFAULTS[path]?.test(text)) return true;
  if (!INSTRUCTION_SURFACE.test(path) || REFERENCE_CONTEXT.test(text)) return false;
  return CLI_EXAMPLE.test(text) || APP_COPY.test(text);
}

export function auditBranding(added: ReadonlyArray<AddedLine>) {
  const source: BrandingFinding[] = [];
  const test: BrandingFinding[] = [];
  const required: BrandingFinding[] = [];
  for (const entry of added) {
    if (excludedTreeOf(entry.path) || isBrandingSkipped(entry.path)) continue;
    const patterns = brandingMatches(entry.text);
    if (!patterns.length) continue;
    const at = `${entry.path}:${entry.line}`;
    const text = entry.text.trim();
    const comment = /^(?:\/\/|\/\*|\{\/\*|\*|#)/.test(text);
    const isTest = isTestPath(entry.path);
    const finding = { at, patterns, comment, text };
    (isTest ? test : source).push(finding);
    if (!comment && !isTest && requiresBrandingFix(entry)) required.push(finding);
  }
  return { required, source, test };
}

const UI_ATTRIBUTE =
  /\b(?:aria-label|title|placeholder|label)=(?:\{\s*)?(["'`])([^"'`{}]+)\1|\b(?:label|title|placeholder)\s*:\s*(["'`])([^"'`{}]+)\3/g;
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
  return (
    RESTRICTED_DEPENDENCY.test(name) ||
    excludedProviderSdks.has(name) ||
    (name.startsWith("@t3tools/") && isExcludedIntegration(name.slice("@t3tools/".length)))
  );
}

function isRestrictedDependency(name: string, version: unknown) {
  return (
    isRestrictedPackage(name) ||
    (typeof version === "string" &&
      version.startsWith("npm:") &&
      isRestrictedPackage(version.slice(4).replace(/@[^@/]*$/, "")))
  );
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

function changedFiles(from: string, to: string) {
  const fields = git(["diff", "--name-status", "--no-renames", "-z", from, to]).split("\0");
  const changed = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    changed.push({ status: fields[i]!, path: fields[i + 1]! });
  }
  return changed;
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
  const added = parseAddedLines(git(["diff", "--no-color", "--no-ext-diff", "-U0", base, head]));
  const at = ({ path, line }: AddedLine) => `${path}:${line}`;

  const branding = auditBranding(added);

  const changed = changedFiles(base, head);
  const present = changed.filter(({ status }) => status !== "D");
  const excludedPaths = present.filter(({ path }) => excludedTreeOf(path));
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
    branding,
    excluded: { paths: excludedPaths, dependencies, nightly, mobileTooling },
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
  } = report;
  out.push(
    `base ${revisions.base}  upstream ${revisions.upstream}  head ${revisions.head}  merge-base ${revisions.mergeBase}`,
  );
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
      (report.excluded.paths.length ||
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

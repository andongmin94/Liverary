// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- standalone maintenance command, usable before workspace dependencies are installed.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

// Only apply substitutions with an unambiguous owner. The merge audit handles the rest.
const plugin = "oxlint-plugin-t3code";
const moves = new Map([
  [plugin, "oxlint-plugin-liverary"],
  ["scripts/scenarios/t3.ts", "scripts/scenarios/liverary.ts"],
  ["apps/web/src/components/T3AppIcon.tsx", "apps/web/src/components/GitHubAppIcon.tsx"],
  ["assets/prod/t3-black-web-apple-touch-180.png", "assets/prod/github-app-icon.png"],
]);

export function rewriteLiveraryNames(path: string, text: string): string {
  if (/^scripts\/(?:audit-upstream-merge|liverary-names)(?:\.test)?\.ts$/.test(path)) return text;
  let result = text
    .replaceAll("mcp_t3-code_", "mcp_liverary_")
    .replaceAll("liverary_code_instructions", "liverary_instructions")
    .replaceAll(/\bT3(?= dependencies\b| releases\b| blue\b)/g, "Liverary")
    .replaceAll("@t3tools/", "@liverary/")
    .replaceAll(plugin, "oxlint-plugin-liverary")
    .replaceAll("__T3CODE_SERVER_ASSETS__", "__LIVERARY_SERVER_ASSETS__")
    .replaceAll(/\b(?:isAgentMcpServerInT3|allT3|ranByT3)\b/g, (name) =>
      name.replace("T3", "Liverary"),
    )
    .replaceAll(/\b(?:t3Sessions|t3CostUsd)\b/g, (name) => name.replace("t3", "liverary"))
    .replaceAll(/__t3(?=Recorder\b|Preview(?:Focus|Composition)\b)/g, "__liverary")
    .replaceAll(/__T3CODE_ENV_(?=[A-Z_]+__(?:\b|\\n))/g, "__LIVERARY_ENV_")
    .replaceAll(/\bT3(?= tools\b|'s MCP tools\b| docs\b)/g, "Liverary")
    .replaceAll(/__t3ok\b/g, "__liveraryok")
    .replaceAll(/mcp__liverary__t3_/g, "mcp__liverary__liverary_")
    .replaceAll('"user-agent": "t3code"', '"user-agent": "liverary"')
    .replaceAll("__T3_SETUP_DONE__", "__LIVERARY_SETUP_DONE__")
    .replaceAll(/\bt3code\/(?=(?:no|require|max|prefer|namespace)-)/g, "liverary/");
  if (
    path.endsWith("newWorkflow.js.template") ||
    (path.startsWith("evals/") && path.endsWith(".ndjson"))
  ) {
    result = result.replaceAll(/\bT3\b(?! Code (?:v|release))/g, "Liverary");
  }
  if (/\.test\.tsx?$/.test(path)) {
    result = result
      .replaceAll(/\bt3tools([/-])(?:liverary|t3code)\b/g, "andongmin94$1liverary")
      .replaceAll(/\bt3code-(?=[ab]\.scope\b)/g, "liverary-")
      .replaceAll("t3code:pull-request-review-drafts:", "liverary:pull-request-review-drafts:");
  }
  if (path === "packages/contracts/src/rpc.ts") {
    result = result.replaceAll(
      "t3/contracts/RpcScopeAuthorization",
      "liverary/contracts/RpcScopeAuthorization",
    );
  }
  if (
    path === "packages/shared/src/mcpApp.ts" ||
    path === "apps/web/src/components/chat/mcpAppDocumentLink.ts"
  ) {
    result = result
      .replaceAll(/\bt3-(?=mcp-app-document\b|color-scheme\b)/g, "liverary-")
      .replaceAll(/(\{\s*)t3(\s*:)/g, "$1liverary$2")
      .replaceAll(/(\bdata\??\.)t3\b/g, "$1liverary");
  }
  if (path.startsWith(plugin + "/") || path.startsWith("oxlint-plugin-liverary/")) {
    result = result.replaceAll('name: "t3code"', 'name: "liverary"');
  }
  if (path.startsWith("scripts/scenarios/") || path === "scripts/e2e.config.ts") {
    result = result
      .replaceAll(/\bT3(?=State\b|Thread\b|\b)(?! (?:Chat|Connect|Code)\b)/g, "Liverary")
      .replaceAll(/\bt3\b(?!\\?\.(?:codes|chat|json)\b)/g, "liverary");
  }
  if (path.startsWith("apps/server/src/workflows/") || path.startsWith("scripts/scenarios/")) {
    result = result.replaceAll(/\bT3(?=\.\w)/g, "Liverary");
  }
  if (path.startsWith("apps/server/src/device/")) {
    result = result.replaceAll(
      /\bT3(?=(?:ExpoViewer|(?:Create|Active|Stop)?EasSimulatorSession))/g,
      "Liverary",
    );
  }
  if (path.startsWith("apps/web/src/components/")) {
    result = result
      .replaceAll("T3AppIcon", "GitHubAppIcon")
      .replaceAll("t3-black-web-apple-touch-180.png", "github-app-icon.png");
  }
  if (path.startsWith("apps/server/src/vcs/") && path.endsWith(".test.ts")) {
    result = result.replaceAll(".branch, /^t3\\/", ".branch, /^liverary\\/");
  }
  if (path.startsWith("apps/server/src/provider/")) {
    result = result.replaceAll(/\bt3Code(?=Range\b|Version\b)/g, "liverary");
  }
  if (path === "apps/server/src/provider/CodexProvider.ts") {
    result = result.replaceAll(/(const CODEX_CLIENT_NAME\s*=\s*)["']T3 Code["']/g, '$1"Liverary"');
  }
  if (path.startsWith("apps/web/src/") || path === ".agents/skills/test-liverary-app/SKILL.md") {
    result = result.replaceAll(/\bt3dev\b/g, "liveraryDev");
  }
  if (path.startsWith("apps/web/src/") || path === "packages/shared/src/themePalettes.ts") {
    result = result
      .replaceAll("LEGACY_T3_CHAT_DARK_THEME_ID", "LEGACY_CHAT_DARK_THEME_ID")
      .replaceAll(/\bT3_CHAT_THEME(?:_ID)?\b/g, (id) => id.replace("T3", "LIVERARY"));
  }
  if (path === "apps/web/src/themePalette.ts") {
    result = result.replaceAll(
      /(LIVERARY_CHAT_THEME_ID\s*=\s*)["']t3-chat["']/g,
      '$1"liverary-chat"',
    );
  }
  if (path === "packages/shared/src/themePalettes.ts") {
    result = result
      .replaceAll(/(\bid:\s*)["']t3-chat["']/g, '$1"liverary-chat"')
      .replaceAll(/(\blabel:\s*)["']T3 Chat["']/g, '$1"Liverary Chat"');
  }
  if (
    path === "apps/web/scripts/ghostty-write-pty.zig" ||
    path === "packages/terminal-ghostty/src/runtime.ts"
  ) {
    result = result.replaceAll("t3_write_pty", "liverary_write_pty");
  }
  return result;
}

function rewriteCheckout(write: boolean) {
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  if (git("rev-parse", "--show-prefix").trim() || git("ls-files", "-u")) {
    throw new Error("Run at the repository root after resolving merge conflicts.");
  }
  const paths = git("ls-files", "-z").split("\0").filter(Boolean);
  for (const [before, after] of moves) {
    if (paths.some((p) => p === before || p.startsWith(before + "/"))) {
      if (!write) throw new Error("Rename " + before + " to " + after + ".");
      if (paths.some((p) => p === after || p.startsWith(after + "/"))) {
        throw new Error("Merge " + before + " into " + after + " before rewriting names.");
      }
      git("mv", "--", before, after);
    }
  }
  const changed: string[] = [];
  for (const path of git("grep", "-Ilz", "-i", "-e", "t3", "--", ".").split("\0")) {
    if (
      !path ||
      !/\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|md|sh|graphql|zig|ndjson|html|rs|py|css|template)$/.test(
        path,
      )
    )
      continue;
    const source = NodeFS.readFileSync(path, "utf8");
    const result = rewriteLiveraryNames(path, source);
    if (result === source) continue;
    changed.push(path);
    if (write) NodeFS.writeFileSync(path, result);
  }
  if (!write && changed.length) {
    throw new Error(
      "Run node scripts/liverary-names.ts --write, then review:\n" + changed.join("\n"),
    );
  }
  if (!write) {
    const wasm = NodeFS.readFileSync("packages/terminal-ghostty/src/vendor/ghostty-write-pty.wasm");
    const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasm));
    if (
      !imports.some(
        (item) =>
          item.module === "env" && item.name === "liverary_write_pty" && item.kind === "function",
      ) ||
      imports.some((item) => item.name === "t3_write_pty")
    ) {
      throw new Error(
        "Rebuild ghostty-write-pty.wasm from apps/web/scripts/ghostty-write-pty.zig with the Liverary callback.",
      );
    }
  }
  console.log(
    write
      ? "Updated " + changed.length + " files. Review and stage the changes before the merge audit."
      : "Liverary names checked.",
  );
}

if (process.argv[1] && NodeURL.pathToFileURL(process.argv[1]).href === import.meta.url) {
  const mode = process.argv[2];
  if (mode !== "--write" && mode !== "--check") throw new Error("Pass --write or --check.");
  rewriteCheckout(mode === "--write");
}

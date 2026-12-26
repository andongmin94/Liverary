import { RunId } from "@liverary/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@liverary/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@liverary/contracts/settings";
import {
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@liverary/shared/claudeCompaction";
import { describe, expect, it } from "vite-plus/test";
import { NodeId } from "@liverary/contracts";
import { resolveResumeCompaction } from "./contextWindow.ts";

const claude = ProviderInstanceId.make("claudeAgent");
const claudeWork = ProviderInstanceId.make("claude_work");
const codex = ProviderInstanceId.make("codex");
const lastTurnAt = "2026-10-30T14:23:02.000Z";
const returnedAt = "2026-10-30T23:03:21.000Z";

function resume({
  usedTokens = 293_611,
  now = returnedAt,
  settings,
  selected = claude,
  source = claude,
  dismissed = false,
  threadIdle = true,
  promptCacheTtlMs,
}: {
  readonly usedTokens?: number;
  readonly now?: string;
  readonly settings?: Partial<ServerSettings>;
  readonly selected?: ProviderInstanceId;
  readonly source?: ProviderInstanceId;
  readonly dismissed?: boolean;
  readonly threadIdle?: boolean;
  readonly promptCacheTtlMs?: number;
}) {
  const nodeId = NodeId.make("question");
  const runId = RunId.make("question-run");
  return resolveResumeCompaction({
    projection: {
      nodes: [{ id: nodeId, runId }],
      runs: [{ id: runId, providerInstanceId: source }],
      runtimeRequests: dismissed
        ? [
            {
              nodeId,
              kind: "user_input",
              status: "resolved",
              answers: {
                [formatClaudeResumeCompactionQuestion({
                  ageMinutes: 90,
                  estimatedTokens: 250_000,
                })]: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
              },
            },
          ]
        : [],
    },
    provider: {
      instanceId: selected,
      driver: ProviderDriverKind.make(selected === codex ? "codex" : "claudeAgent"),
    },
    contextWindow: { usedTokens, updatedAt: lastTurnAt },
    settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
    allowed: threadIdle,
    now,
    promptCacheTtlMs,
  });
}

describe("resolveResumeCompaction", () => {
  it.each([
    { name: "a stale Claude thread over 200K", expected: true },
    { name: "within the fallback TTL", now: "2026-10-30T15:23:02.000Z", expected: false },
    { name: "under 200K", usedTokens: 150_000, expected: false },
    { name: "with idle compaction off", settings: { idleCompaction: "off" }, expected: false },
    { name: "on a Codex thread", source: codex, selected: codex, expected: false },
    {
      name: "after Claude's resume dialog was answered Don't ask again",
      dismissed: true,
      expectedDismissal: true,
      expected: false,
    },
    {
      name: "another Claude instance sharing the session did not dismiss its own prompt",
      dismissed: true,
      selected: claudeWork,
      expected: true,
    },
    { name: "a provider-specific cache TTL", promptCacheTtlMs: 24 * 60 * 60_000, expected: false },
    { name: "while the thread is working", threadIdle: false, expected: false },
  ] as const)("$name", (row) => {
    const { name: _name, expected, ...overrides } = row;
    const result = resume(overrides);
    expect(result.tokens).toBe(expected ? 293_611 : null);
    expect(result.dismissed).toBe("expectedDismissal" in row && row.expectedDismissal);
  });
});

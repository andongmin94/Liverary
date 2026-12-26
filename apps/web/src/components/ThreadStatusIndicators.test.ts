import { ProjectId } from "@liverary/contracts/baseSchemas";
import type { VcsStatusResult } from "@liverary/contracts/git";
import { SourceControlProviderKind } from "@liverary/contracts/sourceControl";
import { describe, expect, it } from "@effect/vitest";
import {
  resolveDisplayedThreadPr,
  resolveDisplayedThreadPrProvider,
  terminalStatusFromSessions,
} from "./ThreadStatusIndicators";
import { terminalAgentStateLabel } from "~/components/sidebar/sidebarCopy";
import { EnvironmentId, ThreadId, type TerminalAgentStatus } from "@liverary/contracts";
import {
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  type KnownTerminalSession,
} from "@liverary/client-runtime/state/terminal";

it("targets the running terminal needing attention and keeps unknown distinct", () => {
  const session = (
    terminalId: string,
    agentStatus?: TerminalAgentStatus,
    hasRunningSubprocess = true,
  ): KnownTerminalSession => ({
    target: {
      environmentId: EnvironmentId.make("remote-environment"),
      threadId: ThreadId.make("thread"),
      terminalId,
    },
    state: combineTerminalSessionState(
      {
        threadId: "thread",
        terminalId,
        cwd: "/project",
        worktreePath: null,
        status: "running",
        pid: 123,
        exitCode: null,
        exitSignal: null,
        hasRunningSubprocess,
        label: terminalId,
        updatedAt: "2026-11-18T00:00:00.000Z",
        ...(agentStatus ? { agentStatus } : {}),
      },
      EMPTY_TERMINAL_BUFFER_STATE,
    ),
  });
  const shell = session("shell");
  const working = session("claude", {
    provider: "claude",
    state: "working",
    source: "terminal-screen",
  });
  const blocked = session("codex", {
    provider: "codex",
    state: "blocked",
    source: "terminal-screen",
  });
  const unknown = session("unknown", {
    provider: "codex",
    state: "unknown",
    source: "terminal-screen",
  });
  const exited = session(
    "exited",
    { provider: "codex", state: "blocked", source: "terminal-screen" },
    false,
  );

  expect(terminalStatusFromSessions([shell, working, unknown, blocked, exited])).toMatchObject({
    terminalId: "codex",
    label: `Codex · ${terminalAgentStateLabel("blocked")} (화면 추정) · 터미널 프로세스 4개 실행 중`,
    pulse: false,
  });
  expect(terminalStatusFromSessions([shell, working, unknown])).toMatchObject({
    terminalId: "claude",
    pulse: true,
  });
  expect(terminalStatusFromSessions([shell, unknown])).toMatchObject({
    terminalId: "unknown",
    label: `Codex · ${terminalAgentStateLabel("unknown")} (화면 추정) · 터미널 프로세스 2개 실행 중`,
    pulse: false,
  });
  expect(terminalStatusFromSessions([exited])).toBeNull();
});

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/current",
    hasWorkingTreeChanges: false,
    workingTree: { files: [], insertions: 0, deletions: 0 },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: {
      number: 42,
      title: "PR branch",
      url: "https://github.com/pingdotgg/t3code/pull/42",
      baseRef: "main",
      headRef: "feature/current",
      state: "open",
    },
    ...overrides,
  };
}

function mergedFeaturePr(): NonNullable<VcsStatusResult["pr"]> {
  return {
    number: 42,
    title: "Feature PR",
    url: "https://github.com/pingdotgg/t3code/pull/42",
    baseRef: "main",
    headRef: "feature/current",
    state: "merged",
  };
}

describe("resolveDisplayedThreadPr", () => {
  const featureBranch = "feature/current";
  const mergedPr = mergedFeaturePr();
  const linkedPullRequest = {
    projectId: ProjectId.make("project-1"),
    repository: "pingdotgg/t3code",
    number: 42,
    url: "https://github.com/pingdotgg/t3code/pull/42",
  };
  const provider = {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: "https://github.com",
  };

  it("shows a linked pull request when the checkout has a different branch", () => {
    const input = {
      threadBranch: "feature/other",
      gitStatus: status({ refName: "feature/other", pr: null }),
      linkedPullRequest,
      linkedPullRequestStatus: { pr: mergedPr, sourceControlProvider: provider },
    };

    expect(resolveDisplayedThreadPr(input)).toEqual(mergedPr);
    expect(resolveDisplayedThreadPrProvider(input)).toEqual(provider);
  });

  it.each(["open", "merged"] as const)(
    "only shows an unlinked branch PR while open (state=%s)",
    (state) => {
      const branchPr = { ...mergedPr, state };
      const input = {
        threadBranch: featureBranch,
        gitStatus: status({ pr: branchPr, sourceControlProvider: provider }),
      };

      expect(resolveDisplayedThreadPr(input)).toEqual(state === "open" ? branchPr : null);
      expect(resolveDisplayedThreadPrProvider(input)).toEqual(
        state === "open" ? provider : undefined,
      );
    },
  );

  it("hides the open branch PR once it is unlinked from the thread", () => {
    const branchPr = { ...mergedPr, state: "open" as const };
    const dismissed = {
      host: "github.com",
      repository: "pingdotgg/t3code",
      number: branchPr.number,
      url: branchPr.url,
      source: "stack-dismissed" as const,
      linkedAt: "2026-09-03T00:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    expect(
      resolveDisplayedThreadPr({
        threadBranch: featureBranch,
        gitStatus: status({ pr: branchPr }),
        pullRequests: [dismissed],
      }),
    ).toBeNull();
  });

  it("never attaches a PR reported by main to the feature thread", () => {
    const mainPr = {
      number: 99,
      title: "Unrelated main PR",
      url: "https://github.com/pingdotgg/t3code/pull/99",
      baseRef: "develop",
      headRef: "main",
      state: "merged" as const,
    };
    expect(
      resolveDisplayedThreadPr({
        threadBranch: featureBranch,
        gitStatus: status({ refName: "main", pr: mainPr }),
      }),
    ).toBeNull();
  });
});

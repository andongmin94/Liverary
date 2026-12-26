import { scopedProjectKey } from "@liverary/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@liverary/contracts/baseSchemas";
import type { PullRequestRef } from "@liverary/contracts/pullRequest";
import { SourceControlProviderKind } from "@liverary/contracts/sourceControl";
import { sourceControlClients } from "@liverary/client-runtime/source-control-clients";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { readPendingWorkspaceDefault } from "~/lib/draftWorkspaceDefaults";
import { ToastProvider } from "../ui/toast";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { PullRequestSpeedActions, PullRequestSpeedModeProvider } from "./PullRequestSpeedActions";
import {
  usePullRequestActionRunner,
  usePullRequestHandoffs,
  usePullRequestCloseBatch,
} from "./usePullRequestActions";

const state = vi.hoisted(() => ({
  runAction: vi.fn(),
  newThread: vi.fn(),
  prepareThread: vi.fn(),
}));
// The component's session is supplied below. There is no local server to discover.
vi.mock(import("~/localEnvironment"), () => ({ isLocalEnvironmentDisabled: () => true }));

vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      runAction: { ...actual.pullRequestEnvironment.runAction, permissionAtom: () => allowed },
    },
  };
});
vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => state.runAction) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), () => ({
  useNewThreadHandler: (() => state.newThread) as never,
}));
vi.mock(import("~/state/sourceControlActions"), () => ({
  usePreparePullRequestThreadAction: (() => ({ run: state.prepareThread })) as never,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function MergeButton({ reference }: { reference: PullRequestRef }) {
  const { actionPending, pendingAction, perform } = usePullRequestActionRunner({
    environmentId: EnvironmentId.make("environment"),
    reference,
    headSha: `head-${reference.number}`,
    terminology: sourceControlClients.get(undefined).changeRequest,
  });
  return (
    <button type="button" disabled={actionPending} onClick={() => void perform("merge")}>
      {pendingAction === "merge" ? "병합하는 중..." : "병합"}
    </button>
  );
}

function setup() {
  state.runAction.mockReset();
  state.newThread.mockReset();
  state.prepareThread.mockReset();
}

it("blocks immediate actions when the window missed Shift being released", async () => {
  setup();
  const onCloseSweepStart = vi.fn();
  await using screen = await render(
    <SharedTooltipProvider>
      <PullRequestSpeedModeProvider>
        <PullRequestSpeedActions
          entry={{
            environmentId: EnvironmentId.make("environment"),
            projectId: ProjectId.make("project"),
            host: "github.com",
            repository: "owner/repo",
            number: 1,
            state: "open",
            isDraft: false,
          }}
          hostActions={new Set(["close", "merge"])}
          terminology={sourceControlClients.get(undefined).changeRequest}
          onCloseSweepStart={onCloseSweepStart}
        />
      </PullRequestSpeedModeProvider>
    </SharedTooltipProvider>,
  );
  await act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true }));
  });
  const close = screen.getByRole("button", { name: "#1 닫기" }).element();
  const merge = screen.getByRole("button", { name: "#1 병합" }).element();
  await act(() => {
    merge.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    close.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
  });
  expect(state.runAction).not.toHaveBeenCalled();
  expect(onCloseSweepStart).not.toHaveBeenCalled();
  await expect.element(close).not.toBeVisible();
});

it("holds the same request through posting a comment and releases it when posting fails", async () => {
  setup();
  const post = deferred<boolean>();
  const beforeSend = vi.fn(() => post.promise);
  state.runAction.mockResolvedValue({ _tag: "Success", value: undefined });
  function Actions() {
    const { perform, actionPending } = usePullRequestActionRunner({
      environmentId: EnvironmentId.make("environment"),
      reference: { projectId: ProjectId.make("project"), repository: "owner/repo", number: 3 },
      terminology: sourceControlClients.get(undefined).changeRequest,
    });
    return (
      <button
        type="button"
        onClick={() => {
          void perform("close", undefined, undefined, beforeSend);
          void perform("merge");
        }}
      >
        {actionPending ? "pending" : "ready"}
      </button>
    );
  }
  await using screen = await render(<Actions />);
  const button = screen.getByRole("button");
  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("pending");
  expect(state.runAction).not.toHaveBeenCalled();
  await act(async () => {
    post.resolve(false);
    await post.promise;
  });
  await expect.element(button).toHaveTextContent("ready");
  expect(state.runAction).not.toHaveBeenCalled();
  beforeSend.mockResolvedValueOnce(true);
  await userEvent.click(button);
  await vi.waitFor(() => expect(state.runAction).toHaveBeenCalledTimes(1));
  expect(state.runAction.mock.calls[0]![0].input.action).toBe("close");
});

it("keeps pending merges with their pull request when navigating between threads", async () => {
  setup();
  const first: PullRequestRef = {
    projectId: ProjectId.make("project"),
    repository: "owner/repo",
    number: 1,
  };
  const second = { ...first, number: 2 };
  const firstResult = deferred<{ _tag: "Success"; value: void }>();
  const secondResult = deferred<{ _tag: "Success"; value: void }>();
  state.runAction
    .mockReturnValueOnce(firstResult.promise)
    .mockReturnValueOnce(secondResult.promise);
  await using screen = await render(<MergeButton reference={first} />);
  const button = screen.getByRole("button");

  await userEvent.click(button);
  await expect.element(button).toHaveTextContent("병합하는 중...");
  await screen.rerender(
    <MergeButton reference={{ ...first, projectId: ProjectId.make("other-project") }} />,
  );
  await expect.element(button).toHaveTextContent("병합");
  await expect.element(button).toBeEnabled();
  await screen.rerender(<MergeButton reference={first} key="reopened" />);
  await expect.element(button).toHaveTextContent("병합하는 중...");
  await expect.element(button).toBeDisabled();
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("병합");
  await expect.element(button).toBeEnabled();
  await userEvent.click(button);
  expect(state.runAction).toHaveBeenCalledTimes(2);
  // Each merge is pinned to the head its own row showed.
  expect(state.runAction.mock.calls.map(([call]) => call.input.expectedHeadSha)).toEqual([
    "head-1",
    "head-2",
  ]);

  await screen.rerender(<MergeButton reference={first} />);
  await expect.element(button).toHaveTextContent("병합하는 중...");
  await expect.element(button).toBeDisabled();
  await act(async () => {
    firstResult.resolve({ _tag: "Success", value: undefined });
    await firstResult.promise;
  });
  await expect.element(button).toHaveTextContent("병합");
  await screen.rerender(<MergeButton reference={second} />);
  await expect.element(button).toHaveTextContent("병합하는 중...");
  await act(async () => {
    secondResult.resolve({ _tag: "Success", value: undefined });
    await secondResult.promise;
  });
  await expect.element(button).toHaveTextContent("병합");
});

it("coordinates detail actions with batch close and releases the request after completion", async () => {
  setup();
  const entry = {
    environmentId: EnvironmentId.make("environment"),
    projectId: ProjectId.make("project"),
    provider: SourceControlProviderKind.make("github"),
    projectTitle: "Project",
    host: "github.com",
    repository: "owner/repo",
    number: 1,
    state: "open",
    title: "Change",
    url: "https://github.com/owner/repo/pull/1",
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
  } as const;
  const result = deferred<{ _tag: "Success"; value: void }>();
  const closed = vi.fn();
  state.runAction
    .mockReturnValueOnce(result.promise)
    .mockResolvedValue({ _tag: "Success", value: undefined });
  function Actions() {
    const { close } = usePullRequestCloseBatch(closed);
    const { perform, pendingAction } = usePullRequestActionRunner({
      environmentId: entry.environmentId,
      reference: entry,
      terminology: sourceControlClients.get(entry.provider).changeRequest,
      showSuccess: () => false,
    });
    return (
      <>
        <button type="button" onClick={() => void close([entry, entry])}>
          일괄 닫기
        </button>
        <button type="button" onClick={() => void perform("merge")}>
          {pendingAction === "close" ? "닫는 중" : "병합"}
        </button>
      </>
    );
  }
  await using screen = await render(<Actions />);
  await userEvent.click(screen.getByRole("button", { name: "일괄 닫기" }));
  await userEvent.click(screen.getByRole("button", { name: "닫는 중" }));
  expect(state.runAction).toHaveBeenCalledTimes(1);
  await act(async () => {
    result.resolve({ _tag: "Success", value: undefined });
    await result.promise;
  });
  expect(closed).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "병합" }));
  expect(state.runAction.mock.calls.map(([call]) => call.input.action)).toEqual(["close", "merge"]);
});
function FixChecksButton({ mode = "worktree" }: { mode?: "worktree" | "local" }) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: "https://github.com/owner/repo/pull/1",
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() => void startHandoff("fix", { prompt: "Fix the checks" }, mode)}
    >
      수정
    </button>
  );
}

it.each([
  ["button", "worktree"],
  ["button", "local"],
] as const)(
  "stops a pull request handoff when its loading toast is dismissed via %s (%s)",
  async (dismissVia, mode) => {
    setup();
    const draftId = DraftId.make(`draft-dismiss-${dismissVia}-${mode}`);
    const threadId = ThreadId.make(`thread-dismiss-${dismissVia}-${mode}`);
    const prepared = deferred<{
      _tag: "Success";
      value: {
        branch: string;
        worktreePath: string;
        isOnPullRequestHead: boolean;
        pullRequest: { url: string };
      };
    }>();
    state.newThread.mockImplementation(async (projectRef) => {
      useComposerDraftStore
        .getState()
        .setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
          threadId,
        });
      return { draftId, threadId };
    });
    state.prepareThread.mockReturnValueOnce(prepared.promise);
    await using screen = await render(
      <ToastProvider>
        <FixChecksButton mode={mode} />
      </ToastProvider>,
    );

    const fixButton = screen.getByRole("button", { name: "수정" });
    await userEvent.click(fixButton);
    const toast = screen.getByRole("dialog", { name: "풀 리퀘스트 체크아웃 준비 중..." });
    await expect.element(toast).toBeVisible();
    await vi.waitFor(() => {
      expect(state.prepareThread).toHaveBeenCalledTimes(1);
    });
    const waitingSend = readPendingWorkspaceDefault(draftId);
    expect(waitingSend).not.toBeNull();
    if (dismissVia === "button") {
      await userEvent.click(toast.getByRole("button", { name: "알림 닫기" }));
    } else {
      await userEvent.click(toast.getByText("풀 리퀘스트 체크아웃 준비 중..."));
      await expect.element(toast).toHaveFocus();
      await userEvent.keyboard("{Escape}");
    }
    await expect.element(toast).not.toBeInTheDocument();
    await expect.element(fixButton).toBeDisabled();
    if (mode === "worktree") {
      await expect(waitingSend).resolves.toBe(false);
      expect(readPendingWorkspaceDefault(draftId)).toBeNull();
    } else {
      // A local checkout still moves the project's ref, so the draft's send keeps waiting.
      expect(readPendingWorkspaceDefault(draftId)).toBe(waitingSend);
    }

    await act(async () => {
      prepared.resolve({
        _tag: "Success",
        value: {
          branch: "pr-1",
          worktreePath: "/repo-worktrees/pr-1",
          isOnPullRequestHead: true,
          pullRequest: { url: "https://github.com/owner/repo/pull/1" },
        },
      });
      await prepared.promise;
    });

    await expect.element(fixButton).toBeEnabled();
    await expect(waitingSend).resolves.toBe(false);
    await vi.waitFor(() => {
      expect(useComposerDraftStore.getState().getDraftSession(draftId)?.branch ?? null).toBeNull();
      expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "").toBe("");
    });
  },
);

function CheckOutButton({
  number = 1,
  label = "체크아웃",
  prompt,
  onResult,
}: {
  number?: number;
  label?: string;
  prompt?: string;
  onResult?: (result: "failed" | undefined) => void;
}) {
  const { handoff, startHandoff } = usePullRequestHandoffs({
    environmentId: EnvironmentId.make("environment"),
    detail: {
      projectId: ProjectId.make("project"),
      workspaceRoot: "/repo",
      url: `https://github.com/owner/repo/pull/${number}`,
    },
  });
  return (
    <button
      type="button"
      disabled={handoff !== null}
      onClick={() =>
        void startHandoff("checkout", prompt === undefined ? null : { prompt }).then(onResult)
      }
    >
      {label}
    </button>
  );
}

it("moves the draft the user typed into during a checkout onto the checkout", async () => {
  setup();
  const prepared = deferred<{
    _tag: "Success";
    value: {
      branch: string;
      worktreePath: string;
      isOnPullRequestHead: boolean;
      pullRequest: { url: string };
    };
  }>();
  // Like the real handler: a draft with user content is not reused, so a later call opens another.
  state.newThread.mockImplementation(
    async (projectRef, options?: { branch?: string; worktreePath?: string }) => {
      const store = useComposerDraftStore.getState();
      const draftId = DraftId.make(options === undefined ? "draft-opened" : "draft-pointed");
      store.setLogicalProjectDraftThreadId(scopedProjectKey(projectRef), projectRef, draftId, {
        threadId: ThreadId.make(`thread-${draftId}`),
        branch: options?.branch ?? null,
        worktreePath: options?.worktreePath ?? null,
      });
      return { draftId, threadId: ThreadId.make(`thread-${draftId}`) };
    },
  );
  state.prepareThread.mockReturnValueOnce(prepared.promise);
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "체크아웃" }));
  await expect.poll(() => state.prepareThread.mock.calls.length).toBe(1);
  const opened = DraftId.make("draft-opened");
  useComposerDraftStore.getState().setPrompt(opened, "Review this pull request");
  // A send from this draft waits for the checkout.
  expect(readPendingWorkspaceDefault(opened)).not.toBeNull();
  await act(async () => {
    prepared.resolve({
      _tag: "Success",
      value: {
        branch: "pr-1",
        worktreePath: "/repo-worktrees/pr-1",
        isOnPullRequestHead: true,
        pullRequest: { url: "https://github.com/owner/repo/pull/1" },
      },
    });
    await prepared.promise;
  });
  await expect.element(screen.getByRole("dialog", { name: "체크아웃됨" })).toBeVisible();

  expect(useComposerDraftStore.getState().getComposerDraft(opened)?.prompt).toBe(
    "Review this pull request",
  );
  expect(useComposerDraftStore.getState().getDraftSession(opened)).toMatchObject({
    branch: "pr-1",
    worktreePath: "/repo-worktrees/pr-1",
  });
  expect(readPendingWorkspaceDefault(opened)).toBeNull();
});

it("reports a failed checkout so the prompt link can offer it again", async () => {
  setup();
  state.newThread.mockRejectedValueOnce(new Error("no thread"));
  const onResult = vi.fn();
  await using screen = await render(
    <ToastProvider>
      <CheckOutButton onResult={onResult} />
    </ToastProvider>,
  );

  await userEvent.click(screen.getByRole("button", { name: "체크아웃" }));
  await expect.poll(() => onResult.mock.calls).toEqual([["failed"]]);
});

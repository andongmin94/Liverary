import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@liverary/client-runtime/environment";
import { AuthSourceControlWriteScope, type AuthSessionState } from "@liverary/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@liverary/contracts/baseSchemas";
import type { ScopedThreadRef } from "@liverary/contracts/environment";
import type { VcsRef } from "@liverary/contracts/git";
import { ThreadIssueLink } from "@liverary/contracts/issue";
import type { ThreadPullRequestLink } from "@liverary/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.liverary/scratch";

await vi.hoisted(async () => {
  const { disableLocalEnvironment } = await import("../../../test/disabledLocalEnvironment");
  disableLocalEnvironment();
});

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  commitHook: Promise.withResolvers<{ createdBranch?: string }>(),
}));

const projectFileSubscriptions = vi.hoisted(() => new Set<() => void>());

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal()),
    useProjectFileQuery: (_environmentId, _cwd, _relativePath, enabled) => {
      useSyncExternalStore(
        (listener) => {
          if (enabled) projectFileSubscriptions.add(listener);
          return () => projectFileSubscriptions.delete(listener);
        },
        () => null,
      );
      return {
        data: null,
        error: null,
        isPending: false,
        isMissing: true,
        readError: null,
        isNotFile: false,
        changedOnDisk: false,
        isOverwriting: false,
        isFile: false,
        refresh: () => {},
      };
    },
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
    useServerConfigEnvironmentIds: () =>
      new Set(state.configLoaded ? [EnvironmentId.make("environment")] : []),
  };
});
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "liverary_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
    useEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
    readEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
    // Every commit waits for the hook, which rejects it.
    vcsActionManager: {
      ...actual.vcsActionManager,
      runStackedAction: () => ({
        label: "commit",
        run: (_registry, input) =>
          Effect.promise(() => state.commitHook.promise).pipe(
            Effect.tap((created) =>
              Effect.sync(() =>
                input.onProgress?.({
                  actionId: input.actionId,
                  cwd: state.folder,
                  action: input.action,
                  kind: "action_failed",
                  phase: "commit",
                  message: "Rejected by hook",
                  ...created,
                }),
              ),
            ),
            Effect.andThen(Effect.fail("Rejected by hook")),
          ),
      }),
    },
  };
});

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useRightPanelStore } from "../../rightPanelStore";
import { GitActionsControl } from "../GitActionsControl";
import { PopoverCreateHandle } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { pullRequestWatchTaskId } from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import { WatchedPullRequests } from "./WatchedPullRequests";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number; files?: readonly string[] };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: { capabilities: { pullRequests: true } },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: (input.workingTree?.files ?? []).map((path) => ({
              path,
              insertions: 1,
              deletions: 0,
            })),
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  state.commitHook = Promise.withResolvers();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function Panel({
  fixture,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
}: {
  fixture: ReturnType<typeof setup>;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: noop,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsPanel
          anchor={fixture.anchor}
          handle={fixture.handle}
          environmentId={threadRef.environmentId}
          threadId={threadRef.threadId}
          projectId={ProjectId.make("project")}
          {...(draftId ? { draftId } : {})}
          composerDraftTarget={draftId ?? threadRef}
          worktreePath={
            worktreePath !== undefined
              ? worktreePath
              : draftEnvMode === undefined
                ? state.folder
                : null
          }
          isServerThread={draftEnvMode === undefined}
          activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
          activeProjectScripts={withScripts ? [] : undefined}
          preferredScriptId={null}
          keybindings={[]}
          availableEditors={[]}
          showOpenInPicker={false}
          openInShortcutEnabled={false}
          gitCwd={state.folder}
          workspaceMutationId={null}
          isGitRepo={isGitRepo}
          offersWorkspaceModes={offersWorkspaceModes}
          forceNewWorktree={forceNewWorktree}
          machineLocked={draftEnvMode === undefined}
          envLocked={draftEnvMode === undefined}
          availableEnvironments={onMachines ? machines : []}
          {...(onMachines ? { onEnvironmentChange: noop } : {})}
          onEnvModeChange={noop}
          envMode={draftEnvMode ?? "local"}
          startFromOrigin={false}
          onStartFromOriginChange={noop}
          onComposerFocusRequest={noop}
          onRunProjectScript={noop}
          onAddProjectScript={scriptResult}
          onUpdateProjectScript={scriptResult}
          onDeleteProjectScript={scriptResult}
          usage={{} as never}
          taskList={null}
        />
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.liverary/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "liverary/previous",
      refs: [
        { name: "liverary/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "liverary/previous",
    worktreePath,
    envMode: "worktree",
  });
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "inline", open));
  await setOpen(false);

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      withScripts
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );
  expect(projectFileSubscriptions.size).toBe(0);
  await setOpen(true);

  const branchTrigger = page.getByRole("combobox", { name: /^브랜치:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("브랜치: liverary/previous에서");
  expect(projectFileSubscriptions.size).toBeGreaterThan(0);
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("브랜치: feature에서");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
  await setOpen(false);
  await expect.element(branchTrigger).not.toBeInTheDocument();
  expect(projectFileSubscriptions.size).toBe(0);
  await setOpen(true);
  await expect.element(branchTrigger).toHaveAccessibleName("브랜치: feature에서");
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^변경 사항/ });
  await expect.element(changes).toHaveAccessibleName(/추가 84개, 삭제 2개/);
});

it("keeps the message and left-out files of a commit that fails after you left the folder", async () => {
  const folder = "/work/failed-commit";
  const open = (currentBranch: string) =>
    setup({
      workspaceRoot: folder,
      folder,
      repo: { currentBranch, refs: [] },
      workingTree: { insertions: 2, deletions: 0, files: ["now.txt", "later.txt"] },
    });
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git 작업 옵션" }).click();
    await page.getByRole("menuitem", { name: "커밋", exact: true }).click();
  };
  const gitActions = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: folder, cwd: folder, name: "repo" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>
  );
  const message = page.getByPlaceholder("비워 두면 자동 생성");

  using _before = open("feature");
  await using screen = await render(gitActions);
  await openCommitDialog();
  await page.getByRole("button", { name: "편집", exact: true }).click();
  await page.getByRole("checkbox", { name: "later.txt 포함" }).click();
  await message.fill("Explain the change");
  await page.getByRole("button", { name: "새 브랜치에 커밋", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();

  using toast = vi.spyOn(toastManager, "add");
  const { commitHook } = state;
  await screen.unmount();
  commitHook.resolve({ createdBranch: "new" });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());

  using _after = open("new");
  await using _returned = await render(gitActions);
  await openCommitDialog();
  await expect.element(message).toHaveValue("Explain the change");
  await expect.element(page.getByText("제외됨", { exact: true })).toBeInTheDocument();

  await page.getByRole("button", { name: "취소", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();
  await openCommitDialog();
  await expect.element(message).toHaveValue("");
});

it("keeps watched pull requests matched to their links when collapsing and expanding", async () => {
  const pullRequests = [1, 2, 3, 4].map((number): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "manual",
    linkedAt: "2026-03-01T00:00:00.000Z",
    snapshot: null,
    stack: null,
  }));
  setup({ workspaceRoot: "/work", folder: "/work", pullRequests });
  const tasks = pullRequests
    .toReversed()
    .map((link) => ({ kind: "monitor" as const, taskId: pullRequestWatchTaskId(link) }));
  await using _screen = await render(<WatchedPullRequests threadRef={threadRef} tasks={tasks} />);
  const last = page.getByText("acme/app #1", { exact: true });
  await expect.element(last).toBeVisible();
  await page.getByRole("button", { expanded: true }).click();
  await expect.element(last).not.toBeInTheDocument();
  await expect.element(page.getByText("acme/app #4", { exact: true })).toBeVisible();
  await page.getByRole("button", { expanded: false }).click();
  await expect.element(last).toBeVisible();
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "github",
        host: "github.com",
        scope: "example/repo",
        key: "7",
        projectId: "project",
        url: "https://github.com/example/repo/issues/7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "#7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "이슈 #7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^컨텍스트: 9% 사용됨/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/캐시됨.*출력.*압축/i);
});

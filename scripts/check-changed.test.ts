// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import {
  adjacentTests,
  changedInputCategories,
  comparisonBase,
  compactStepOutput,
  defaultConcurrency,
  gitLines,
  ignoredCheckInputs,
  runSteps,
  splitTests,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import { featureSuitePaths } from "./check-changed-suites.ts";
import { ciRequirements, decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

const GiB = 1024 ** 3;

describe("check:changed", () => {
  it("bounds the default concurrency by the scarcer of cores and available memory", () => {
    assert.strictEqual(defaultConcurrency(32, 128 * GiB), 16);
    assert.strictEqual(defaultConcurrency(32, 20 * GiB), 3);
    assert.strictEqual(defaultConcurrency(4, 15 * GiB), 2);
    assert.strictEqual(defaultConcurrency(4, 2 * GiB), 1);
    assert.strictEqual(defaultConcurrency(1, 64 * GiB), 1);
  });

  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "fails", run: Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(fiber);

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
        ],
      );
    }),
  );

  it("runs the .github/scripts node:test files with node --test, not vitest", () => {
    assert.deepStrictEqual(
      splitTests(
        [
          "apps/server/src/ws.test.ts",
          ".github/scripts/fixture.test.cjs",
          ".github\\scripts\\other-fixture.test.cjs",
          "scripts/check-changed.test.ts",
        ],
        "win32",
      ),
      {
        vitestTests: ["apps/server/src/ws.test.ts", "scripts/check-changed.test.ts"],
        nodeTests: [".github/scripts/fixture.test.cjs", ".github/scripts/other-fixture.test.cjs"],
      },
    );
  });

  it("keeps registered feature sources and test paths on disk", () => {
    const root = NodePath.join(import.meta.dirname, "..");
    expect(
      [...featureSuitePaths].filter((path) => !NodeFS.existsSync(NodePath.join(root, path))),
    ).toEqual([]);
  });

  it("fails on a missing mapped test even if other suites would run", async () => {
    const source = "apps/server/src/orchestration-v2/queuedRunStarter.ts";
    const error = await adjacentTests(import.meta.dirname, [source]).pipe(
      Effect.flip,
      Effect.provide(NodeServices.layer),
      Effect.runPromise,
    );
    expect(String(error)).toContain(
      "missing mapped test apps/server/stories/QueueAndHolds.story.ts",
    );
  });

  it("selects the suites beside changed source files", async () => {
    const integrations = "apps/web/src/components/settings/IntegrationsSettings";
    const select = (files: string[]) =>
      adjacentTests(NodePath.join(import.meta.dirname, ".."), files).pipe(
        Effect.provide(NodeServices.layer),
        Effect.runPromise,
      );
    expect(await select([integrations + ".tsx"])).toEqual(
      new Set([integrations + ".logic.test.ts"]),
    );
    expect(await select(["apps/web/src/components/files/LargeTextViewer.tsx"])).toEqual(
      new Set(["apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx"]),
    );
    expect(await select(["apps/server/src/persistence/AuthPairingLinks.ts"])).toContain(
      "apps/server/src/auth/PairingGrantStore.test.ts",
    );
    for (const [source, consumer] of [
      [
        "packages/shared/src/composerContextReferences.ts",
        "packages/provider-acp/src/server/adapter.test.ts",
      ],
      [
        "packages/provider-core/src/server/IdAllocator.ts",
        "apps/server/src/orchestration-v2/Adapters/CodexAdapter.test.ts",
      ],
      ["apps/desktop/src/main.ts", "apps/desktop/src/app/DesktopLifecycle.test.ts"],
    ] as const) {
      expect(await select([source]), source).toContain(consumer);
    }
    const editorTests = await select([
      "packages/client-runtime/src/composerEditor/inlineContextReferences.ts",
    ]);
    expect(editorTests).toContain("apps/web/src/composerDraftStore.test.ts");
    expect(editorTests).toContain(
      "apps/web/src/components/ComposerPromptEditorTiptap.input.browser.test.tsx",
    );
    const server = "apps/server/src/orchestration-v2/";
    expect(await select([server + "Orchestrator.ts"])).toContain(server + "guestMessages.test.ts");
    expect(await select([server + "messageDispatch.ts", server + "queuedRunStarter.ts"])).toEqual(
      new Set([
        "apps/server/stories/RunExecution.story.ts",
        "apps/server/stories/QueueAndHolds.story.ts",
        "apps/server/stories/ProviderTurnStart.story.ts",
      ]),
    );
    expect(await select([server + "delegatedTaskRecovery.ts"])).toContain(
      "apps/server/stories/DelegatedTasks.story.ts",
    );
    expect(await select(["apps/web/src/components/chat/useComposerPromptEdits.ts"])).toContain(
      "apps/web/src/components/ChatView.browser.test.tsx",
    );
    for (const [sources, suite] of [
      [
        [
          "claudeRequestPolicy",
          "claudeUsageLimits",
          "claudeSessionHistory",
          "claudeBackgroundTasks",
          "claudeToolResults",
          "claudeTasks",
          "ClaudeAdapterSupport",
        ].map((name) => server + "Adapters/" + name + ".ts"),
        server + "Adapters/ClaudeAdapter.test.ts",
      ],
      [
        ["codexToolProjection", "codexTurnFailures", "CodexAdapterSupport"].map(
          (name) => server + "Adapters/" + name + ".ts",
        ),
        server + "Adapters/CodexAdapter.test.ts",
      ],
      [
        ["GitTrace2", "GitRemoteRefs", "GitRefViews"].map(
          (name) => "apps/server/src/vcs/" + name + ".ts",
        ),
        "apps/server/src/vcs/GitVcsDriverCore.test.ts",
      ],

      [
        [
          "usePendingHandoffRow.tsx",
          "useWorktreeSetup.ts",
          "useComposerSend.ts",
          "useSingleModelSend.ts",
          "useMultipleModelSend.ts",
          "composerSendFailure.ts",
        ].map((name) => "apps/web/src/components/chat/" + name),
        "apps/web/src/components/ChatView.browser.test.tsx",
      ],
      [
        ["apps/server/src/scheduledTasks/webhookDedupe.ts"],
        "apps/server/src/scheduledTasks/ScheduledTaskService.webhook.test.ts",
      ],
      [["apps/web/src/composerDraftStorage.ts"], "apps/web/src/composerDraftStore.test.ts"],
      [["apps/web/scripts/verify-eager-chunks.ts"], "scripts/verify-eager-chunks.test.ts"],
      [
        [
          "scripts/metrics/web/report.ts",
          "scripts/metrics/web/probes.ts",
          "scripts/metrics/web/trace.ts",
        ],
        "scripts/metrics/web/client-metrics.test.ts",
      ],
      [
        ["ReadAloudButton", "ReadAloudBar", "ReadAloudStatus"].map(
          (name) => "apps/web/src/components/chat/" + name + ".tsx",
        ),
        "apps/web/src/components/chat/readAloudPlayer.browser.test.tsx",
      ],
      [
        ["apps/web/src/components/chat/TimelineAssistantRows.tsx"],
        "apps/web/src/components/chat/MessagesTimeline.browser.test.tsx",
      ],
      [
        ["apps/web/src/speech/playbackLevels.ts"],
        "apps/web/src/speech/playbackLevels.browser.test.ts",
      ],
      [
        ["apps/web/src/components/chat/composerThreadImport.ts"],
        "apps/web/src/components/chat/composerThreadImport.test.ts",
      ],
      [
        ["apps/web/src/components/chat/MermaidDiagram.tsx"],
        "apps/web/src/components/files/AttachmentFilePreview.browser.test.tsx",
      ],
    ] as const) {
      for (const source of sources)
        expect(await select([source]), source).toEqual(new Set([suite]));
    }
    for (const [source, suite] of [
      [
        "components/chat/ComposerControl.tsx",
        "components/chat/ComposerBannerStack.browser.test.tsx",
      ],
      [
        "components/chat/ComposerBanner.tsx",
        "components/chat/ComposerBannerStack.browser.test.tsx",
      ],
      [
        "components/chat/ComposerBannerStack.tsx",
        "components/chat/ComposerBannerStack.browser.test.tsx",
      ],
      [
        "components/chat/useComposerThreadDrop.ts",
        "components/chat/useComposerThreadDrop.browser.test.tsx",
      ],
      ["speech/runEnvironmentSpeech.ts", "speech/browserVoiceInput.browser.test.ts"],
    ] as const) {
      expect(await select(["apps/web/src/" + source]), source).toContain("apps/web/src/" + suite);
    }
    expect(await select(["apps/web/src/components/chat/chatViewSend.ts"])).toEqual(
      new Set([
        "apps/web/src/components/ChatView.browser.test.tsx",
        "apps/web/src/components/ChatView.logic.test.ts",
      ]),
    );
    expect(await select(["apps/server/src/scheduledTasks/webhookUrlToken.ts"])).toEqual(
      new Set([
        "apps/server/src/mcp/OrchestratorMcpService.activity.test.ts",
        server + "ThreadSearch.test.ts",
      ]),
    );
    const acp = "packages/provider-acp/src/server/";
    expect(await select(["apps/web/src/components/chat/useWorktreeLocalSend.ts"])).toContain(
      "apps/web/src/components/ChatView.browser.test.tsx",
    );
    expect(await select(["apps/web/src/lib/observeResize.ts"])).toContain(
      "apps/web/src/components/chat/MessagesTimeline.browser.test.tsx",
    );
    const acpSuites = [
      server + "Adapters/AcpAdapter.test.ts",
      server + "Adapters/AntigravityAdapter.test.ts",
    ];
    for (const file of ["toolProjection.ts", "subagentTranscript.ts"]) {
      expect(await select([acp + file])).toEqual(new Set(acpSuites));
    }
    expect(await select([acp + "adapter.ts"])).toEqual(
      new Set([...acpSuites, acp + "adapter.test.ts"]),
    );
    const components = "apps/web/src/components/";
    for (const [file, suite] of [
      [server + "ProviderTurnStartService.ts", "apps/server/stories/ProviderTurnStart.story.ts"],
      [server + "RunExecutionService.ts", "apps/server/stories/RunExecution.story.ts"],
      [
        components + "appearanceOptions.ts",
        "apps/web/src/shortcuts/commandPaletteCommands.browser.test.tsx",
      ],
      [components + "CommandPaletteThemeItems.tsx", components + "CommandPalette.browser.test.tsx"],
      [
        components + "chat/WatchedPullRequests.tsx",
        components + "chat/ThreadDetailsPanel.browser.test.tsx",
      ],
      [
        components + "pullRequest/PullRequestMarkdownTextarea.tsx",
        components + "pullRequest/PullRequestMarkdownEditor.browser.test.tsx",
      ],
      [components + "BranchPicker.tsx", components + "WorktreeBaseBranchPicker.browser.test.tsx"],
      [components + "OpenCommandPaletteDialog.tsx", components + "CommandPalette.browser.test.tsx"],
      [components + "chat/ChatComposer.tsx", components + "ChatView.browser.test.tsx"],
      ["apps/web/src/lib/storage.ts", "apps/web/src/rightPanelStore.test.ts"],
      ["apps/web/src/lib/composerDraftImageStorage.ts", "apps/web/src/composerDraftStore.test.ts"],
    ] as const) {
      expect(await select([file]), file).toContain(suite);
    }
    const editor = await select([components + "ComposerPromptEditorTiptap.tsx"]);
    expect(await select(["apps/web/test/disabledLocalEnvironment.ts"])).toEqual(
      new Set([
        components + "ComposerPromptEditorTiptap.input.browser.test.tsx",
        components + "ComposerPromptEditorTiptap.citationDraft.browser.test.tsx",
        components + "ComposerPromptEditorTiptap.ios.browser.test.tsx",
        components + "RightPanelTabs.browser.test.tsx",
        components + "chat/ThreadDetailsPanel.browser.test.tsx",
        components + "chat/timelineViewport.browser.test.tsx",
        components + "chat/ComposerAttachmentStrip.browser.test.tsx",
      ]),
    );
    expect(editor).toContain(components + "ChatView.browser.test.tsx");
    expect(editor).toContain(components + "ChatView.previewAttach.browser.test.tsx");
    const panels = [
      components + "ChatView.browser.test.tsx",
      components + "ChatView.fileSaves.browser.test.tsx",
    ];
    expect(await select([components + "chat/useChatFileSurfaces.ts"])).toEqual(new Set(panels));
    expect(await select(["apps/web/test/fakeEnvironment.ts"])).toEqual(
      new Set([
        ...panels,
        components + "ChatView.previewAttach.browser.test.tsx",
        components + "chat/DraftHeroHeadline.browser.test.tsx",
        components + "Sidebar.search.browser.test.tsx",
        components + "Sidebar.shortcuts.browser.test.tsx",
      ]),
    );
    expect(await select(["apps/web/src/composerDraftModel.ts"])).toEqual(
      new Set(["apps/web/src/modelSelection.test.ts", "apps/web/src/composerDraftStore.test.ts"]),
    );

    expect(await select(["apps/web/package.json"])).toEqual(new Set());
  });

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(exitCode),
            }),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(exitCode === 0 ? "a.ts\nb.ts\n" : "")),
            stderr: Stream.encodeText(
              Stream.make(exitCode === 0 ? "" : "fatal: index file corrupt"),
            ),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    return Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(0)),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(128)),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    });
  });

  it.each([
    [".github/liverary-release.json", ["@liverary/scripts", "@liverary/web"]],
    [".github/liverary-upstream.json", ["@liverary/scripts", "@liverary/web"]],
    [".github/upstream-maintenance.md", []],
    [".github/ISSUE_TEMPLATE/config.yml", []],
    ["knip.jsonc", []],
    [".github/workflows/release.yml", ["@liverary/scripts"]],
    [".github/actions/setup-ci-deps/action.yml", ["@liverary/scripts"]],
    [".github/scripts/ci-changes.cjs", ["@liverary/scripts"]],
    [".github/triage/PLAYBOOK.md", ["@liverary/evals", "@liverary/scripts", "liverary-server"]],
    ["apps/web/package.json", ["@liverary/scripts", "@liverary/web"]],
    ["apps/server/package.json", ["@liverary/evals", "@liverary/scripts", "liverary-server"]],
  ])("limits checks for repository automation and metadata: %s", (file, expected) => {
    assert.deepStrictEqual(decide([file], readWorkspace()).affected, expected);
  });

  it("tests each changed native crate and all three for shared Cargo inputs", () => {
    const select = (files: string[]) =>
      NodeChildProcess.execFileSync(
        process.execPath,
        [NodePath.join(import.meta.dirname, "../.github/scripts/ci-changes.cjs")],
        { input: files.join("\0"), encoding: "utf8", env: { ...process.env, FULL_BUILD: "false" } },
      )
        .split("\n")
        .find((line) => line.startsWith("rust_crates="));
    expect(select(["native/resource-monitor/build.rs", "native/resource-monitor/Cargo.lock"])).toBe(
      "rust_crates=resource-monitor",
    );
    expect(select([".cargo/config.toml"])).toBe(
      "rust_crates=resource-monitor kde-snap-shot hyprland-snap-shot",
    );
    expect(select(["native/hyprland-snap-shot/protocols/capture.xml"])).toBe(
      "rust_crates=hyprland-snap-shot",
    );
    expect(select(["apps/web/src/main.tsx"])).toBe("rust_crates=");
  });

  it("builds the desktop app when a change can affect the bundle or its verification", () => {
    const docsAndLauncher = [
      "README.md",
      ".github/ISSUE_TEMPLATE/config.yml",
      "Liverary-dev.cmd",
      "실행기.cmd",
    ];
    assert.deepStrictEqual(decide(docsAndLauncher, readWorkspace()).affected, []);
    assert.deepStrictEqual(ciRequirements(docsAndLauncher), {
      buildDesktop: false,
      prepareRuntime: false,
    });
    const releaseManagement = [
      ".github/workflows/publish-release.yml",
      ".github/scripts/retire-releases.cjs",
      ".github/scripts/retire-releases.test.cjs",
      "README.md",
    ];
    assert.deepStrictEqual(ciRequirements(releaseManagement), {
      buildDesktop: false,
      prepareRuntime: false,
    });
    const checkOnly = [
      ".github/workflows/check-upstream.yml",
      "apps/web/src/session.browser.test.tsx",
      ".agents/skills/fixture.test.ts",
    ];
    for (const file of checkOnly) {
      assert.deepStrictEqual(
        ciRequirements([...releaseManagement, file]),
        { buildDesktop: false, prepareRuntime: true },
        file,
      );
    }
    for (const file of [
      "apps/web/src/session.tsx",
      "apps/web/public/manual.md",
      "apps/desktop/src/main.ts",
      "apps/server/src/bin.ts",
      "packages/contracts/src/index.ts",
      "pnpm-lock.yaml",
      ".github/liverary-release.json",
      ".github/liverary-upstream.json",
      ".github/workflows/ci.yml",
      ".github/actions/setup-ci-deps/action.yml",
      "scripts/build-desktop-artifact.ts",
      "apps/web/scripts/verify-built-boot.ts",
      "unrecognized-config.json",
    ]) {
      assert.deepStrictEqual(
        ciRequirements([...checkOnly, file]),
        { buildDesktop: true, prepareRuntime: true },
        file,
      );
    }
  });

  it.each([
    "packages/shared/src/testing/longTempDir.ts",
    "packages/shared/src/testing/providerEnv.ts",
    "packages/shared/src/testing/gitEnv.ts",
    "packages/shared/src/testing/gitRepositoryEnv.ts",
    "package.json",
    "pnpm-lock.yaml",
    "unrecognized-config.json",
  ])("tests every package when shared setup or an unknown path %s changes", (file) => {
    const packages = readWorkspace();
    // The CLI reports the reason for a full run to stderr. Check its entire output.
    using output = vi.spyOn(console, "error").mockImplementation(() => {});
    assert.deepStrictEqual(
      decide([file], packages).affected,
      packages.map(({ name }) => name).sort(),
    );
    assert.deepStrictEqual(output.mock.calls, [[`Runs everything: ${file}`]]);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git recognizes /dev/null on Windows but rejects Node's \\.\nul device path.
const fixtureConfig = {
  "core.excludesFile": "/dev/null",
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "liverary-check-changed-")),
  );
  const commits: Record<string, string> = {};
  try {
    const write = (file: string, content: string) => {
      const path = NodePath.join(root, file);
      NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
      NodeFS.writeFileSync(path, content);
    };
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    root,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
const compare = (root: string, ref: Option.Option<string>) => inFixture(comparisonBase(root, ref));

it.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  async (remote) => {
    using project = fixture({ origin: "A", [remote]: "B" });
    const result = await compare(project.root, Option.none());
    assert.strictEqual(result.base, project.commits.B);
    assert.strictEqual(result.ref, remote + "/main");
  },
);

it("compares against an explicit ref instead of the closest remote main", async () => {
  using project = fixture({ origin: "A", upstream: "B" });
  const result = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(result.base, project.commits.A);
  assert.strictEqual(result.ref, "origin/main");
});

it("lists the ignored inputs that main's pathspecs list, without entering node_modules", async () => {
  using project = fixture({});
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
  const write = (file: string, content = "") => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project.root, file), content);
  };
  write(".gitignore", "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/");
  for (const file of ["replaced", "skipped"]) write(file);
  git("add", ".");
  git("commit", "-m", "files that directories replace");
  git("update-index", "--skip-worktree", "skipped");
  for (const file of ["replaced", "skipped"]) NodeFS.rmSync(NodePath.join(project.root, file));
  for (const file of [
    ".env.local",
    "src/types.gen.d.ts",
    "src/.generated/routes.ts",
    "dist/index.d.ts",
    "dist/node_modules/pkg/index.d.ts",
    "node_modules/pkg/index.d.ts",
    // A package folder left behind by a branch switch.
    "old/dist/a.d.ts",
    "old/node_modules/pkg/index.d.ts",
    "replaced/sub/a.d.ts",
    "skipped/a.d.ts",
  ])
    write(file);
  const command =
    "ls-files -o -i --exclude-standard -- :(glob)**/.generated/** :(glob)**/.astro/** :(glob)**/*.d.ts :(glob)**/.env* :(exclude,glob)**/node_modules/**";
  const old = git(...command.split(" "))
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.includeMembers(old, ["old/dist/a.d.ts", "replaced/sub/a.d.ts", "skipped/a.d.ts"]);
  assert.deepStrictEqual(await inFixture(ignoredCheckInputs(project.root)), old);
});

function launcherFixture(platform: NodeJS.Platform = "win32") {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "liverary checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-suites.ts",
    "scripts/check-changed-imports.ts",
    "scripts/check-changed-command.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write("scripts/check-changed.test.ts", "");
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/other/package.json", JSON.stringify({ name: "other" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(".repos/library/reference.ts", "export const reference = 0;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import { randomUUID } from 'node:crypto';
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, randomUUID() + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  write("node_modules/@effect/tsgo/dist/effect-tsgo.cjs", 'void import("vite-plus/bin");');
  // Keep the fixture launcher shell-free while selecting the command batching platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8")
      .replace("vitePlusCommand(args, platform)", 'vitePlusCommand(args, "win32")')
      .replace(
        "Effect.provide(NodeServices.layer),",
        `Effect.provideService(HostProcess.Platform, ${JSON.stringify(platform)}), Effect.provide(NodeServices.layer),`,
      ),
  );
  for (const name of ["effect", "@effect/platform-node", "@liverary/shared", "typescript-legacy"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("selects only direct runtime imports for an otherwise uncovered module", async () => {
  using project = launcherFixture();
  const dir = "packages/example/src/";
  const source = dir + "state/value.ts";
  project.write(source, "export const value = 1;");
  project.write(dir + "indirect.ts", "export {value} from './state/value';");
  project.write(dir + "read.test.ts", "import {value} from './state/value.js';");
  project.write(dir + "render.browser.test.tsx", "import {value} from '~/state/value';");
  project.write(
    dir + "other.test.ts",
    "import {value} from './indirect'; import type {T} from './state/value';",
  );
  project.write(dir + "metadata.test.ts", "import { type T } from './state/value';");
  const index = dir + "feature/index.ts";
  project.write(index, "export const flag = true;");
  project.write(dir + "directory.test.ts", "import {flag} from './feature';");
  project.write(dir + "explicit.test.ts", "import {flag} from './feature/index.js';");
  project.write(dir + "lazy.test.ts", "const load = () => import('./state/value.js');");
  project.write(dir + "types.test.ts", "type T = import('./state/value').T;");
  project.write(dir + "mock.test.ts", "vi.mock(import('./state/value'), () => ({}));");
  project.write(dir + "covered.ts", "export const name = 'covered';");
  project.write(dir + "covered.test.ts", "import './covered';");
  project.write(dir + "more.test.ts", "const mod = await import('~/covered');");
  const suites = await adjacentTests(project.root, [source, index, dir + "covered.ts"]).pipe(
    Effect.provide(NodeServices.layer),
    Effect.runPromise,
  );
  expect(suites).toEqual(
    new Set([
      dir + "read.test.ts",
      dir + "render.browser.test.tsx",
      dir + "directory.test.ts",
      dir + "explicit.test.ts",
      dir + "lazy.test.ts",
      dir + "covered.test.ts",
      dir + "more.test.ts",
    ]),
  );
});

it("rejects a deleted mapped test even when its source is unchanged", () => {
  using project = launcherFixture();
  NodeFS.unlinkSync(NodePath.join(project.root, "scripts/check-changed.test.ts"));
  const result = project.run();
  expect(result.stdout + result.stderr).toContain(
    "deleted path still in the test map: scripts/check-changed.test.ts",
  );
  expect(result.status).toBe(1);
});

it("invalidates cached checks for same-size tracked binary edits", () => {
  using project = launcherFixture();
  const run = () => {
    const result = project.run("", ["--compact"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };

  project.write(project.source, "a\0b");
  expect(run()).toContain("cache: updated");
  expect(run()).toContain("cache: hit");
  project.write(project.source, "a\0c");
  expect(run()).toContain("cache: updated");
});

it.each([
  {
    platform: "win32",
    extraFiles: 0,
    compilerFiles: 400,
    brandFile: "assets/custom/liverary-app-icon.svg",
  },
  { platform: "win32", extraFiles: 400, compilerFiles: 0, brandFile: undefined },
  { platform: "linux", extraFiles: 201, compilerFiles: 0, brandFile: undefined },
  { platform: "linux", extraFiles: 0, compilerFiles: 175, brandFile: undefined },
] as const)(
  "checks changed source paths with $platform batching and $extraFiles extra files",
  ({ platform, extraFiles, compilerFiles, brandFile }) => {
    using project = launcherFixture(platform);
    project.write(project.source, "export const value = 2;\n");
    if (brandFile) project.write(brandFile, "<svg/>\n");
    const sources = [project.source];
    for (let index = 0; index < extraFiles; index++) {
      const source = `packages/example/${"long-source-name-".repeat(6)}${index}.test.ts`;
      project.write(source, "export const value = 1;\n");
      sources.push(source);
    }
    const compilerSources = Array.from({ length: compilerFiles }, (_, index) => {
      const source = `apps/web/src/${"long-component-name-".repeat(6)}${index}.tsx`;
      project.write(source, "export {};\n");
      sources.push(source);
      return source;
    });
    project.write(".repos/library/reference.ts", "export const reference = 1;\n");
    project.write(".repos/library/reference.test.ts", 'throw new Error("vendored test");\n');
    project.write(".repos/library/package.json", JSON.stringify({ name: "vendored" }));
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const calls = project.calls();
    expect(
      calls.filter(({ args }) => args.includes("icons:check")).map(({ args }) => args),
    ).toEqual(brandFile ? [["run", "icons:check", "--brand", "production"]] : []);
    // Lint type checks affected packages whole; a root-level change affects every package.
    const lintCalls = calls.filter(({ args }) => args[1] === "lint");
    expect(lintCalls.map(({ args }) => args.slice(3))).toEqual([
      compilerFiles > 0 ? [] : ["packages/example"],
    ]);
    expect(lintCalls.every(({ cwd }) => cwd === project.root)).toBe(true);
    const testCalls = calls.filter(({ args }) => args[0] === "test" && !args.includes("-t"));
    const compilerCalls = calls.filter(({ args }) => args[0] === "test" && args.includes("-t"));
    if (platform === "win32") {
      expect(
        compilerCalls.every(
          ({ args }) =>
            args.reduce((size, arg) => size + JSON.stringify(arg).length + 1, 0) <= 24_000,
        ),
      ).toBe(true);
      if (compilerFiles > 0) expect(compilerCalls.length).toBeGreaterThan(1);
    } else {
      expect(testCalls).toHaveLength(extraFiles > 0 ? 1 : 0);
      expect(compilerCalls).toHaveLength(compilerFiles > 0 ? 1 : 0);
    }
    for (const source of compilerSources) {
      expect(
        compilerCalls.filter(({ args }) => new RegExp(args.at(-1)!).test(`compiles ${source}`)),
      ).toHaveLength(1);
    }
    expect(testCalls.some(({ args }) => args.includes("--passWithNoTests"))).toBe(false);
    const testPaths = testCalls.flatMap(({ args }) =>
      args.filter((arg) => arg.endsWith(".test.ts")),
    );
    expect(testPaths.sort()).toEqual(
      sources.filter((source) => source.endsWith(".test.ts")).sort(),
    );
    expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
    expect(calls.flatMap(({ args }) => args).some((arg) => arg.startsWith(".repos/"))).toBe(false);
    expect(calls.some(({ args }) => args.includes("typecheck"))).toBe(false);
    expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
    expect(result.stdout).toContain("fixture stdout: vp");
    expect(result.stdout).toContain("fixture stderr: vp");
  },
);

it("lints an Astro component and runs knip when only it changed", () => {
  using project = launcherFixture();
  const page = "packages/example/Page.astro";
  project.write(page, "---\nconst title = 1;\n---\n<h1>{title}</h1>\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  // Only the affected package is linted and type checked.
  expect(calls.filter(({ args }) => args[1] === "lint").map(({ args }) => args)).toEqual([
    ["vp", "lint", "--no-error-on-unmatched-pattern", "packages/example"],
  ]);
  const commands = calls.map(({ args }) => args);
  expect(commands).toContainEqual(["run", "knip:check"]);
});

it.each(["install", "vp", "test"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  if (step === "test") project.write("packages/example/source.test.ts", "export {};\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  const label = step === "install" ? "unused patches" : step === "test" ? "test (1 files)" : "lint";
  expect(result.stdout).toContain(`FAIL  ${label}`);
  if (step === "test") {
    expect(result.stdout.indexOf("fixture stdout: test")).toBeLessThan(
      result.stdout.indexOf("> vp test (1 files)"),
    );
  }
  if (step === "vp") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed cache categories", () => {
  const base: InputCategoryDigests = {
    tracked: "a",
    untracked: "a",
    generated: "a",
    declarations: "a",
    env: "a",
    install: "a",
  };
  expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
    "generated files",
    "declarations",
  ]);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("vp", ["--compact"], { NOISY_STEP: "vp" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp lint  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  lint");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "vp",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@liverary/contracts";
import * as HostProcess from "@liverary/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import { make } from "./ComputerService.ts";

const threadA = ThreadId.make("computer-thread-a");
const threadB = ThreadId.make("computer-thread-b");
const nativeSnapshot = {
  snapshotId: "snapshot-a",
  app: { name: "notepad", pid: 41, bundleId: "notepad" },
  windowId: 5001,
  windowTitle: "Notes",
  windowBounds: { x: -1400, y: 20, width: 2000, height: 1000 },
  treeLines: ["0 Window Notes", "  3 Edit text"],
  elements: [{ index: 3, runtimeId: [42, 7] }],
  screenshotBase64: "aW1hZ2U=",
  screenshotWidth: 1000,
  screenshotHeight: 500,
  screenshotScale: 0.5,
  screenshotError: null,
};

const fixture = Effect.fn("ComputerService.test.fixture")(function* (
  replies: ReadonlyArray<unknown>,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly mode?: "desktop" | "web";
    readonly runtimePath?: string | null;
    readonly exists?: boolean;
  } = {},
) {
  const config = yield* ServerConfig.ServerConfig;
  const requests: Array<Record<string, unknown>> = [];
  const starts = { count: 0 };
  const responses = [...replies];
  const service = yield* make.pipe(
    Effect.provideService(ServerConfig.ServerConfig, {
      ...config,
      mode: options.mode ?? "desktop",
      computerUseRuntimePath:
        options.runtimePath === null ? undefined : (options.runtimePath ?? "/computer/runtime.ps1"),
    }),
    Effect.provideService(HostProcess.Platform, options.platform ?? "win32"),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ exists: () => Effect.succeed(options.exists ?? true) }),
    ),
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(
        Effect.fn("ComputerService.test.spawn")(function* (command) {
          starts.count += 1;
          const stdin = command._tag === "StandardCommand" ? command.options.stdin : undefined;
          if (!Stream.isStream(stdin))
            return yield* Effect.die("The helper needs an input stream.");
          const output = yield* Queue.unbounded<string, Cause.Done>();
          yield* Queue.offer(output, '{"ready":true}\n');
          yield* (stdin as Stream.Stream<Uint8Array, PlatformError.PlatformError>).pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => {
              requests.push(JSON.parse(line) as Record<string, unknown>);
              const response = responses.shift();
              return response === "exit"
                ? Queue.end(output)
                : Queue.offer(output, `${JSON.stringify(response)}\n`);
            }),
            Effect.forkScoped,
          );
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(starts.count),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.fromQueue(output).pipe(Stream.encodeText),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      ),
    ),
  );
  return { service, requests, starts };
});

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "liverary-computer-test-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("ComputerService", () => {
  it.effect.each([
    { platform: "linux" as const },
    { mode: "web" as const },
    { runtimePath: null },
    { exists: false },
  ])("reports an unavailable host without invoking the Windows helper (%j)", (options) =>
    Effect.gen(function* () {
      const { service } = yield* fixture([], options);
      expect((yield* service.status).available).toBe(false);
      const error = yield* Effect.flip(service.listApps);
      expect(error._tag).toBe("ComputerUnavailableError");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("binds screenshot coordinates to the observed process, window and scale", () =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture([
        { ok: true, snapshot: nativeSnapshot },
        { ok: true, snapshot: { ...nativeSnapshot, snapshotId: "snapshot-after-click" } },
      ]);
      const observed = yield* service.getState(threadA, { app: "notepad", windowId: 5001 });
      expect(observed.snapshot.tree).toBe("0 Window Notes\n  3 Edit text");
      expect(observed.screenshot).toEqual({
        mimeType: "image/png",
        data: "aW1hZ2U=",
        width: 1000,
        height: 500,
      });
      const after = yield* service.action(threadA, {
        action: "click",
        snapshotId: "snapshot-a",
        target: { x: 100, y: 50 },
        foreground: true,
      });
      expect(requests[1]).toMatchObject({
        tool: "click",
        app: "pid:41",
        windowId: 5001,
        windowBounds: { x: -1400, y: 20, width: 2000, height: 1000 },
        x: 200,
        y: 100,
        restoreWindow: true,
        mouse_button: "left",
        click_count: 1,
      });
      expect(after.snapshot.snapshotId).toBe("snapshot-after-click");
      const stale = yield* Effect.flip(
        service.action(threadA, {
          action: "click",
          snapshotId: "snapshot-a",
          target: { elementIndex: 3 },
        }),
      );
      expect(stale.message).toContain("latest snapshot");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps each thread's element references bound to its own snapshot", () =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture([
        { ok: true, snapshot: nativeSnapshot },
        {
          ok: true,
          snapshot: {
            ...nativeSnapshot,
            snapshotId: "snapshot-b",
            app: { name: "notepad", pid: 52, bundleId: "notepad" },
            windowId: 6001,
            elements: [{ index: 3, runtimeId: [88, 9] }],
          },
        },
        { ok: true, snapshot: { ...nativeSnapshot, snapshotId: "snapshot-a-new" } },
      ]);
      yield* service.getState(threadA, { app: "pid:41" });
      yield* service.getState(threadB, { app: "pid:52" });
      const crossThread = yield* Effect.flip(
        service.action(threadB, {
          action: "set_value",
          snapshotId: "snapshot-a",
          elementIndex: 3,
          value: "",
        }),
      );
      expect(crossThread.message).toContain("latest snapshot");
      yield* service.action(threadA, {
        action: "set_value",
        snapshotId: "snapshot-a",
        elementIndex: 3,
        value: "",
      });
      expect(requests[2]).toMatchObject({
        tool: "set_value",
        app: "pid:41",
        windowId: 5001,
        element: { index: 3, runtimeId: [42, 7] },
        value: "",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses missing elements and out-of-image coordinates before sending input", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture([{ ok: true, snapshot: nativeSnapshot }]);
      yield* service.getState(threadA, { app: "notepad" });
      const missing = yield* Effect.flip(
        service.action(threadA, {
          action: "click",
          snapshotId: "snapshot-a",
          target: { elementIndex: 99 },
        }),
      );
      expect(missing.message).toContain("Element 99");
      const outside = yield* Effect.flip(
        service.action(threadA, {
          action: "click",
          snapshotId: "snapshot-a",
          target: { x: 1000, y: 20 },
        }),
      );
      expect(outside.message).toContain("inside this snapshot");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("returns a readable tree when capture fails and refuses screenshot coordinates", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture([
        {
          ok: true,
          snapshot: {
            ...nativeSnapshot,
            screenshotBase64: null,
            screenshotWidth: null,
            screenshotHeight: null,
            screenshotScale: null,
            screenshotError: { message: "The window could not be captured." },
          },
        },
      ]);
      const state = yield* service.getState(threadA, { app: "notepad" });
      expect(state.snapshot.tree).toContain("3 Edit text");
      expect(state.screenshot).toBeNull();
      expect(state.screenshotError).toBe("The window could not be captured.");
      const failure = yield* Effect.flip(
        service.action(threadA, {
          action: "click",
          snapshotId: "snapshot-a",
          target: { x: 10, y: 10 },
        }),
      );
      expect(failure.message).toContain("fresh image");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("does not repeat a failed input and invalidates the pre-action snapshot", () =>
    Effect.gen(function* () {
      const { service } = yield* fixture([
        { ok: true, snapshot: nativeSnapshot },
        { ok: false, error: "window_not_responding: the action may already have been delivered" },
      ]);
      yield* service.getState(threadA, { app: "notepad" });
      const first = yield* Effect.flip(
        service.action(threadA, {
          action: "type_text",
          snapshotId: "snapshot-a",
          text: "hello",
          elementIndex: 3,
        }),
      );
      expect(first.message).toContain("may already have been delivered");
      const retry = yield* Effect.flip(
        service.action(threadA, {
          action: "type_text",
          snapshotId: "snapshot-a",
          text: "hello",
          elementIndex: 3,
        }),
      );
      expect(retry.message).toContain("latest snapshot");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps one helper for a run of operations and replaces one that exited", () =>
    Effect.gen(function* () {
      const apps = { ok: true, apps: [{ name: "notepad", pid: 41 }] };
      const { service, starts } = yield* fixture([apps, apps, "exit", apps]);
      yield* service.listApps;
      yield* service.listApps;
      expect(starts.count).toBe(1);
      const exited = yield* Effect.flip(service.listApps);
      expect(exited.message).toContain("exited before returning a result");
      expect((yield* service.listApps).apps).toHaveLength(1);
      expect(starts.count).toBe(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("keeps a Store app approved when its window title changes", () =>
    Effect.gen(function* () {
      const titled = (name: string, bundleId: string) => ({
        ok: true,
        snapshot: { ...nativeSnapshot, app: { name, pid: 41, bundleId } },
      });
      const { service } = yield* fixture([
        titled("Inbox - Mail", "HxOutlook"),
        titled("Sent - Mail", "HxOutlook"),
        titled("Inbox - Mail", "OtherMail"),
      ]);
      const observe = Effect.gen(function* () {
        const state = yield* service.getState(threadA, { app: "pid:41" });
        expect(state.snapshot.app).not.toHaveProperty("bundleId");
        return yield* service.actionTarget(threadA, {
          action: "click",
          snapshotId: "snapshot-a",
          target: { elementIndex: 3 },
        });
      });
      const first = yield* observe;
      expect(first).toMatchObject({ app: "Inbox - Mail", approved: false });
      yield* service.approveApp(threadA, first!.approvalKey);
      expect(yield* observe).toMatchObject({ app: "Sent - Mail", approved: true });
      expect(yield* observe).toMatchObject({ app: "Inbox - Mail", approved: false });
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    { reason: "value_mismatch", warning: "does not hold the text" },
    { reason: "text_mismatch", warning: "does not hold the text" },
    { reason: "accessibility_action_unasserted", warning: "did not change" },
    { reason: "window_changed", warning: "window closed" },
    { reason: "clipboard_not_restored", warning: "clipboard" },
    { reason: "readback_unsupported", warning: undefined },
  ])("tells the agent when an action did not land as sent (%j)", ({ reason, warning }) =>
    Effect.gen(function* () {
      const { service } = yield* fixture([
        { ok: true, snapshot: nativeSnapshot },
        {
          ok: true,
          action: { path: "accessibility", verification: { state: "unverified", reason } },
          snapshot: nativeSnapshot,
        },
      ]);
      yield* service.getState(threadA, { app: "notepad" });
      const result = yield* service.action(threadA, {
        action: "set_value",
        snapshotId: "snapshot-a",
        elementIndex: 3,
        value: "hello",
      });
      if (warning === undefined) expect(result).not.toHaveProperty("actionWarning");
      else expect(result.actionWarning).toContain(warning);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    { matchesRequest: true, approved: true },
    { matchesRequest: false, approved: false },
  ])(
    "passes a launch approval only to the app that was asked for (%j)",
    ({ matchesRequest, approved }) =>
      Effect.gen(function* () {
        const mail = { name: "Inbox", pid: 41, bundleId: "mail" };
        const { service } = yield* fixture([
          { ok: true, app: mail, windowId: null, matchesRequest },
          { ok: true, snapshot: { ...nativeSnapshot, app: mail } },
        ]);
        yield* service.approveApp(threadA, "calc");
        yield* service.action(threadA, { action: "launch_app", app: "calc" });
        const target = yield* service.actionTarget(threadA, {
          action: "click",
          snapshotId: "snapshot-a",
          target: { elementIndex: 3 },
        });
        expect(target).toEqual({ app: "Inbox", approvalKey: "mail", approved });
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each([
    { windowId: null, observe: { tool: "get_app_state", app: "pid:41", requestId: 1 } },
    {
      windowId: 5001,
      observe: { tool: "get_app_state", app: "pid:41", windowId: 5001, requestId: 1 },
    },
  ])(
    "observes the returned process and window after launching an app (%j)",
    ({ windowId, observe }) =>
      Effect.gen(function* () {
        const { service, requests } = yield* fixture([
          { ok: true, app: nativeSnapshot.app, windowId, matchesRequest: true },
          { ok: true, snapshot: nativeSnapshot },
        ]);
        const result = yield* service.action(threadA, { action: "launch_app", app: "notepad.exe" });
        expect(requests).toEqual([
          { tool: "launch_app", app: "notepad.exe", activate: false, requestId: 1 },
          observe,
        ]);
        expect(result.snapshot.windowId).toBe(5001);
      }).pipe(Effect.provide(layer)),
  );
});

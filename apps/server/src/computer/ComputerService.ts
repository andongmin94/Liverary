import {
  type ComputerActionInput,
  ComputerApp,
  type ComputerAppInput,
  ComputerAppsResult,
  type ComputerError,
  type ComputerGetStateInput,
  ComputerOperationError,
  type ComputerStateResult,
  type ComputerStatus,
  type ComputerTarget,
  ComputerUnavailableError,
  ComputerWindowsResult,
  type ThreadId,
} from "@liverary/contracts";
import * as HostProcess from "@liverary/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";

const WindowBounds = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
const NativeElement = Schema.Struct({
  index: Schema.Int,
  runtimeId: Schema.Array(Schema.Int),
});
// A Store app is named by its window title, which changes; bundleId is its process name.
const NativeApp = Schema.Struct({ ...ComputerApp.fields, bundleId: Schema.String });
const NativeSnapshot = Schema.Struct({
  snapshotId: Schema.String,
  app: NativeApp,
  windowId: Schema.Int,
  windowTitle: Schema.String,
  windowBounds: Schema.NullOr(WindowBounds),
  treeLines: Schema.Array(Schema.String),
  elements: Schema.Array(NativeElement),
  screenshotBase64: Schema.NullOr(Schema.String),
  screenshotWidth: Schema.NullOr(Schema.Number),
  screenshotHeight: Schema.NullOr(Schema.Number),
  screenshotScale: Schema.NullOr(Schema.Number),
  screenshotError: Schema.NullOr(Schema.Struct({ message: Schema.String })),
});
type NativeSnapshot = typeof NativeSnapshot.Type;
type SavedSnapshot = Pick<
  NativeSnapshot,
  | "snapshotId"
  | "app"
  | "windowId"
  | "windowBounds"
  | "elements"
  | "screenshotWidth"
  | "screenshotHeight"
  | "screenshotScale"
>;
const SnapshotResponse = Schema.Struct({ snapshot: NativeSnapshot });
const ActionResponse = Schema.Struct({
  ...SnapshotResponse.fields,
  action: Schema.optional(
    Schema.Struct({
      verification: Schema.optional(
        Schema.NullOr(Schema.Struct({ reason: Schema.optional(Schema.String) })),
      ),
    }),
  ),
});
const TEXT_MISMATCH =
  "The field does not hold the text that was sent. Check its value in this tree before continuing.";
/** Helper outcomes the agent must know about; the others only say the result could not be read. */
const ACTION_WARNINGS = new Map([
  ["value_mismatch", TEXT_MISMATCH],
  ["text_mismatch", TEXT_MISMATCH],
  [
    "accessibility_action_unasserted",
    "The field did not change after the text was sent. Check its value in this tree before retrying.",
  ],
  ["window_changed", "The target window closed. This state shows the app's main window instead."],
  [
    "clipboard_not_restored",
    "The text was pasted, but the user's previous clipboard could not be put back. Tell the user.",
  ],
]);
const Envelope = Schema.Struct({ ok: Schema.Boolean, error: Schema.optional(Schema.String) });
const decodeEnvelope = Schema.decodeUnknownEffect(Envelope);
/** Snapshots kept at once; an agent whose snapshot was dropped reads the window again. */
const MAX_SNAPSHOTS = 16;
const RuntimeJson = Schema.fromJsonString(Schema.Unknown);
const encodeRuntimeJson = Schema.encodeEffect(RuntimeJson);
const decodeRuntimeJson = Schema.decodeUnknownEffect(RuntimeJson);

class ComputerHelperStartError extends Schema.TaggedError<ComputerHelperStartError>()(
  "ComputerHelperStartError",
  { detail: Schema.String, cause: Schema.Defect() },
) {
  override get message() {
    return `The Windows computer-control helper could not be started: ${this.detail} Nothing was sent.`;
  }
}

export class ComputerService extends Context.Service<
  ComputerService,
  {
    readonly status: Effect.Effect<ComputerStatus>;
    readonly listApps: Effect.Effect<ComputerAppsResult, ComputerError>;
    readonly listWindows: (
      input: ComputerAppInput,
    ) => Effect.Effect<ComputerWindowsResult, ComputerError>;
    readonly getState: (
      threadId: ThreadId,
      input: ComputerGetStateInput,
    ) => Effect.Effect<ComputerStateResult, ComputerError>;
    readonly action: (
      threadId: ThreadId,
      input: ComputerActionInput,
    ) => Effect.Effect<ComputerStateResult, ComputerError>;
    /** The app an action would control, or undefined when its snapshot is no longer current. */
    readonly actionTarget: (
      threadId: ThreadId,
      input: ComputerActionInput,
    ) => Effect.Effect<
      { readonly app: string; readonly approvalKey: string; readonly approved: boolean } | undefined
    >;
    /** Keeps the person's approval of one app for this thread until the server restarts. */
    readonly approveApp: (threadId: ThreadId, approvalKey: string) => Effect.Effect<void>;
  }
>()("liverary-server/computer/ComputerService") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const lock = yield* Semaphore.make(1);
  const snapshots = new Map<ThreadId, SavedSnapshot>();
  const approvedApps = new Map<ThreadId, Set<string>>();
  const approve = (threadId: ThreadId, approvalKey: string) => {
    const apps = approvedApps.get(threadId) ?? new Set<string>();
    apps.add(approvalKey.toLowerCase());
    approvedApps.set(threadId, apps);
  };
  const isApproved = (threadId: ThreadId, approvalKey: string) =>
    approvedApps.get(threadId)?.has(approvalKey.toLowerCase()) === true;

  const status = Effect.gen(function* (): Effect.fn.Return<ComputerStatus> {
    if (platform !== "win32") {
      return {
        available: false,
        platform,
        reason:
          "Computer control requires the native Windows desktop environment; remote environments and WSL are unavailable.",
      };
    }
    if (config.mode !== "desktop" || !config.computerUseRuntimePath) {
      return {
        available: false,
        platform,
        reason: "Computer control is available only in the local Liverary desktop environment.",
      };
    }
    const exists = yield* fs
      .exists(config.computerUseRuntimePath)
      .pipe(Effect.orElseSucceed(() => false));
    return {
      available: exists,
      platform,
      reason: exists
        ? null
        : "The bundled Windows computer-control helper is missing. Reinstall Liverary.",
    };
  });

  const startHelper = Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array>();
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          path.join(
            environment.SystemRoot ?? environment.SYSTEMROOT ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            // Explorer marks files it extracts from a downloaded ZIP, and RemoteSigned refuses those.
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            config.computerUseRuntimePath!,
            "-Serve",
          ],
          { stdin: Stream.fromQueue(input), forceKillAfter: "2 seconds" },
        ),
      )
      .pipe(
        Effect.mapError((cause) => new ComputerHelperStartError({ detail: cause.message, cause })),
      );
    let stderr = "";
    const stderrReader = yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((text) =>
        Effect.sync(() => {
          stderr = (stderr + text).slice(-2_048);
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    const lines = yield* Queue.unbounded<string, Cause.Done>();
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Queue.offer(lines, line)),
      Effect.ignore,
      Effect.andThen(Fiber.await(stderrReader)),
      Effect.ensuring(Queue.end(lines)),
      Effect.forkScoped,
    );
    // The first line says the helper is ready; no request has been sent before it.
    yield* Queue.take(lines).pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError(
        (cause) =>
          new ComputerHelperStartError({
            detail: stderr.trim() || "It did not become ready.",
            cause,
          }),
      ),
    );
    return { input, lines, stderr: () => ({ message: stderr.trim() }) };
  });
  // Starting the helper takes longer than most operations, so a run of them shares one.
  const helpers = yield* RcRef.make({ acquire: startHelper, idleTimeToLive: "1 minute" });

  const run = Effect.fn("ComputerService.run")(function* <A>(
    operation: Readonly<Record<string, unknown>> & { readonly tool: string },
    schema: Schema.Codec<A>,
  ) {
    const availability = yield* status;
    if (!availability.available) {
      return yield* new ComputerUnavailableError({ message: availability.reason! });
    }
    const fail = (message: string) =>
      new ComputerOperationError({ operation: operation.tool, message });
    const request = yield* encodeRuntimeJson({ ...operation, requestId: 1 }).pipe(
      Effect.mapError(() => fail("The computer operation could not be encoded.")),
    );
    const response = yield* Effect.gen(function* () {
      const helper = yield* RcRef.get(helpers);
      yield* Queue.offer(helper.input, new TextEncoder().encode(`${request}\n`));
      const line = yield* Queue.take(helper.lines).pipe(
        Effect.catchTags({ Done: () => Effect.sync(() => helper.stderr()) }),
        Effect.timeout("30 seconds"),
        Effect.mapError(() =>
          fail(
            "The Windows computer-control helper did not answer in time. The operation was not retried; input may already have been delivered.",
          ),
        ),
      );
      if (typeof line !== "string") {
        return yield* fail(
          line.message ||
            "The Windows computer-control helper exited before returning a result. Input may already have been delivered.",
        );
      }
      const reply = yield* decodeRuntimeJson(line).pipe(
        Effect.mapError(() =>
          fail(
            "The Windows computer-control helper returned an invalid response. Input may already have been delivered.",
          ),
        ),
      );
      return reply;
    }).pipe(
      // A request that ended without its reply would leave that reply for the next one to read.
      Effect.onError(() => RcRef.invalidate(helpers)),
      Effect.scoped,
      Effect.catchTags({ ComputerHelperStartError: (error) => fail(error.message) }),
    );
    const envelope = yield* decodeEnvelope(response).pipe(
      Effect.mapError(() =>
        fail("The Windows computer-control helper returned an invalid result."),
      ),
    );
    if (!envelope.ok) return yield* fail(envelope.error ?? "The computer operation failed.");
    return yield* Schema.decodeUnknownEffect(schema)(response).pipe(
      Effect.mapError(() =>
        fail("The Windows computer-control helper returned an invalid result."),
      ),
    );
  });

  const saveSnapshot = (threadId: ThreadId, snapshot: NativeSnapshot): ComputerStateResult => {
    const {
      snapshotId,
      app,
      windowId,
      windowBounds,
      elements,
      screenshotWidth,
      screenshotHeight,
      screenshotScale,
    } = snapshot;
    snapshots.delete(threadId);
    for (const oldest of snapshots.keys()) {
      if (snapshots.size < MAX_SNAPSHOTS) break;
      snapshots.delete(oldest);
    }
    snapshots.set(threadId, {
      snapshotId,
      app,
      windowId,
      windowBounds,
      elements,
      screenshotWidth,
      screenshotHeight,
      screenshotScale,
    });
    const captured =
      snapshot.screenshotBase64 !== null &&
      screenshotWidth !== null &&
      screenshotWidth > 0 &&
      screenshotHeight !== null &&
      screenshotHeight > 0 &&
      screenshotScale !== null &&
      screenshotScale > 0;
    return {
      snapshot: {
        snapshotId,
        app: { name: app.name, pid: app.pid },
        windowId,
        windowTitle: snapshot.windowTitle,
        coordinateSpace: "screenshot",
        tree: snapshot.treeLines.join("\n"),
      },
      screenshot: captured
        ? {
            mimeType: "image/png",
            data: snapshot.screenshotBase64!,
            width: screenshotWidth,
            height: screenshotHeight,
          }
        : null,
      screenshotError: captured
        ? null
        : (snapshot.screenshotError?.message ??
          "The window screenshot could not be captured. Use the accessibility tree; screenshot coordinates are unavailable."),
    };
  };

  const readState = Effect.fn("ComputerService.readState")(function* (
    threadId: ThreadId,
    input: ComputerGetStateInput,
  ) {
    const result = yield* run(
      {
        tool: "get_app_state",
        app: input.app,
        ...(input.windowId === undefined ? {} : { windowId: input.windowId }),
      },
      SnapshotResponse,
    );
    return saveSnapshot(threadId, result.snapshot);
  });

  const element = (snapshot: SavedSnapshot, index: number) => {
    const found = snapshot.elements.find((entry) => entry.index === index);
    return found === undefined
      ? Effect.fail(
          new ComputerOperationError({
            operation: "action",
            message: `Element ${index} is not in this snapshot. Call computer_get_state again.`,
          }),
        )
      : Effect.succeed(found);
  };

  const target = Effect.fn("ComputerService.target")(function* (
    snapshot: SavedSnapshot,
    input: ComputerTarget,
  ) {
    if ("elementIndex" in input) return { element: yield* element(snapshot, input.elementIndex) };
    const { screenshotScale: scale, screenshotWidth: width, screenshotHeight: height } = snapshot;
    if (
      scale === null ||
      scale <= 0 ||
      width === null ||
      height === null ||
      input.x >= width ||
      input.y >= height
    ) {
      return yield* new ComputerOperationError({
        operation: "action",
        message:
          "Coordinates must be inside this snapshot's screenshot. Call computer_get_state for a fresh image.",
      });
    }
    return { x: input.x / scale, y: input.y / scale };
  });

  const action = Effect.fn("ComputerService.action")(function* (
    threadId: ThreadId,
    input: ComputerActionInput,
  ) {
    if (input.action === "launch_app") {
      const launched = yield* run(
        { tool: "launch_app", app: input.app, activate: input.foreground === true },
        Schema.Struct({
          app: NativeApp,
          windowId: Schema.optional(Schema.NullOr(Schema.Int)),
          matchesRequest: Schema.Boolean,
        }),
      );
      // The launched process can carry another name than the one the person approved. A window that
      // merely opened around the launch may be another app, which needs its own approval.
      if (launched.matchesRequest && isApproved(threadId, input.app))
        approve(threadId, launched.app.bundleId);
      return yield* readState(threadId, {
        app: `pid:${launched.app.pid}`,
        ...(launched.windowId == null ? {} : { windowId: launched.windowId }),
      });
    }
    const snapshot = snapshots.get(threadId);
    if (snapshot === undefined || snapshot.snapshotId !== input.snapshotId) {
      return yield* new ComputerOperationError({
        operation: input.action,
        message:
          "This is not the latest snapshot for this thread. Call computer_get_state before acting.",
      });
    }
    const base = {
      app: `pid:${snapshot.app.pid}`,
      windowId: snapshot.windowId,
      windowBounds: snapshot.windowBounds,
      restoreWindow: input.foreground === true,
    };
    const operationFor = function* () {
      switch (input.action) {
        case "click":
          return {
            ...base,
            tool: "click",
            ...(yield* target(snapshot, input.target)),
            mouse_button: input.button ?? "left",
            click_count: input.count ?? 1,
            modifiers: input.modifiers,
          };
        case "scroll":
          return {
            ...base,
            tool: "scroll",
            ...(yield* target(snapshot, input.target)),
            direction: input.direction,
            pages: input.pages ?? 1,
          };
        case "drag": {
          const from = yield* target(snapshot, input.from);
          const to = yield* target(snapshot, input.to);
          return {
            ...base,
            tool: "drag",
            ...("element" in from
              ? { fromElement: from.element }
              : { from_x: from.x, from_y: from.y }),
            ...("element" in to ? { toElement: to.element } : { to_x: to.x, to_y: to.y }),
          };
        }
        case "type_text":
          return {
            ...base,
            tool: "type_text",
            text: input.text,
            ...(input.elementIndex === undefined
              ? {}
              : { element: yield* element(snapshot, input.elementIndex) }),
          };
        case "paste_text":
          return { ...base, tool: "paste_text", text: input.text };
        case "press_key":
        case "hotkey":
          return { ...base, tool: input.action, key: input.key };
        case "set_value":
          return {
            ...base,
            tool: "set_value",
            element: yield* element(snapshot, input.elementIndex),
            value: input.value,
          };
        case "perform_action":
          return {
            ...base,
            tool: "perform_secondary_action",
            element: yield* element(snapshot, input.elementIndex),
            action: input.name,
          };
      }
    };
    const operation = yield* operationFor();
    // A failed input can already have changed the window, so its old snapshot cannot be reused.
    snapshots.delete(threadId);
    const result = yield* run(operation, ActionResponse);
    const state = saveSnapshot(threadId, result.snapshot);
    const actionWarning = ACTION_WARNINGS.get(result.action?.verification?.reason ?? "");
    return actionWarning === undefined ? state : { ...state, actionWarning };
  });

  return ComputerService.of({
    status,
    listApps: lock.withPermits(1)(run({ tool: "list_apps" }, ComputerAppsResult)),
    listWindows: Effect.fn("ComputerService.listWindows")((input) =>
      lock.withPermits(1)(run({ tool: "list_windows", app: input.app }, ComputerWindowsResult)),
    ),
    getState: Effect.fn("ComputerService.getState")((threadId, input) =>
      lock.withPermits(1)(readState(threadId, input)),
    ),
    action: Effect.fn("ComputerService.lockedAction")((threadId, input) =>
      lock.withPermits(1)(action(threadId, input)),
    ),
    actionTarget: Effect.fn("ComputerService.actionTarget")((threadId, input) =>
      Effect.sync(() => {
        if (input.action === "launch_app") {
          return {
            app: input.app,
            approvalKey: input.app,
            approved: isApproved(threadId, input.app),
          };
        }
        const snapshot = snapshots.get(threadId);
        if (snapshot?.snapshotId !== input.snapshotId) return undefined;
        const { name, bundleId } = snapshot.app;
        return { app: name, approvalKey: bundleId, approved: isApproved(threadId, bundleId) };
      }),
    ),
    approveApp: Effect.fn("ComputerService.approveApp")((threadId, approvalKey) =>
      Effect.sync(() => approve(threadId, approvalKey)),
    ),
  });
});

export const layer = Layer.effect(ComputerService, make);

import type { Session, WebContents } from "electron";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class PreviewRecordingArmConflictError extends Schema.TaggedError<PreviewRecordingArmConflictError>()(
  "PreviewRecordingArmConflictError",
  {
    tabId: Schema.String,
    webContentsId: Schema.Number,
    armedTabId: Schema.String,
  },
) {
  override get message(): string {
    return `Preview tab ${this.armedTabId} is still claiming the capture stream, so recording could not start for tab ${this.tabId}`;
  }
}

export class PreviewRecordingCaptureUnavailableError extends Schema.TaggedError<PreviewRecordingCaptureUnavailableError>()(
  "PreviewRecordingCaptureUnavailableError",
  {
    tabId: Schema.String,
    webContentsId: Schema.Number,
  },
) {
  override get message(): string {
    return `Preview recording capture is unavailable for tab ${this.tabId} in WebContents ${this.webContentsId}`;
  }
}

const GRANT_DURATION = Duration.seconds(10);

interface RecordingGrant {
  readonly tabId: string;
  readonly guest: WebContents;
  readonly session: Session;
  readonly frameTreeNodeId: number;
  readonly expiresAt: bigint;
}

// Starts are serialized per tab by the manager. Electron's display-media request
// has no tab ID, so only one grant may be outstanding across all those starts.
export const makeRecordingSessions = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const handlers = new WeakSet<Session>();
  const starting = new Map<string, Deferred.Deferred<void>>();
  let pending: RecordingGrant | undefined;

  // Check at the point of use, including in Electron's synchronous callback.
  // A consumed or revoked grant leaves no expiry fiber holding the guest alive.
  const currentGrant = () => {
    if (
      pending &&
      (pending.guest.isDestroyed() || clock.monotonicTimeNanosUnsafe() >= pending.expiresAt)
    ) {
      pending = undefined;
    }
    return pending;
  };

  const installHandler = (session: Session) => {
    if (handlers.has(session)) return;
    session.setDisplayMediaRequestHandler((request, callback) => {
      const grant = currentGrant();
      if (grant?.session !== session || request.frame?.frameTreeNodeId !== grant.frameTreeNodeId) {
        callback({});
        return;
      }
      pending = undefined;
      callback({ video: grant.guest.mainFrame });
    });
    handlers.add(session);
  };

  const cancel = (tabId: string) => {
    if (pending?.tabId === tabId) pending = undefined;
    const cancelled = starting.get(tabId);
    if (cancelled) Deferred.doneUnsafe(cancelled, Effect.void);
  };

  const cancelAll = () => {
    pending = undefined;
    for (const tabId of starting.keys()) cancel(tabId);
  };

  const arm = Effect.fn("PreviewManager.armPendingRecording")(function* (
    tabId: string,
    guest: WebContents,
    host: WebContents,
  ) {
    const previous = currentGrant();
    if (previous && previous.tabId !== tabId) {
      return yield* new PreviewRecordingArmConflictError({
        tabId,
        webContentsId: guest.id,
        armedTabId: previous.tabId,
      });
    }
    installHandler(host.session);
    pending = {
      tabId,
      guest,
      session: host.session,
      frameTreeNodeId: host.mainFrame.frameTreeNodeId,
      expiresAt: clock.monotonicTimeNanosUnsafe() + Duration.toNanosUnsafe(GRANT_DURATION),
    };
  });

  const start = Effect.fn("RecordingSessions.start")(function* <E, E2>(
    tabId: string,
    guest: WebContents,
    host: WebContents,
    prepare: Effect.Effect<void, E>,
    trigger: Effect.Effect<unknown, E2>,
  ) {
    const cancelled = yield* Deferred.make<void>();
    const request = Effect.gen(function* () {
      yield* prepare;
      yield* arm(tabId, guest, host);
      return yield* trigger.pipe(
        Effect.timeoutOrElse({
          duration: GRANT_DURATION,
          orElse: () => Effect.succeed(false),
        }),
      );
    });
    starting.set(tabId, cancelled);
    const requested = yield* Effect.raceFirst(request, Deferred.await(cancelled)).pipe(
      Effect.ensuring(Effect.sync(() => starting.delete(tabId))),
    );
    if (requested !== true) {
      return yield* new PreviewRecordingCaptureUnavailableError({ tabId, webContentsId: host.id });
    }
  });

  return { start, cancel, cancelAll };
});

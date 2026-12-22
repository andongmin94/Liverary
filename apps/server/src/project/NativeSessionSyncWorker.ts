import type { ProviderInstanceId } from "@liverary/contracts";
import type { ProviderInstance } from "@liverary/provider-core/server/driver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { NativeSessionSync } from "./NativeSessionSync.ts";

const TICKS_PER_FULL_SYNC = 20;

/** Files invalidate the catalog; only the provider's own APIs determine session state. */
export const run = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const sync = yield* NativeSessionSync;
  const fs = yield* FileSystem.FileSystem;
  const instanceChanges = yield* registry.subscribeChanges;
  const retryFailed = sync.retryFailedLifecycle.pipe(Effect.ignoreCause({ log: true }));
  yield* retryFailed;
  const watches = Map.groupBy(
    (yield* registry.listInstances).flatMap((instance) =>
      instance.enabled
        ? (instance.nativeSessions?.watchPaths ?? []).map((path) => ({
            path,
            instanceId: instance.instanceId,
            matches: instance.nativeSessions?.isSessionChange,
          }))
        : [],
    ),
    (watch) => watch.path,
  );
  const watched = new Set(watches.keys());
  const needsPolling = Effect.fn("NativeSessionSyncWorker.needsPolling")(function* (
    instance: ProviderInstance,
  ) {
    if (!instance.enabled || instance.nativeSessions === undefined) return false;
    const paths = instance.nativeSessions.watchPaths ?? [];
    if (paths.length === 0) return true;
    // A folder that does not exist holds no sessions; once it appears it is polled.
    for (const path of paths) {
      if (!watched.has(path) && (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false)))) {
        return true;
      }
    }
    return false;
  });
  const pending = { full: false, changed: new Set<ProviderInstanceId>() };
  // A change seen while its thread was running is skipped, so it is checked once more later.
  const recheck = new Set<ProviderInstanceId>();
  // A sync skips providers not known to be installed, and their checks finish after startup.
  const installed = new Set<ProviderInstanceId>();
  let ticks = 0;
  const changes = Stream.mergeAll(
    [
      Stream.fromSubscription(instanceChanges).pipe(
        Stream.tap(() =>
          Effect.suspend(() => {
            pending.full = true;
            return retryFailed;
          }),
        ),
      ),
      providers.streamChanges.pipe(
        Stream.filter((snapshots) => {
          let found = false;
          for (const snapshot of snapshots) {
            if (!snapshot.installed) installed.delete(snapshot.instanceId);
            else if (!installed.has(snapshot.instanceId)) {
              installed.add(snapshot.instanceId);
              pending.changed.add(snapshot.instanceId);
              found = true;
            }
          }
          return found;
        }),
        Stream.map(() => undefined),
      ),
      // Providers without filesystem notifications and newly configured paths are polled.
      Stream.tick("30 seconds").pipe(
        Stream.tap(() =>
          Effect.gen(function* () {
            if (++ticks % TICKS_PER_FULL_SYNC === 0) pending.full = true;
            for (const instance of yield* registry.listInstances) {
              if (yield* needsPolling(instance)) pending.changed.add(instance.instanceId);
            }
            for (const instanceId of recheck) pending.changed.add(instanceId);
            recheck.clear();
          }),
        ),
      ),
      ...Array.from(watches, ([path, watchers]) =>
        fs.watch(path, { recursive: true }).pipe(
          Stream.filter((event) => {
            const changed = watchers.filter(({ matches }) => !matches || matches(event));
            for (const { instanceId } of changed) {
              pending.changed.add(instanceId);
              recheck.add(instanceId);
            }
            return changed.length > 0;
          }),
          Stream.map(() => undefined),
          Stream.catch(() => Stream.empty),
          Stream.ensuring(Effect.sync(() => watched.delete(path))),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  );
  const started = yield* Deferred.make<void>();
  const startupSync = sync.sync.pipe(
    Effect.ignoreCause({ log: true }),
    Effect.andThen(Deferred.succeed(started, undefined)),
  );
  // Watching starts with the first sync, so a change made while it runs is synced after it.
  const syncChanges = changes.pipe(
    Stream.groupedWithin(1024, "3 seconds"),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() =>
      Effect.andThen(Deferred.await(started), () => {
        const { full, changed } = pending;
        if (!full && changed.size === 0) return Effect.void;
        pending.full = false;
        pending.changed = new Set();
        return full
          ? sync.sync.pipe(Effect.ignoreCause({ log: true }))
          : sync.syncInstances(changed).pipe(
              Effect.ignoreCause({ log: true }),
              // A running turn writes its transcript constantly; leave room between passes.
              Effect.andThen(Effect.sleep("10 seconds")),
            );
      }),
    ),
  );
  yield* Effect.all([startupSync, syncChanges], { concurrency: "unbounded", discard: true });
});

import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { NativeSessionSync } from "./NativeSessionSync.ts";

const TICKS_PER_FULL_SYNC = 20;

/** Files invalidate the catalog; only the provider's own APIs determine session state. */
export const run = Effect.gen(function* () {
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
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
  const isWatched = (instance: ProviderInstance) => {
    const paths = instance.nativeSessions?.watchPaths ?? [];
    return paths.length > 0 && paths.every((path) => watched.has(path));
  };
  const pending = { full: false, changed: new Set<ProviderInstanceId>() };
  // A change seen while its thread was running is skipped, so it is checked once more later.
  const recheck = new Set<ProviderInstanceId>();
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
      // Providers without filesystem notifications and newly configured paths are polled.
      Stream.tick("30 seconds").pipe(
        Stream.tap(() =>
          registry.listInstances.pipe(
            Effect.map((instances) => {
              if (++ticks % TICKS_PER_FULL_SYNC === 0) pending.full = true;
              for (const instance of instances) {
                if (instance.enabled && !isWatched(instance)) {
                  pending.changed.add(instance.instanceId);
                }
              }
              for (const instanceId of recheck) pending.changed.add(instanceId);
              recheck.clear();
            }),
          ),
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
  yield* sync.sync.pipe(Effect.ignoreCause({ log: true }));
  yield* changes.pipe(
    Stream.groupedWithin(1024, "3 seconds"),
    Stream.buffer({ capacity: 1, strategy: "sliding" }),
    Stream.runForEach(() =>
      Effect.suspend(() => {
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
});

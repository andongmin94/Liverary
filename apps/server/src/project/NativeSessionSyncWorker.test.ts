import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { NativeSessionSync } from "./NativeSessionSync.ts";
import * as NativeSessionSyncWorker from "./NativeSessionSyncWorker.ts";

it.effect(
  "retains registry changes during startup retry and polls only providers without watched files",
  () =>
    Effect.gen(function* () {
      const changes = yield* PubSub.unbounded<void>();
      const startupRetry = yield* Deferred.make<void>();
      const releaseStartup = yield* Deferred.make<void>();
      const registryRetried = yield* Deferred.make<void>();
      const synced = yield* Queue.unbounded<number>();
      const polled = yield* Queue.unbounded<ReadonlyArray<string>>();
      let attempts = 0;
      yield* NativeSessionSyncWorker.run.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
              listInstances: Effect.succeed([
                { instanceId: "codex", enabled: true, nativeSessions: {} },
                {
                  instanceId: "claude",
                  enabled: true,
                  nativeSessions: { watchPaths: ["/claude"] },
                },
              ] as never),
              subscribeChanges: PubSub.subscribe(changes),
            }),
            Layer.mock(NativeSessionSync)({
              retryFailedLifecycle: Effect.gen(function* () {
                attempts++;
                if (attempts === 1) {
                  yield* Deferred.succeed(startupRetry, undefined);
                  yield* Deferred.await(releaseStartup);
                } else {
                  yield* Deferred.succeed(registryRetried, undefined);
                }
              }),
              sync: Effect.suspend(() => Queue.offer(synced, attempts)).pipe(Effect.asVoid),
              syncInstances: (ids) => Queue.offer(polled, [...ids]).pipe(Effect.asVoid),
            }),
            FileSystem.layerNoop({ watch: () => Stream.never }),
          ),
        ),
        Effect.forkScoped,
      );
      yield* Deferred.await(startupRetry);
      yield* PubSub.publish(changes, undefined);
      yield* Deferred.succeed(releaseStartup, undefined);
      expect(yield* Queue.take(synced)).toBeGreaterThanOrEqual(1);
      yield* Deferred.await(registryRetried);
      yield* Effect.forkScoped(Effect.forever(TestClock.adjust("1 second")));
      expect(yield* Queue.take(synced)).toBe(2);
      expect(yield* Queue.take(polled)).toEqual(["codex"]);
      expect(attempts).toBe(2);
    }).pipe(Effect.scoped),
);

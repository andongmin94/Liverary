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
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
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
                  nativeSessions: { watchPaths: ["/claude", "/missing"] },
                },
                { instanceId: "antigravity", enabled: true },
              ] as never),
              subscribeChanges: PubSub.subscribe(changes),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({ streamChanges: Stream.never }),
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
            FileSystem.layerNoop({
              exists: (path) => Effect.succeed(path !== "/missing"),
              watch: (path) => (path === "/missing" ? Stream.empty : Stream.never),
            }),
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

it.effect("syncs a change made while the startup sync was still reading", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const changed = yield* Deferred.make<void>();
    const synced = yield* Queue.unbounded<ReadonlyArray<string>>();
    yield* NativeSessionSyncWorker.run.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([
              {
                instanceId: "claude",
                enabled: true,
                nativeSessions: { watchPaths: ["/claude"] },
              },
            ] as never),
            subscribeChanges: PubSub.unbounded<void>().pipe(Effect.flatMap(PubSub.subscribe)),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({ streamChanges: Stream.never }),
          Layer.mock(NativeSessionSync)({
            retryFailedLifecycle: Effect.void,
            sync: Deferred.succeed(reading, undefined).pipe(
              Effect.andThen(Deferred.await(changed)),
            ),
            syncInstances: (ids) => Queue.offer(synced, [...ids]).pipe(Effect.asVoid),
          }),
          FileSystem.layerNoop({
            watch: () =>
              Stream.fromEffect(
                Deferred.await(reading).pipe(
                  Effect.as({ _tag: "Update", path: "projects/a.jsonl" } as const),
                ),
              ).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(changed, undefined)).pipe(Stream.drain),
                ),
                Stream.concat(Stream.never),
              ),
          }),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(changed);
    yield* Effect.forkScoped(Effect.forever(TestClock.adjust("1 second")));
    expect(yield* Queue.take(synced)).toEqual(["claude"]);
  }).pipe(Effect.scoped),
);

// regression: a provider whose check finished after the startup sync waited ten minutes to be listed.
it.effect("syncs a provider once its check finds it installed", () =>
  Effect.gen(function* () {
    const snapshots = yield* Queue.unbounded<never>();
    const started = yield* Deferred.make<void>();
    const synced = yield* Queue.unbounded<ReadonlyArray<string>>();
    const publish = (installed: boolean) =>
      Queue.offer(snapshots, [{ instanceId: "codex", installed }] as never);
    yield* NativeSessionSyncWorker.run.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            listInstances: Effect.succeed([
              {
                instanceId: "codex",
                enabled: true,
                nativeSessions: { watchPaths: ["/codex"] },
              },
            ] as never),
            subscribeChanges: PubSub.unbounded<void>().pipe(Effect.flatMap(PubSub.subscribe)),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            streamChanges: Stream.fromQueue(snapshots),
          }),
          Layer.mock(NativeSessionSync)({
            retryFailedLifecycle: Effect.void,
            sync: Deferred.succeed(started, undefined).pipe(Effect.asVoid),
            syncInstances: (ids) => Queue.offer(synced, [...ids]).pipe(Effect.asVoid),
          }),
          FileSystem.layerNoop({ watch: () => Stream.never }),
        ),
      ),
      Effect.forkScoped,
    );
    yield* Deferred.await(started);
    yield* publish(false);
    yield* publish(true);
    yield* Effect.forkScoped(Effect.forever(TestClock.adjust("1 second")));
    expect(yield* Queue.take(synced)).toEqual(["codex"]);
  }).pipe(Effect.scoped),
);

import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeRepositoryLock, rememberRecent } from "./gitRepositoryState.ts";

it("evicts the least recently written repository when a new failure exceeds capacity", () => {
  const failures = new Map<string, string>();
  rememberRecent(failures, "a", "first", 2);
  rememberRecent(failures, "b", "second", 2);
  rememberRecent(failures, "a", "changed", 2);
  rememberRecent(failures, "c", "third", 2);
  assert.deepStrictEqual(
    [...failures],
    [
      ["a", "changed"],
      ["c", "third"],
    ],
  );
});

it.effect("serializes linked worktrees while a different repository can proceed", () =>
  Effect.gen(function* () {
    const lock = yield* makeRepositoryLock((cwd) =>
      Effect.succeed({ gitCommonDir: cwd === "linked" ? "main" : cwd }),
    );
    const entered = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const first = yield* lock(
      "main",
      Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild);
    yield* Deferred.await(entered);
    const events: string[] = [];
    const record = (cwd: string) =>
      lock(
        cwd,
        Effect.sync(() => events.push(cwd)),
      );
    const linked = yield* record("linked").pipe(Effect.forkChild({ startImmediately: true }));
    yield* record("other");
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(linked);
    assert.deepStrictEqual(events, ["other", "linked"]);
  }),
);

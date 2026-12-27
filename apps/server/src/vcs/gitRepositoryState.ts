import * as KeyedLock from "@liverary/shared/KeyedLock";
import * as Effect from "effect/Effect";

// Each operation gets a separate set of locks. Worktrees of one repository
// share a key until the final holder or waiter leaves.
export const makeRepositoryLock = Effect.fnUntraced(function* <E>(
  resolve: (cwd: string) => Effect.Effect<{ readonly gitCommonDir: string } | null, E>,
) {
  const locks = yield* KeyedLock.make<string>();
  return <A, E2>(cwd: string, effect: Effect.Effect<A, E2>) =>
    resolve(cwd).pipe(
      Effect.orElseSucceed(() => null),
      Effect.flatMap((paths) =>
        paths === null ? effect : locks.withLock(paths.gitCommonDir, effect),
      ),
    );
});

// Only for recomputable state. Evicting a live lock would let another writer in.
export function rememberRecent<V>(
  entries: Map<string, V>,
  key: string,
  value: V,
  capacity: number,
): void {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > capacity) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
}

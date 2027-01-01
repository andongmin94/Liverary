import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

export class ReadAloudPlayerLoadError extends Schema.TaggedError<ReadAloudPlayerLoadError>()(
  "ReadAloudPlayerLoadError",
  { cause: Schema.Defect() },
) {}

// Load before the first click so playback can start within the browser's user gesture.
export const readAloudPlayerAtom = Atom.make(
  Effect.tryPromise({
    try: () => import("./readAloudPlayer"),
    catch: (cause) => new ReadAloudPlayerLoadError({ cause }),
  }),
);
const disabled = Atom.make(AsyncResult.initial<never, never>(false));

export function useReadAloudPlayer(enabled: boolean) {
  const result = useAtomValue(enabled ? readAloudPlayerAtom : disabled);
  const refresh = useAtomRefresh(readAloudPlayerAtom);
  return {
    player: AsyncResult.getOrElse(result, () => null),
    retry: AsyncResult.isFailure(result) && !result.waiting ? refresh : null,
  };
}

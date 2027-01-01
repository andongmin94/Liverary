import { useAtomValue } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

// Load before the first click so playback can start within the browser's user gesture.
const player = Atom.make(Effect.promise(() => import("./readAloudPlayer"))).pipe(
  Atom.map((result) => AsyncResult.getOrElse(result, () => null)),
);
const disabled = Atom.make(() => null);

export function useReadAloudPlayer(enabled: boolean) {
  return useAtomValue(enabled ? player : disabled);
}

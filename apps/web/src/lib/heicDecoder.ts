// Desktop CSP forbids the JavaScript evaluation used by heic-to/next.
// oxlint-disable-next-line import/default -- Vite's ?url suffix makes the asset URL the default export.
import decoderUrl from "heic-to/csp?url";

// Workers build in a separate Rollup graph; loading the emitted asset keeps one decoder per session.
export function loadHeicDecoder(): Promise<typeof import("heic-to/csp")> {
  return import(/* @vite-ignore */ decoderUrl);
}

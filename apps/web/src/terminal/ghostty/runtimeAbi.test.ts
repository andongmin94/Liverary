import { describe, expect, it } from "vite-plus/test";

import writePtyUrl from "@liverary/terminal-ghostty/vendor/ghostty-write-pty.wasm?inline";
import wasmDataUrl from "@liverary/terminal-ghostty/vendor/ghostty-vt.wasm?inline";
import pinnedVersion from "../../../../../native/libghostty-vt/VERSION?raw";

it("forwards PTY writes through the Liverary host callback", async () => {
  const calls: number[][] = [];
  const wasm = decodeWasmDataUrl(writePtyUrl);
  const { instance } = await WebAssembly.instantiate(wasm.buffer as ArrayBuffer, {
    env: { liverary_write_pty: (...args: number[]) => calls.push(args) },
  });
  (instance.exports.ghostty_write_pty as WasmFunction)(2, 7, 42, 128);
  expect(calls).toEqual([[2, 7, 42, 128]]);
});

type WasmFunction = (...args: number[]) => number;

function decodeWasmDataUrl(dataUrl: string): Uint8Array {
  const encoded = dataUrl.split(",", 2)[1];
  if (!encoded) throw new Error("The vendored Ghostty WASM data URL is invalid");
  return Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
}

describe("vendored libghostty-vt WebAssembly", () => {
  it("stays pinned to the canonical revision and size budget", async () => {
    const wasm = decodeWasmDataUrl(wasmDataUrl);
    expect(wasm.byteLength).toBeLessThan(800_000);

    const result = await WebAssembly.instantiate(wasm.buffer as ArrayBuffer, {
      env: { log: () => {} },
    });
    const instance = result instanceof WebAssembly.Instance ? result : result.instance;
    const memory = instance.exports.memory as WebAssembly.Memory;
    const call = (name: string, ...args: number[]) =>
      (instance.exports[name] as WasmFunction)(...args);
    const out = call("ghostty_wasm_alloc", 8);
    expect(call("ghostty_build_info", 10, out)).toBe(0);
    const view = new DataView(memory.buffer, out, 8);
    const embeddedRevision = new TextDecoder().decode(
      new Uint8Array(memory.buffer, view.getUint32(0, true), view.getUint32(4, true)),
    );
    call("ghostty_wasm_free", out, 8);
    expect(embeddedRevision).toBe(pinnedVersion.trim());
  });
});

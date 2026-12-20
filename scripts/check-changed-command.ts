import * as NodeURL from "node:url";

export function vitePlusCommand(
  args: ReadonlyArray<string>,
  // oxlint-disable-next-line liverary/no-global-process-runtime -- Standalone Node tooling has no Effect runtime; tests pass the platform explicitly.
  platform: NodeJS.Platform = process.platform,
): [command: string, args: Array<string>] {
  // Windows cannot spawn the package manager's vp.cmd shim without a shell.
  // Use Vite+'s exported JS entry with this Node instead, keeping paths and
  // arguments literal. Resolve here, not from the patch check's temporary cwd.
  if (platform === "win32") {
    // The nested effect-tsgo.cmd shim exceeds the 8K command limit in cmd.exe on large batches.
    if (args[0] === "exec" && args[1] === "effect-tsgo") {
      const cli = new URL("../node_modules/@effect/tsgo/dist/effect-tsgo.cjs", import.meta.url);
      return [process.execPath, [NodeURL.fileURLToPath(cli), ...args.slice(2)]];
    }
    return [
      process.execPath,
      [NodeURL.fileURLToPath(import.meta.resolve("vite-plus/bin")), ...args],
    ];
  }
  return ["vp", [...args]];
}

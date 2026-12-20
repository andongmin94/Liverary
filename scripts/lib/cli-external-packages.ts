import { runtimeExternals } from "./runtime-external-packages.ts";

export const {
  isExternal: isRuntimeExternalCliDependency,
  select: selectCliRuntimeExternalDependencies,
} = runtimeExternals({
  packages: [
    // The server loads undici through createRequire when configuring Node's HTTP dispatcher.
    "undici",
    "node-pty",
    "transcribe-cpp",
    "koffi",
    // The dictation worker loads the platform binding from disk.
    "onnxruntime-node",
    "onnxruntime-common",
    // The local speech worker imports it from disk to encode MP3 off the server's thread.
    "@breezystack/lamejs",
    // Speech Rule Engine reads its rule files from beside its module, and requires these.
    "speech-rule-engine",
    "@xmldom/xmldom",
    "commander",
    "wicked-good-xpath",
    "node-gyp-build",
    "node-gyp-build-optional-packages",
    "node-addon-api",
    "bufferutil",
    "utf-8-validate",
  ],
  prefixes: ["@ff-labs/", "@transcribe-cpp/", "@koromix/"],
});

export function shouldBundleCliDependency(id: string): boolean {
  return !id.startsWith("node:") && !isRuntimeExternalCliDependency(id);
}

/** moduleCount distinguishes a clean bundle from a scan that saw no modules. */
export function findInlinedExternalPackages(modulePaths: Iterable<string>): {
  readonly moduleCount: number;
  readonly inlined: ReadonlyArray<string>;
  readonly inlinedPackages: ReadonlyArray<string>;
} {
  const packagePattern = /(?:^|\/)node_modules\/((?:@[^/\s]+\/)?[^/\s]+)(?=\/)/g;

  let moduleCount = 0;
  const inlined = new Set<string>();
  const inlinedPackages = new Set<string>();
  for (const modulePath of modulePaths) {
    moduleCount += 1;
    for (const candidate of modulePath.replaceAll("\\", "/").matchAll(packagePattern)) {
      const name = candidate[1];
      if (name === undefined || name === ".pnpm" || inlinedPackages.has(name)) continue;
      inlinedPackages.add(name);
      if (isRuntimeExternalCliDependency(name)) inlined.add(name);
    }
  }

  return {
    moduleCount,
    inlined: [...inlined].sort(),
    inlinedPackages: [...inlinedPackages].sort(),
  };
}

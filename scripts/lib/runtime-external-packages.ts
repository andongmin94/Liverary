// Both bundles load Playwright's files and native bindings from disk.
export function runtimeExternals(input: {
  readonly packages: ReadonlyArray<string>;
  readonly prefixes: ReadonlyArray<string>;
}) {
  const packages = ["playwright-core", "ffi-rs", "@napi-rs/keyring", ...input.packages];
  const prefixes = ["@yuuang/", "@napi-rs/keyring-", ...input.prefixes];
  const isExternal = (id: string) =>
    packages.some((name) => id === name || id.startsWith(`${name}/`)) ||
    prefixes.some((prefix) => id.startsWith(prefix));
  const select = (dependencies: Readonly<Record<string, string>>) =>
    Object.fromEntries(Object.entries(dependencies).filter(([name]) => isExternal(name)));
  return { isExternal, select };
}

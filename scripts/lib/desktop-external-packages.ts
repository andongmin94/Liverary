import { runtimeExternals } from "./runtime-external-packages.ts";

export const {
  isExternal: isDesktopRuntimeExternalDependency,
  select: selectDesktopRuntimeExternalDependencies,
} = runtimeExternals({
  packages: ["@crowecawcaw/xa11y", "electron-webauthn"],
  prefixes: ["@crowecawcaw/xa11y-"],
});

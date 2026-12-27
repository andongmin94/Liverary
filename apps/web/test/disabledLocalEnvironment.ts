import type { DesktopBridge } from "@liverary/contracts/ipc";
import { vi } from "vite-plus/test";

// Run before importing the component. These tests have no server or persisted settings.
export function disableLocalEnvironment() {
  vi.stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => false,
    getAppBranding: () => null,
    getClientPlatform: () => "linux",
    onMenuAction: () => () => {},
    getClientSettings: () => Promise.resolve(null),
  } satisfies Pick<
    DesktopBridge,
    | "getLocalEnvironmentEnabled"
    | "getAppBranding"
    | "getClientSettings"
    | "getClientPlatform"
    | "onMenuAction"
  >);
}

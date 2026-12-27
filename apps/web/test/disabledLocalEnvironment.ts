import type { DesktopBridge } from "@liverary/contracts/ipc";
import { vi } from "vite-plus/test";

// Run before importing the editor so standalone tests never start server discovery.
export function disableLocalEnvironment() {
  vi.stubGlobal("desktopBridge", {
    getLocalEnvironmentEnabled: () => false,
    getAppBranding: () => null,
  } satisfies Pick<DesktopBridge, "getLocalEnvironmentEnabled" | "getAppBranding">);
}

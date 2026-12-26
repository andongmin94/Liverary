/// <reference types="vite-plus/client" />

import type { ThreadId } from "@liverary/contracts/baseSchemas";
import type { DesktopBridge } from "@liverary/contracts/ipc";

interface ImportMetaEnv {
  readonly VITE_HTTP_URL: string;
  readonly VITE_WS_URL: string;
  readonly VITE_RELEASE_CHANNEL: string;
  readonly LIVERARY_DESKTOP_UPDATE_REPOSITORY: string;
  readonly APP_VERSION: string;
  readonly UPSTREAM_TAG: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
    /** Dev builds only, from DevReplayHost. Agents call these from the browser console. */
    liveraryDev?: {
      readonly replayScenarios: () => ReadonlyArray<string>;
      readonly replay: (scenario?: string) => Promise<ThreadId>;
    };
  }
}

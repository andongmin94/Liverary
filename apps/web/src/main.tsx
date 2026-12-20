import "./i18n/initializeI18n";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { trackKeyboardLayout } from "@liverary/shared/keyboardLayout";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { I18nProvider } from "./i18n/I18nProvider";
import { initializeI18n } from "./i18n/initializeI18n";
import { chunkLoadState } from "./lib/chunkReloadGuard";
import { resolveThreadRouteTarget } from "./threadRoutes";
import { ThreadRouteView, WorkspaceShell } from "./workspaceViews";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

// GT must be configured before app services resolve messages at startup.
const i18nReady = initializeI18n();
const router = startAppServices();

const app = (
  <I18nProvider>
    <AppRoot router={router} />
  </I18nProvider>
);

const initialRouteLoad = i18nReady.then(() => router.load());
if (isElectron) {
  // Electron can fetch the matched views while the local server authenticates.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes, routeParams } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
    void WorkspaceShell.preload?.();
    if (resolveThreadRouteTarget(routeParams)) void ThreadRouteView.preload?.();
  }
}

export const startup = initialRouteLoad
  .then(() => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>{app}</React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });

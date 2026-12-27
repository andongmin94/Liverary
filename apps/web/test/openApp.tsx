import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@liverary/contracts/settings";

import { AppRoot } from "~/AppRoot";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { ThreadRouteView, WorkspaceShell } from "~/workspaceViews";
import { installFakeEnvironment } from "./fakeEnvironment";
import { render } from "./render";

type AppRouter = ReturnType<typeof getRouter>;

// The desktop starts loading both views during authentication. Load them once for
// the fixture so the first test doesn't pay for transforming the entire chat graph.
{
  using _environment = installFakeEnvironment([]);
  await Promise.all([WorkspaceShell.preload?.(), ThreadRouteView.preload?.()]);
}

/**
 * Boots the whole app at `path`, with onboarding done. Install the fake environment first.
 * `beforeRender` gets the loaded router, for a test that watches where the first render goes.
 */
export async function openApp(path: string, beforeRender?: (router: AppRouter) => void) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  beforeRender?.(router);
  // AppRoot brings its own router.
  return { ...(await render(<AppRoot router={router} />, { router: false })), router };
}

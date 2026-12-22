import { expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import { PairingRouteSurface } from "./PairingRouteSurface";

// regression: a link opened in a tab already on the pairing page changes only the hash.
it("pairs with a link opened while the pairing page is showing", async () => {
  const url = window.location.href;
  const submitted: string[] = [];
  using _fetch = stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.method === "POST") submitted.push(await request.text());
    return new Response("{}", { status: 401 });
  });
  await using _screen = await render(
    <PairingRouteSurface
      auth={{
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "session",
      }}
      onAuthenticated={() => undefined}
    />,
  );
  expect(submitted).toEqual([]);
  try {
    await act(async () => {
      const changed = new Promise((resolve) =>
        window.addEventListener("hashchange", resolve, { once: true }),
      );
      window.location.hash = "token=second-link";
      await changed;
    });
    await vi.waitFor(() => expect(submitted).toEqual([expect.stringContaining("second-link")]));
    expect(window.location.hash).toBe("");
  } finally {
    window.history.replaceState(null, "", url);
  }
});

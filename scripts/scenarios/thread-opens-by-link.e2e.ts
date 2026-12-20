import { expect } from "e2e";

import { test, WEB } from "./liverary.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ liverary, app, screen }) => {
    const project = await liverary.project("demo");
    const thread = await liverary.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await liverary.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);

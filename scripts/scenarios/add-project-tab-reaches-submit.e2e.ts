import { expect } from "e2e";

import { test, WEB } from "./liverary.ts";

test(
  "Tab moves from the add-project Git URL field to its submit button",
  WEB,
  async ({ liverary, app, screen, browser }) => {
    await liverary.project("demo");
    await liverary.open();

    await screen.getByRole("combobox", "프로젝트").tap();
    await screen.getByRole("option", "프로젝트 추가").tap();
    await screen.getByText("Git URL").tap();
    await screen
      .getByRole("combobox", "Git 복제 URL 입력")
      .fill("https://github.com/andongmin94/Liverary.git");
    const submit = screen.getByRole("button", "계속(Enter)");
    await expect(submit).toBeEnabled();

    await browser.keyboard.press("Tab");
    await app.screenshot("after-tab");
    await expect(submit).toBeFocused();
  },
);

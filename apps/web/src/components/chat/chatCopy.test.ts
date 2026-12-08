import { describe, expect, it } from "vite-plus/test";

import { localizeChatOptionLabel } from "./chatCopy";

describe("localizeChatOptionLabel", () => {
  it("keeps provider performance values verbatim and translates app labels", () => {
    expect(["Max", "Fast", "Ultrathink", "None", "On"].map(localizeChatOptionLabel)).toEqual([
      "Max",
      "Fast",
      "Ultrathink",
      "None",
      "On",
    ]);
    expect(localizeChatOptionLabel("Reasoning effort")).not.toBe("Reasoning effort");
  });
});

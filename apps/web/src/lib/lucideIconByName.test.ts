// oxlint-disable-next-line eslint/no-restricted-imports -- Compare every public alias with the bundled catalog.
import * as Lucide from "lucide-react";
import { expect, it } from "vite-plus/test";

import { lucideIconByName, lucideIconNames } from "./lucideIconByName";

it("resolves saved project icons across renames without listing aliases in the picker", () => {
  const icons = new Set<unknown>(Object.values(Lucide.icons));
  const unresolved = Object.entries(Lucide)
    .filter(([name, value]) => icons.has(value) && lucideIconByName(name) !== value)
    .map(([name]) => name);
  expect(unresolved).toEqual([]);
  expect(lucideIconByName("alert-circle")).toBe(Lucide.icons.CircleAlert);
  expect(lucideIconNames).not.toContain("alert-circle");
  expect(lucideIconNames.filter((name) => !lucideIconByName(name))).toEqual([]);
  expect(lucideIconByName("unknown-icon")).toBeUndefined();
});

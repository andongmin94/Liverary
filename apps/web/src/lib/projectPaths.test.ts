import { describe, expect, it } from "vite-plus/test";

import {
  findProjectByPath,
  resolveProjectPathForDispatch,
} from "@liverary/client-runtime/state/projects";

describe("projectPaths", () => {
  it("finds existing projects even when the input formatting differs", () => {
    const existing = findProjectByPath(
      [
        { id: "project-1", cwd: "/repo/app" },
        { id: "project-2", cwd: "C:\\Work\\Repo" },
      ],
      "C:/Work/Repo/",
    );

    expect(existing?.id).toBe("project-2");
  });

  it.each([
    { value: "./foo\\bar", cwd: "/repo", platform: "linux", expected: "/repo/foo\\bar" },
    {
      value: "../..\\notes",
      cwd: "/repo/current",
      platform: "linux",
      expected: "/repo/..\\notes",
    },
    { value: ".\\foo\\bar", cwd: "C:\\repo", platform: "win32", expected: "C:\\repo\\foo\\bar" },
    {
      value: "../foo\\bar",
      cwd: "C:/repo/current",
      platform: "win32",
      expected: "C:\\repo\\foo\\bar",
    },
    {
      value: "..\\foo/bar",
      cwd: "\\\\host\\share\\repo",
      platform: "win32",
      expected: "\\\\host\\share\\foo\\bar",
    },
  ])("resolves $value using the separators of $cwd", ({ value, cwd, platform, expected }) => {
    expect(resolveProjectPathForDispatch(value, cwd, platform)).toBe(expected);
  });
});

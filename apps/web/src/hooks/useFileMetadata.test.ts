import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }));
vi.mock(import("../state/query"), () => ({
  useEnvironmentQuery: () => ({ data: undefined }) as never,
}));
vi.mock(import("../state/projects"), () => ({
  projectEnvironment: {
    fileMetadata: ({ input }: { input: { path: string } }) => input.path,
  } as never,
}));

import { getFileMetadataQueryAtom } from "./useFileMetadata";

const environmentId = EnvironmentId.make("env-a");

it.each([
  ["report:42", "/workspace", "/workspace/report:42"],
  ["/workspace/report:42", undefined, "/workspace/report:42"],
])("stats the literal chip path %s in %s", (path, cwd, expected) => {
  expect(getFileMetadataQueryAtom(environmentId, path, cwd, null, true)).toBe(expected);
});

it("still strips line positions from terminal link references", () => {
  expect(getFileMetadataQueryAtom(environmentId, "report:42", "/workspace")).toBe(
    "/workspace/report",
  );
});

it.each([undefined, "C:\\work\\project", "C:\\Users\\another-user\\project"])(
  "leaves home-relative metadata paths for the destination server with cwd %s",
  (cwd) => {
    for (const path of ["~/notes.md", "~\\notes.md"]) {
      expect(getFileMetadataQueryAtom(environmentId, `${path}:3`, cwd)).toBe(path);
    }
  },
);

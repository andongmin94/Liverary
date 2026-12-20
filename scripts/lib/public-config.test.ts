// oxlint-disable effecttsgo/node-builtin-import -- Tests exercise root env file precedence directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { loadRepoEnv } from "./public-config.ts";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

describe("loadRepoEnv", () => {
  it("applies process, root local, and root precedence in that order", () => {
    const repoRoot = makeTemporaryDirectory();
    NodeFS.writeFileSync(
      NodePath.join(repoRoot, ".env"),
      "LIVERARY_PORT=4000\nLIVERARY_HOST=127.0.0.1\n",
    );
    NodeFS.writeFileSync(NodePath.join(repoRoot, ".env.local"), "LIVERARY_PORT=5000\n");

    expect(loadRepoEnv({ baseEnv: {}, repoRoot })).toMatchObject({
      LIVERARY_PORT: "5000",
      LIVERARY_HOST: "127.0.0.1",
    });
    expect(loadRepoEnv({ baseEnv: { LIVERARY_PORT: "6000" }, repoRoot })).toMatchObject({
      LIVERARY_PORT: "6000",
      LIVERARY_HOST: "127.0.0.1",
    });
  });
});

function makeTemporaryDirectory() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "liverary-public-config-"));
  temporaryDirectories.push(directory);
  return directory;
}

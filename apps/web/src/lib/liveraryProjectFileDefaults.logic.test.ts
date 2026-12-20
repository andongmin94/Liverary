import {
  EnvironmentId,
  LEGACY_PROJECT_FILE_NAME,
  type ProjectReadFileResult,
} from "@liverary/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { getProjectFileQueryAtom } from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { peekLiveraryProjectFile, readLiveraryProjectFile } from "./liveraryProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");
const query = getProjectFileQueryAtom(environmentId, "/repo", "liverary.json");

function projectJson(contents: string): ProjectReadFileResult {
  return { relativePath: "liverary.json", contents, byteLength: contents.length, truncated: false };
}

describe("peekLiveraryProjectFile", () => {
  it.each([
    [
      "after a read",
      AsyncResult.success(projectJson('{"defaultThreadEnvMode":"local"}')),
      { defaultThreadEnvMode: "local" },
    ],
    [
      "while a refresh is in flight",
      AsyncResult.waiting(AsyncResult.success(projectJson('{"defaultThreadEnvMode":"local"}'))),
      undefined,
    ],
  ])("returns the cached file %s", (_, result, expected) => {
    appAtomRegistry.ensureNode(query).setInitialValue(result);
    expect(peekLiveraryProjectFile(environmentId, "/repo")).toEqual(expected);
  });
});

describe("readLiveraryProjectFile", () => {
  const cached = projectJson('{"defaultThreadEnvMode":"worktree"}');

  it.each([
    [
      "takes a refresh that finds no file",
      AsyncResult.success({ ...cached, contents: "", exists: false }),
      null,
    ],
    [
      "keeps the last file when a refresh fails",
      AsyncResult.failure<ProjectReadFileResult, never>(Cause.die("read failed"), {
        previousSuccess: Option.some(AsyncResult.success(cached)),
      }),
      { defaultThreadEnvMode: "worktree" },
    ],
  ])("%s", async (_, settled, expected) => {
    const file = appAtomRegistry.ensureNode(query);
    file.setInitialValue(AsyncResult.waiting(AsyncResult.success(cached)));
    appAtomRegistry
      .ensureNode(getProjectFileQueryAtom(environmentId, "/repo", LEGACY_PROJECT_FILE_NAME))
      .setInitialValue(
        AsyncResult.success({
          relativePath: LEGACY_PROJECT_FILE_NAME,
          contents: "",
          byteLength: 0,
          exists: false,
          truncated: false,
        }),
      );
    const read = readLiveraryProjectFile(environmentId, "/repo");
    file.setInitialValue(settled);
    await expect(read).resolves.toEqual(expected);
  });
});

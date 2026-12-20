import {
  LIVERARY_PROJECT_FILE_NAME,
  LEGACY_PROJECT_FILE_NAME,
  type EnvironmentId,
  type ProjectReadFileResult,
  type LiveraryProjectFile,
} from "@liverary/contracts";
import { parseLiveraryProjectFile } from "@liverary/shared/liveraryProjectFile";
import { executeAtomQuery } from "@liverary/client-runtime/state/runtime";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import {
  getProjectFileQueryAtom,
  resolveProjectFileQueryData,
} from "~/components/files/projectFilesQueryState";
import { appAtomRegistry } from "~/rpc/atomRegistry";

const PROJECT_FILE_NAMES = [LIVERARY_PROJECT_FILE_NAME, LEGACY_PROJECT_FILE_NAME];

/** `"missing"` moves on to the legacy name; any other unreadable canonical file stops there. */
function toLiveraryProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  fileName: string,
  result: ProjectReadFileResult | null,
  loaded: boolean,
): LiveraryProjectFile | null | "missing" {
  const data = resolveProjectFileQueryData(environmentId, workspaceRoot, fileName, result);
  if (loaded && data?.exists === false) return "missing";
  if (data === null || data.exists === false || data.truncated) return null;
  return parseLiveraryProjectFile(data.contents);
}

// Matches the destination read bound used when a draft changes project or machine.
const REFRESH_WAIT_MS = 5_000;

export async function readLiveraryProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
  signal?: AbortSignal,
): Promise<LiveraryProjectFile | null> {
  for (const fileName of PROJECT_FILE_NAMES) {
    const query = getProjectFileQueryAtom(environmentId, workspaceRoot, fileName);
    // A refresh that fails, or stalls on a reconnecting host, keeps the last file read.
    const lastRead = Option.getOrNull(AsyncResult.value(appAtomRegistry.get(query)));
    const refreshWait = AbortSignal.timeout(REFRESH_WAIT_MS);
    const result = await executeAtomQuery(appAtomRegistry, query, {
      reportDefect: false,
      reportFailure: false,
      signal:
        lastRead === null
          ? signal
          : AbortSignal.any(signal ? [signal, refreshWait] : [refreshWait]),
    });
    const value = result._tag === "Success" ? result.value : lastRead;
    const projectFile = toLiveraryProjectFile(
      environmentId,
      workspaceRoot,
      fileName,
      value,
      value !== null,
    );
    if (projectFile !== "missing") return projectFile;
  }
  return null;
}

/** The settled project file, or `undefined` while none has loaded or a refresh is in flight. */
export function peekLiveraryProjectFile(
  environmentId: EnvironmentId,
  workspaceRoot: string,
): LiveraryProjectFile | null | undefined {
  for (const fileName of PROJECT_FILE_NAMES) {
    const result = appAtomRegistry.get(
      getProjectFileQueryAtom(environmentId, workspaceRoot, fileName),
    );
    if (!AsyncResult.isSuccess(result) || result.waiting) return undefined;
    const projectFile = toLiveraryProjectFile(
      environmentId,
      workspaceRoot,
      fileName,
      result.value,
      true,
    );
    if (projectFile !== "missing") return projectFile;
  }
  return null;
}

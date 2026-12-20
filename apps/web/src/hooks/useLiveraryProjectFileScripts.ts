import {
  LIVERARY_PROJECT_FILE_NAME,
  LEGACY_PROJECT_FILE_NAME,
  type EnvironmentId,
  type LiveraryProjectFile,
  type LiveraryProjectFileScript,
} from "@liverary/contracts";
import { parseLiveraryProjectFile } from "@liverary/shared/liveraryProjectFile";

import { useProjectFileQuery } from "~/components/files/projectFilesQueryState";

const NO_SCRIPTS: ReadonlyArray<LiveraryProjectFileScript> = [];

export interface LiveraryProjectFileState {
  status: "loading" | "missing" | "invalid" | "valid" | "error";
  fileName: string;
  error: string | null;
  file: LiveraryProjectFile | null;
  scripts: ReadonlyArray<LiveraryProjectFileScript>;
  refresh: () => void;
}

export function useLiveraryProjectFileState(
  environmentId: EnvironmentId,
  cwd: string | null,
): LiveraryProjectFileState {
  const canonical = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    LIVERARY_PROJECT_FILE_NAME,
    cwd !== null,
  );
  const legacy = useProjectFileQuery(
    environmentId,
    cwd ?? "",
    LEGACY_PROJECT_FILE_NAME,
    cwd !== null && canonical.isMissing,
  );
  const query = canonical.isMissing ? legacy : canonical;
  const fileName = canonical.isMissing ? LEGACY_PROJECT_FILE_NAME : LIVERARY_PROJECT_FILE_NAME;
  const refresh = query.refresh;
  const empty = { fileName, file: null, scripts: NO_SCRIPTS, error: null, refresh };
  if (query.isPending) return { ...empty, status: "loading" };
  if (query.isMissing) return { ...empty, status: "missing" };
  if (query.error !== null) return { ...empty, status: "error", error: query.error };
  const contents = query.data && !query.data.truncated ? query.data.contents : null;
  if (contents === null) {
    return { ...empty, status: query.data?.truncated ? "invalid" : "missing" };
  }
  const file = parseLiveraryProjectFile(contents);
  if (file === null) {
    return { ...empty, status: "invalid" };
  }
  return {
    status: "valid",
    fileName,
    error: null,
    file,
    scripts: file.scripts ?? NO_SCRIPTS,
    refresh,
  };
}

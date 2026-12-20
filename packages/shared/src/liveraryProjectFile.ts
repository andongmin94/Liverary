import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { LiveraryProjectFile } from "@liverary/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const LiveraryProjectFileFromJson = fromLenientJson(LiveraryProjectFile);

const decodeLiveraryProjectFile = Schema.decodeExit(LiveraryProjectFileFromJson);

export function parseLiveraryProjectFile(contents: string): LiveraryProjectFile | null {
  const decoded = decodeLiveraryProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

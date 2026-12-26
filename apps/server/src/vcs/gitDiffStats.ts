import { unquoteGitPatchPath } from "@liverary/shared/gitPatchPath";
import type { ReviewDiffChangeType, ReviewDiffFileStat } from "@liverary/contracts";
import { isBinaryFormat } from "./binaryFormatDiff.ts";

export const REVIEW_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

function rawChangeType(status: string): ReviewDiffChangeType {
  switch (status[0]) {
    case "A":
      return "new";
    case "D":
      return "deleted";
    case "R":
      return status === "R100" ? "rename-pure" : "rename-changed";
    default:
      return "change";
  }
}

export interface ParsedReviewRawMeta {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
  readonly status: string;
}

export interface ParsedReviewNumstat {
  readonly files: ReviewDiffFileStat[];
  readonly rawByPath: ReadonlyMap<string, ParsedReviewRawMeta>;
  // Includes known binary formats whose text-like headers fooled Git.
  readonly binaryPaths: ReadonlySet<string>;
}

// Parses `--numstat -z`, optionally preceded by `--raw` records that carry change type and blob OIDs.
export function parseReviewNumstatWithMeta(stdout: string): ParsedReviewNumstat {
  const fields = stdout.split("\0");
  const rawByPath = new Map<string, ParsedReviewRawMeta>();
  const binaryPaths = new Set<string>();
  const files: ReviewDiffFileStat[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index]!;
    if (field.startsWith(":")) {
      const parts = field.slice(1).split(" ");
      const status = parts[parts.length - 1] ?? "";
      if (/^[RC]/.test(status)) index++;
      const filePath = fields[++index]!;
      if (parts.length >= 5) {
        rawByPath.set(filePath, {
          oldMode: parts[0]!,
          newMode: parts[1]!,
          oldOid: parts[2]!,
          newOid: parts[3]!,
          status,
        });
      }
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field);
    if (!match) continue;
    const previousPath = match[3] === "" ? fields[++index]! : null;
    const filePath = previousPath !== null ? fields[++index]! : match[3]!;
    const raw = rawByPath.get(filePath);
    const meta = rawByPath.get(filePath);
    // Symlinks and gitlinks contain paths and commit IDs regardless of their extension.
    const linksOnly =
      meta !== undefined &&
      [meta.oldMode, meta.newMode].every(
        (mode) => mode === "120000" || mode === "160000" || mode === "000000",
      );
    const binary = match[1] === "-" || (!linksOnly && isBinaryFormat(filePath));
    if (binary) binaryPaths.add(filePath);
    files.push({
      path: filePath,
      previousPath,
      ...(raw === undefined ? {} : { changeType: rawChangeType(raw.status) }),
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
    });
  }
  return { files, rawByPath, binaryPaths };
}

export function splitReviewPatch(patch: string): string[] {
  const sections: string[] = [];
  let previousHeader: string | undefined;
  for (let start = 0; start < patch.length;) {
    const next = patch.indexOf("\ndiff --git ", start);
    const end = next === -1 ? patch.length : next + 1;
    const section = patch.slice(start, end);
    // With its newline, so that a header cut by the output limit never equals the one before.
    const header = section.slice(0, section.indexOf("\n") + 1);
    if (header === previousHeader) sections[sections.length - 1] += section;
    else sections.push(section);
    previousHeader = header;
    start = end;
  }
  return sections;
}

// Whether the header of a patch section names exactly this file. Without a rename the a/ and b/
// tokens have equal length, even with spaces or C quoting.
export function reviewSectionNamesFile(section: string, file: ReviewDiffFileStat): boolean {
  const rename =
    /^.*\n(?:(?:old|new) mode \d+\n)*similarity index \d+%\nrename from (.*)\nrename to (.*)\n/.exec(
      section,
    );
  if (rename !== null || file.previousPath !== null) {
    return (
      rename !== null &&
      unquoteGitPatchPath(rename[1]!) === file.previousPath &&
      unquoteGitPatchPath(rename[2]!) === file.path
    );
  }
  const header = section.slice("diff --git ".length, section.indexOf("\n"));
  const middle = Math.floor(header.length / 2);
  return (
    header[middle] === " " &&
    unquoteGitPatchPath(header.slice(0, middle)) === `a/${file.path}` &&
    unquoteGitPatchPath(header.slice(middle + 1)) === `b/${file.path}`
  );
}

export function diffAppendedReviewFiles(
  trackedFiles: ReadonlyArray<ReviewDiffFileStat>,
  completeFiles: ReadonlyArray<ReviewDiffFileStat>,
): ReadonlyArray<ReviewDiffFileStat> | null {
  const fileKey = (file: ReviewDiffFileStat) =>
    JSON.stringify([
      file.path,
      file.previousPath,
      file.changeType ?? null,
      file.additions,
      file.deletions,
      file.fingerprint ?? null,
    ]);
  const completeKeys = new Set(completeFiles.map(fileKey));
  for (const file of trackedFiles) {
    if (!completeKeys.has(fileKey(file))) return null;
  }
  const trackedKeys = new Set(trackedFiles.map(fileKey));
  const added = completeFiles.filter((file) => !trackedKeys.has(fileKey(file)));
  if (added.length + trackedFiles.length !== completeFiles.length) return null;
  return added;
}

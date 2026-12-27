import * as NodeBuffer from "node:buffer";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { GitCommandError } from "@liverary/contracts/git";
import { createLegacyTextEncodingDetector } from "@liverary/shared/filePreview";
import * as GitVcsDriver from "./GitVcsDriverService.ts";

export function gitCommandContext(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
) {
  return {
    operation: input.operation,
    command: "git",
    cwd: input.cwd,
    argumentCount: input.args.length,
  } as const;
}

const OUTPUT_LINE_SEPARATOR = /\r\n|\r|\n/;

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenientUtf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const gb18030Decoder = new TextDecoder("gb18030", { ignoreBOM: true });

// A byte cap can cut the last UTF-8 character; that tail is not evidence of another encoding.
const decodeStrictUtf8 = (bytes: Uint8Array, truncated: boolean): string => {
  if (!truncated) return strictUtf8Decoder.decode(bytes);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = decoder.decode(bytes, { stream: true });
  try {
    return text + decoder.decode();
  } catch {
    return `${text}\uFFFD`;
  }
};

const isUtf8Line = (line: Uint8Array, truncated: boolean): boolean => {
  if (!truncated) return NodeBuffer.isUtf8(line);
  // A cut inside the final code point is valid for a truncated preview.
  try {
    decodeStrictUtf8(line, true);
    return true;
  } catch {
    return false;
  }
};

const decodeUtf8OrLegacy = (
  bytes: Uint8Array,
  truncated: boolean,
  legacy: "gb18030" | "euc-kr",
): string => {
  try {
    return decodeStrictUtf8(bytes, truncated);
  } catch {
    const fallback =
      legacy === "euc-kr"
        ? new TextDecoder("euc-kr", { ignoreBOM: true }).decode(bytes)
        : gb18030Decoder.decode(bytes);
    return fallback.includes("\uFFFD") ? lenientUtf8Decoder.decode(bytes) : fallback;
  }
};

const DIFF_FILE_HEADER = Buffer.from("diff --git ");
const startsWithDiffFileHeader = (line: Uint8Array): boolean =>
  DIFF_FILE_HEADER.equals(line.subarray(0, DIFF_FILE_HEADER.length));

// Git emits file bytes as stored; without a working-tree-encoding attribute, GBK/GB18030
// sources are not UTF-8. Decode per LF line or NUL record (`-z` output) so one such file or
// path does not garble UTF-8 neighbours.
export const decodeGitText = (bytes: Uint8Array, truncated = false): string => {
  try {
    return decodeStrictUtf8(bytes, truncated);
  } catch {
    // Nearly every CP949 byte pair is valid GB18030 too, and one short line rarely tells them
    // apart, so the lines of one file (or diff file section) share one guess. A NUL record is
    // one path and keeps its own guess.
    const groups: Array<Array<Uint8Array>> = [];
    let group: Array<Uint8Array> = [];
    let start = 0;
    while (start < bytes.length) {
      let end = start;
      while (end < bytes.length && bytes[end] !== 0x0a && bytes[end] !== 0x00) end += 1;
      end = Math.min(end + 1, bytes.length);
      const line = bytes.subarray(start, end);
      if (group.length > 0 && startsWithDiffFileHeader(line)) {
        groups.push(group);
        group = [];
      }
      group.push(line);
      if (bytes[end - 1] === 0x00) {
        groups.push(group);
        group = [];
      }
      start = end;
    }
    if (group.length > 0) groups.push(group);
    let text = "";
    for (const [groupIndex, lines] of groups.entries()) {
      const isTruncated = (index: number) =>
        truncated && groupIndex === groups.length - 1 && index === lines.length - 1;
      if (lines.length === 1 && isUtf8Line(lines[0]!, isTruncated(0))) {
        text += decodeStrictUtf8(lines[0]!, isTruncated(0));
        continue;
      }
      // The old and new file versions in a diff section may use different encodings.
      const isDiff = startsWithDiffFileHeader(lines[0]!);
      const sideOf = (line: Uint8Array) =>
        !isDiff ? "any" : line[0] === 0x2d ? "old" : line[0] === 0x2b ? "new" : "any";
      const detectors = {
        any: createLegacyTextEncodingDetector(),
        old: createLegacyTextEncodingDetector(),
        new: createLegacyTextEncodingDetector(),
      };
      for (const [index, line] of lines.entries()) {
        if (!isUtf8Line(line, isTruncated(index))) {
          const side = sideOf(line);
          if (side !== "new") detectors.old.push(line);
          if (side !== "old") detectors.new.push(line);
          detectors.any.push(line);
        }
      }
      const legacy = {
        any: detectors.any.encoding(),
        old: detectors.old.encoding(),
        new: detectors.new.encoding(),
      };
      for (const [index, line] of lines.entries())
        text += decodeUtf8OrLegacy(line, isTruncated(index), legacy[sideOf(line)]);
    }
    return text;
  }
};

export const collectOutput = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxOutputBytes: number,
  appendTruncationMarker: boolean,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  keepLineCallbacksAfterTruncation = false,
  onTruncated?: Effect.Effect<void>,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, GitCommandError> {
  const lineDecoder =
    keepLineCallbacksAfterTruncation && onLine
      ? new TextDecoder("utf-8", { ignoreBOM: true })
      : null;
  const lineStreamDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  let lineBuffer = "";
  let truncated = false;
  // Bound newline-free output; oversized lines are not useful to callbacks.
  const maxPendingLineBytes = 64 * 1024;

  // Git redraws progress with bare CR; treat it as a line break.
  const emitCompleteLines = Effect.fnUntraced(function* (flush: boolean) {
    let separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    while (separator) {
      const line = lineBuffer.slice(0, separator.index);
      lineBuffer = lineBuffer.slice(separator.index + separator[0].length);
      if (line.length > 0 && onLine) {
        yield* onLine(line);
      }
      separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    }

    if (flush) {
      const trailing = lineBuffer;
      lineBuffer = "";
      if (trailing.length > 0 && onLine) {
        yield* onLine(trailing);
      }
    }
  });

  const processChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (appendTruncationMarker && truncated) {
      if (lineDecoder) {
        lineBuffer += lineDecoder.decode(chunk, { stream: true });
        yield* emitCompleteLines(false);
        if (lineBuffer.length > maxPendingLineBytes) lineBuffer = "";
      }
      return;
    }
    const nextBytes = bytes + chunk.byteLength;
    if (!appendTruncationMarker && nextBytes > maxOutputBytes) {
      return yield* new GitCommandError({
        ...gitCommandContext(input),
        detail: `Git output exceeded ${maxOutputBytes} bytes and was truncated.`,
        outputLength: nextBytes,
      });
    }

    const chunkToDecode =
      appendTruncationMarker && nextBytes > maxOutputBytes
        ? chunk.subarray(0, Math.max(0, maxOutputBytes - bytes))
        : chunk;
    bytes += chunkToDecode.byteLength;
    truncated = appendTruncationMarker && nextBytes > maxOutputBytes;
    if (truncated && onTruncated) yield* onTruncated;

    chunks.push(chunkToDecode);
    if (onLine) {
      lineBuffer += lineDecoder
        ? lineDecoder.decode(chunk, { stream: true })
        : lineStreamDecoder.decode(chunkToDecode, { stream: !truncated });
      yield* emitCompleteLines(false);
    }
  });

  yield* Stream.runForEach(stream, processChunk).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new GitCommandError({
          ...gitCommandContext(input),
          detail: "Failed to read Git process output.",
          cause,
        }),
    }),
  );

  if (onLine) {
    if (!truncated && !lineDecoder) lineBuffer += lineStreamDecoder.decode();
    if (lineDecoder) lineBuffer += lineDecoder.decode();
    yield* emitCompleteLines(true);
  }
  return {
    text: decodeGitText(Buffer.concat(chunks), truncated),
    truncated,
  };
});

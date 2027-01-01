import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const ACP_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const ACP_FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Returns true when unnamed streaming ACP text ends inside an unclosed code fence or inline code
 * span, where splitting the message before a new tool call would break the Markdown.
 */
export function acpUnnamedTextEndsInsideCode(text: string): boolean {
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let inlineCodeTicks = 0;

  for (const line of text.split(/\r?\n/)) {
    if (fenceChar !== null) {
      const closeMatch = ACP_FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch !== null &&
        closeMatch[1]![0] === fenceChar &&
        closeMatch[1]!.length >= fenceLength
      ) {
        fenceChar = null;
        fenceLength = 0;
        inlineCodeTicks = 0;
      }
      continue;
    }

    const openMatch = ACP_FENCE_OPEN_RE.exec(line);
    if (openMatch !== null) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      if (marker[0] === "~" || !info.includes("`")) {
        fenceChar = marker[0] as "`" | "~";
        fenceLength = marker.length;
        inlineCodeTicks = 0;
        continue;
      }
    }

    if (line.trim().length === 0) {
      inlineCodeTicks = 0;
      continue;
    }

    for (let index = 0; index < line.length;) {
      const ch = line[index]!;
      if (inlineCodeTicks === 0 && ch === "\\") {
        index += 2;
        continue;
      }
      if (ch !== "`") {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < line.length && line[end] === "`") end += 1;
      const runLength = end - index;
      if (inlineCodeTicks === 0) inlineCodeTicks = runLength;
      else if (runLength === inlineCodeTicks) inlineCodeTicks = 0;
      index = end;
    }
  }

  return fenceChar !== null || inlineCodeTicks > 0;
}

export interface ActiveTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  sourceMessageId: string | null;
  text: string;
  // The running node and first text have been emitted.
  emitted: boolean;
  // Text changed since the last emission; a delayed flush is scheduled.
  dirty: boolean;
  finalAnswer?: boolean;
}

export interface ActiveTextStream {
  current: ActiveTextSegment | null;
  nextSegment: number;
  readonly closedNamedSegments: Map<string, ActiveTextSegment>;
}

export function createTextStream(): ActiveTextStream {
  return { current: null, nextSegment: 0, closedNamedSegments: new Map() };
}

// A tool can split a named message because the next update can reopen it by ID.
export function canSplitForTool(segment: ActiveTextSegment | null) {
  return (
    segment !== null &&
    (segment.sourceMessageId !== null || !acpUnnamedTextEndsInsideCode(segment.text))
  );
}

// The adapter receives many text chunks per turn. Keep segment creation off the tracing path.
export const openTextSegment = Effect.fnUntraced(function* (
  context: {
    readonly nativeTurnId: string;
    readonly user: ActiveTextStream;
    readonly assistant: ActiveTextStream;
    readonly reasoning: ActiveTextStream;
  },
  kind: "user" | "assistant" | "reasoning",
  sourceMessageId: string | null,
) {
  const stream = context[kind];
  const closed =
    sourceMessageId === null ? undefined : stream.closedNamedSegments.get(sourceMessageId);
  // A new object, so a flush scheduled before the close stays a no-op.
  const segment: ActiveTextSegment =
    closed === undefined
      ? {
          nativeItemId:
            sourceMessageId === null
              ? `${context.nativeTurnId}:${kind}:${stream.nextSegment}`
              : `${context.nativeTurnId}:${kind}:message:${sourceMessageId}`,
          startedAt: yield* DateTime.now,
          sourceMessageId,
          text: "",
          emitted: false,
          dirty: false,
        }
      : { ...closed, emitted: false, dirty: false };
  if (closed === undefined) stream.nextSegment += 1;
  stream.current = segment;
  return segment;
});

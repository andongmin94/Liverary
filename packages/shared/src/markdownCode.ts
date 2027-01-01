import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

function createMarkdownParser() {
  return unified().use(remarkParse);
}
let markdownParser: ReturnType<typeof createMarkdownParser> | undefined;
const FENCE_OPENER = /^(?:`{3,}|~{3,})/;
const FENCE_CLOSER = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/;

// Parsed rather than matched: a fence ends with its list item or blockquote, and a four-space
// indent is not one. Context extraction counts only closed fences: chips are appended at the end
// of the prompt, and an unclosed fence above them would run to the end and silently drop their
// context. Completion also treats a fence still being typed as code.
export function codeRanges(
  markdown: string,
  mode: "fences" | "inline" | "completion" | "display" | "stream" = "fences",
  parsed?: Nodes,
) {
  const ranges: Array<{ start: number; end: number }> = [];
  const inline = mode !== "fences" && mode !== "stream";
  if (mode !== "display" && !markdown.includes(inline ? "`" : "```") && !markdown.includes("~~~"))
    return ranges;
  // Remark omits the leading BOM from its offsets.
  const sourceOffset = markdown.startsWith("\uFEFF") ? 1 : 0;
  const visit = (node: Nodes) => {
    if (
      node.type === "code" ||
      (inline && node.type === "inlineCode") ||
      (mode === "display" &&
        (node.type === "link" ||
          node.type === "linkReference" ||
          node.type === "image" ||
          node.type === "imageReference"))
    ) {
      const position = node.position;
      if (position?.start.offset === undefined || position.end.offset === undefined) return;
      const start = position.start.offset + sourceOffset;
      const end = position.end.offset + sourceOffset;
      if (node.type !== "code" || mode === "display") {
        ranges.push({ start, end });
        return;
      }
      const source = markdown.slice(start, end);
      const opener = FENCE_OPENER.exec(source)?.[0];
      const lastLineStart = Math.max(source.lastIndexOf("\n"), source.lastIndexOf("\r")) + 1;
      const closer = FENCE_CLOSER.exec(source.slice(lastLineStart))?.[1];
      const sourceLines = position.end.line - position.start.line + 1;
      let valueLines = node.value.length === 0 ? 0 : 1;
      const breaks = /\r\n?|\n/g;
      while (breaks.test(node.value)) valueLines++;
      if (
        opener !== undefined &&
        lastLineStart > 0 &&
        closer !== undefined &&
        closer[0] === opener[0] &&
        closer.length >= opener.length &&
        valueLines + 2 <= sourceLines
      ) {
        ranges.push({ start, end });
      } else if ((mode === "completion" || mode === "stream") && opener !== undefined) {
        // Include the end offset: the caret sits there while typing in the fence.
        // On a blank quoted line the parser stops at the start of the quote prefix.
        const atQuotePrefix = mode === "stream" && /^[ \t>]+$/.test(markdown.slice(end));
        ranges.push({ start, end: (atQuotePrefix ? markdown.length : end) + 1 });
      }
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  };
  visit(parsed ?? (markdownParser ??= createMarkdownParser()).parse(markdown));
  return ranges;
}

// A blank line ends an inline span, except that the parser must still see the
// containing list, HTML block or fence. Only skip unambiguous top-level blocks.
function trailingMarkdown(text: string) {
  let end = text.lastIndexOf("\n");
  while (end > 0) {
    const previous = text.lastIndexOf("\n", end - 1);
    if (previous < 0) break;
    if (/^[ \t]*\r?$/.test(text.slice(previous + 1, end))) {
      const tail = text.slice(end + 1);
      if (/^[ \t]/.test(tail)) break;
      const prefix = text.slice(0, end + 1);
      if (/<[a-zA-Z/!?]/.test(prefix) || !closedTopLevelFences(prefix)) break;
      return tail;
    }
    end = previous;
  }
  return text;
}

function closedTopLevelFences(prefix: string) {
  if (!prefix.includes("```") && !prefix.includes("~~~")) return true;
  let open = "";
  for (const { 0: marker, index } of prefix.matchAll(/`{3,}|~{3,}/g)) {
    // Uncertain nesting, indentation or inline runs go to the Markdown parser.
    if (index !== 0 && prefix[index - 1] !== "\n") return false;
    const info = prefix.slice(index + marker.length, prefix.indexOf("\n", index));
    if (open === "") {
      if (marker[0] === "`" && info.includes("`")) return false;
      open = marker;
    } else if (marker.startsWith(open) && /^[ \t]*\r?$/.test(info)) {
      open = "";
    }
  }
  return open === "";
}

/** A tool may interrupt prose after a fenced block, but never a block still being written. */
export function markdownAfterLastFence(source: string): string | null {
  if (!source.includes("`") && !source.includes("~~~")) return "";
  const text = trailingMarkdown(source);
  if (!text.includes("`") && !text.includes("~~~")) return "";
  const trimmed = text.trimEnd();
  const tree = (markdownParser ??= createMarkdownParser()).parse(trimmed);
  const last = codeRanges(trimmed, "stream", tree).at(-1);
  if (last && last.end > trimmed.length) return null;

  // Only the last inline block can continue. Link destinations and completed spans
  // may contain literal ticks which must not close a later unfinished span.
  let block: Nodes = tree;
  while ("children" in block && block.type !== "paragraph" && block.type !== "heading") {
    const child: Nodes | undefined = block.children.at(-1);
    if (!child) return "";
    block = child;
  }
  if (block.type !== "paragraph" && block.type !== "heading") return "";
  const offset = trimmed.startsWith("\uFEFF") ? 1 : 0;
  let cursor = (block.position?.start.offset ?? 0) + offset;
  let tail = "";
  const collect = (node: Nodes) => {
    if (
      node.type === "link" ||
      node.type === "image" ||
      node.type === "inlineCode" ||
      node.type === "html"
    ) {
      const pos = node.position;
      if (pos?.start.offset === undefined || pos.end.offset === undefined) return;
      tail += text.slice(cursor, pos.start.offset + offset) + " ";
      cursor = pos.end.offset + offset;
    } else if ("children" in node) {
      for (const child of node.children) collect(child);
    }
  };
  collect(block);
  return tail + text.slice(cursor);
}

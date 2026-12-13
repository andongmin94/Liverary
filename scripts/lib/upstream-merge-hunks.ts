// Zero-context diffs from one merge base share the old line coordinates even
// when an insertion moves the corresponding code to different new lines.
type Side = "fork" | "upstream" | "head";
interface Edit {
  readonly side: Side;
  readonly start: number;
  readonly count: number;
  replacement: string;
}

// Git can fold an insertion into a rewrite of either neighboring line.
const endPosition = (edit: Edit) => edit.start + (edit.count === 0 ? 1 : edit.count - 1);

function sameEdit(a: Edit, b: Edit | undefined) {
  return a.start === b?.start && a.count === b.count && a.replacement === b.replacement;
}

// Unquoted paths containing spaces end with a tab. Once inside a hunk,
// "+++ " is added text, even directly after a removed line starting with "--- ".
export function* diffHunkLines(diff: string, paths?: ReadonlySet<string>) {
  let path: string | undefined;
  let inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      path = undefined;
      inHunk = false;
    } else if (!inHunk && line.startsWith("+++ ")) {
      const target = line
        .slice(4)
        .replace(/\t$/, "")
        .replace(/^"(.*)"$/, "$1");
      path = target === "/dev/null" ? undefined : target.replace(/^b\//, "");
      if (path && paths && !paths.has(path)) path = undefined;
    } else {
      if (line.startsWith("@@ ")) inHunk = true;
      if (inHunk && path) yield { path, line };
    }
  }
}

export function partialResolutions(paths: ReadonlySet<string>, diff: (side: Side) => string) {
  const edits = new Map<string, Edit[]>();
  if (paths.size === 0) return [];
  for (const side of ["fork", "upstream", "head"] as const) {
    let edit: Edit | undefined;
    for (const { path, line } of diffHunkLines(diff(side), paths)) {
      if (line.startsWith("@@ ")) {
        const hunk = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line);
        if (!hunk) continue;
        edit = { side, start: Number(hunk[1]), count: Number(hunk[2] ?? 1), replacement: "" };
        const file = edits.get(path);
        if (file) file.push(edit);
        else edits.set(path, [edit]);
      } else if (edit && line.startsWith("+")) {
        edit.replacement += line + "\n";
      }
    }
  }
  const findings: Array<{ path: string; line: number; missing: "fork" | "upstream" }> = [];
  for (const [path, changes] of edits) {
    changes.sort((a, b) => a.start - b.start);
    for (let i = 0; i < changes.length;) {
      const first = changes[i]!;
      // Do not infer a loss from a larger rewrite that merely overlaps a smaller change.
      let end = endPosition(first);
      let next = i + 1;
      while (next < changes.length && changes[next]!.start <= end) {
        end = Math.max(end, endPosition(changes[next++]!));
      }
      const region = changes.slice(i, next);
      i = next;
      if (new Set(region.map((edit) => edit.side)).size !== region.length) continue;
      const fork = region.find((edit) => edit.side === "fork");
      const upstream = region.find((edit) => edit.side === "upstream");
      const head = region.find((edit) => edit.side === "head");
      if (fork && (!head || (sameEdit(head, upstream) && !sameEdit(head, fork)))) {
        findings.push({ path, line: Math.max(1, fork.start), missing: "fork" });
      }
      if (upstream && (!head || (sameEdit(head, fork) && !sameEdit(head, upstream)))) {
        findings.push({ path, line: Math.max(1, upstream.start), missing: "upstream" });
      }
    }
  }
  return findings;
}

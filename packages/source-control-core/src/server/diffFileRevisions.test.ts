import { assert, describe, it } from "@effect/vitest";

import { diffFileSection, parseDiffFilePaths, truncateLongDiffLines } from "./diffFileRevisions.ts";

function patchOf(...lines: ReadonlyArray<string>): string {
  return `${lines.join("\n")}\n`;
}

describe("truncateLongDiffLines", () => {
  it.each(["\n"])("keeps emoji whole and counts omitted content with %j", (ending) => {
    const header = patchOf("diff --git a/a.txt b/a.txt", "@@ -1,3 +1,3 @@");
    const lines = ["+", "-", " "].map((prefix) => `${prefix}${"a".repeat(999)}😀z${ending}`);
    const truncated = truncateLongDiffLines(header + lines.join(""), 1000);

    assert.isTrue(truncated.isWellFormed());
    assert.strictEqual(
      truncated,
      header +
        ["+", "-", " "]
          .map((prefix) => `${prefix}${"a".repeat(999)} …[3 more characters]${ending}`)
          .join(""),
    );
  });

  it("returns a patch whose lines all fit unchanged and still cuts a long last line", () => {
    const fits = patchOf("diff --git a/a.txt b/a.txt", "@@ -1,2 +1,2 @@", `+${"a".repeat(15)}`);
    assert.strictEqual(truncateLongDiffLines(fits, 15), fits);

    const truncated = truncateLongDiffLines(`${fits}-${"b".repeat(17)}`, 15);
    assert.strictEqual(truncated, `${fits}-${"b".repeat(15)} …[2 more characters]`);
  });
});

describe("parseDiffFilePaths", () => {
  it("names both sides of each file, with no side for an added or deleted one", () => {
    const paths = parseDiffFilePaths(
      [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1 +1 @@",
        "--- a/not/a/header.ts",
        "diff --git a/added.md b/added.md",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/added.md",
        "diff --git a/gone.md b/gone.md",
        "deleted file mode 100644",
        "--- a/gone.md",
        "+++ /dev/null",
        'diff --git "a/tab\\tname" b/moved.ts',
        'rename from "tab\\tname"',
        "rename to moved.ts",
        "diff --git a/base.ts b/copied.ts",
        "similarity index 100%",
        "copy from base.ts",
        "copy to copied.ts",
        "diff --git a/one b/two.ts b/one b/two.ts",
        'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
        "diff --git a/stamped.ts b/stamped.ts",
        "--- a/stamped.ts\t2024-01-01 00:00:00 +0000",
        "+++ b/stamped.ts\t2024-01-02 00:00:00 +0000",
        "",
      ].join("\n"),
    );

    assert.deepStrictEqual(paths, [
      { oldPath: "src/a.ts", newPath: "src/a.ts" },
      { oldPath: null, newPath: "added.md" },
      { oldPath: "gone.md", newPath: null },
      { oldPath: "tab\tname", newPath: "moved.ts" },
      { oldPath: "base.ts", newPath: "copied.ts" },
      { oldPath: "one b/two.ts", newPath: "one b/two.ts" },
      { oldPath: "caf\u00e9.ts", newPath: "caf\u00e9.ts" },
      { oldPath: "stamped.ts", newPath: "stamped.ts" },
    ]);
  });
});

describe("diffFileSection", () => {
  it("picks a file by where it ends up, so a swapped rename is not read as its partner", () => {
    const aToB = patchOf("diff --git a/a.ts b/b.ts", "rename from a.ts", "rename to b.ts");
    const bToA = patchOf("diff --git a/b.ts b/a.ts", "rename from b.ts", "rename to a.ts");
    const gone = patchOf(
      "diff --git a/gone.ts b/gone.ts",
      "deleted file mode 100644",
      "--- a/gone.ts",
      "+++ /dev/null",
    );
    const patch = `${aToB}${bToA}${gone}`;
    assert.strictEqual(diffFileSection(patch, "a.ts"), bToA);
    assert.strictEqual(diffFileSection(patch, "gone.ts"), gone);
  });
});

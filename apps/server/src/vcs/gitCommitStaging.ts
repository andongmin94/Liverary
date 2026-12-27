import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitCommandError } from "@liverary/contracts/git";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type { makeGitCommandRunner } from "./gitCommandRunner.ts";

// Groups `ls-files --stage -z` records by path, keeping each NUL-terminated `--index-info` line.
export function indexEntriesByPath(stdout: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const file = record.slice(tab + 1);
    entries.set(file, `${entries.get(file) ?? ""}${record}\0`);
  }
  return entries;
}

export function commitPathspecs(filePaths: readonly string[], fromStdin: boolean) {
  // Status paths are repository-relative, while cwd can be a subdirectory.
  const pathspecs = filePaths.map((file) => `:(top,literal)${file}`);
  return fromStdin
    ? {
        args: ["--pathspec-from-file=-", "--pathspec-file-nul"],
        stdin: `${pathspecs.join("\0")}\0`,
      }
    : { args: ["--", ...pathspecs], stdin: undefined };
}

// With --output-indicator-new=~ only added lines start with "~". Records end at LF alone: a bare
// CR is content, and Git takes one after the marker run as the whitespace that ends it.
const ADDED_CONFLICT_BOUNDARY = /(?:^|\n)~(<+|>+)(?=[ \t\r\n])/g;

// Git reads conflict-marker-size with atoi (a long clamped, then cut to an int) and uses 7
// unless the result is positive.
const conflictMarkerSize = (attribute: string | undefined) => {
  const digits = /^[+-]?\d+/.exec(attribute ?? "")?.[0];
  if (digits === undefined) return 7;
  const long = BigInt.asIntN(64, BigInt(digits)) === BigInt(digits) ? BigInt(digits) : -1n;
  const size = Number(BigInt.asIntN(32, long));
  return size > 0 ? size : 7;
};

export function makeGitCommitStaging(
  {
    executeGit,
    runGit,
    runGitStdout,
    runGitStdoutWithOptions,
  }: ReturnType<typeof makeGitCommandRunner>,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  gitAtLeast: (cwd: string, minor: number) => Effect.Effect<boolean>,
) {
  // git add takes --pathspec-from-file from Git 2.25; older Git keeps the argument form.
  const supportsPathspecFromFile = (cwd: string) => gitAtLeast(cwd, 25);

  const stageCommitChanges = Effect.fnUntraced(function* (
    cwd: string,
    filePaths?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) {
    const config = env
      ? ["-c", "core.splitIndex=false", "-c", "splitIndex.sharedIndexExpire=never"]
      : [];
    if (filePaths && filePaths.length > 0) {
      const fromStdin = yield* supportsPathspecFromFile(cwd);
      const selection = commitPathspecs(filePaths, fromStdin);
      // read-tree and reset drop force-added ignored files, and add -A then refuses them.
      const readStagedIgnored = Effect.fnUntraced(function* () {
        // ls-files takes no pathspecs on stdin; stay well below Windows' command-line limit.
        const chunks: Array<Array<string>> = [];
        let chunkLength = 0;
        for (const repoPath of filePaths) {
          const pathspec = `:(top,literal)${repoPath}`;
          const chunk = chunks.at(-1);
          if (chunk === undefined || chunkLength + pathspec.length > 8_000) {
            chunks.push([pathspec]);
            chunkLength = pathspec.length;
          } else {
            chunk.push(pathspec);
            chunkLength += pathspec.length + 1;
          }
        }
        const outputs = yield* Effect.forEach(
          chunks,
          (chunk) =>
            runGitStdoutWithOptions(
              "GitVcsDriver.commit.stagedIgnored",
              cwd,
              [
                "ls-files",
                "--cached",
                "--ignored",
                "--exclude-standard",
                "--stage",
                "--full-name",
                "-z",
                "--",
                ...chunk,
              ],
              { ...(env ? { env } : {}), maxOutputBytes: Number.POSITIVE_INFINITY },
            ),
          { concurrency: 4 },
        );
        const entries = new Map<string, string>();
        for (const stdout of outputs) {
          for (const [filePath, record] of indexEntriesByPath(stdout)) {
            // Skip unmerged paths: they carry stages 1-3, not one force-added stage-0 entry.
            const single = record.indexOf("\0") === record.length - 1;
            if (single && record.slice(0, record.indexOf("\t")).endsWith(" 0")) {
              entries.set(filePath, record);
            }
          }
        }
        return entries;
      });
      let stagedIgnored: Map<string, string>;
      if (env) {
        stagedIgnored = yield* readStagedIgnored();
        const head = yield* executeGit(
          "GitVcsDriver.prepareCommitContext.head",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          { allowNonZeroExit: true },
        );
        // Even with GIT_INDEX_FILE, reset clears the repository's merge state.
        yield* runGit(
          "GitVcsDriver.prepareCommitContext.readTree",
          cwd,
          [...config, "read-tree", ...(head.exitCode === 0 ? ["HEAD"] : ["--empty"])],
          { env },
        );
      } else {
        const inProgressHeads = [
          { head: "MERGE_HEAD", operation: "merge" },
          { head: "CHERRY_PICK_HEAD", operation: "cherry-pick" },
          { head: "REVERT_HEAD", operation: "revert" },
          // A conflicted multi-commit `cherry-pick --no-commit` writes only the sequencer; reset
          // would clear its unmerged entries, so `--continue` would walk past the conflict.
          { head: "sequencer", operation: "cherry-pick or revert" },
        ] as const;
        const readOperationPaths = (heads: ReadonlyArray<string>) =>
          runGitStdout("GitVcsDriver.commit.mergeHead", cwd, [
            "rev-parse",
            ...heads.flatMap((head) => ["--git-path", head]),
          ]).pipe(Effect.map((stdout) => stdout.replace(/\n$/, "")));
        const headPaths = (yield* readOperationPaths(
          inProgressHeads.map(({ head }) => head),
        )).split("\n");
        // Git prints literal newlines in metadata paths, so fall back to reading each path alone.
        const resolvedHeadPaths =
          headPaths.length === inProgressHeads.length && headPaths.every(Boolean)
            ? headPaths
            : yield* Effect.forEach(inProgressHeads, ({ head }) => readOperationPaths([head]));
        // Git's relative paths use the physical cwd, even when the project uses a symlink.
        const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
        // Reftable keeps CHERRY_PICK_HEAD and REVERT_HEAD as refs with no file under .git. A
        // same-named branch resolves to its full name; an ambiguity warning would blank stdout.
        const operationRefs = new Set<string>(["CHERRY_PICK_HEAD", "REVERT_HEAD"]);
        const isOperationRef = (head: string) =>
          runGitStdout(
            "GitVcsDriver.commit.operationRef",
            cwd,
            [
              "-c",
              "core.warnAmbiguousRefs=false",
              "rev-parse",
              "--verify",
              "--quiet",
              "--symbolic-full-name",
              head,
            ],
            true,
          ).pipe(Effect.map((ref) => ref.trim() === head));
        const inProgress = yield* Effect.findFirst(inProgressHeads, ({ head }, index) =>
          fileSystem.exists(path.resolve(physicalCwd, resolvedHeadPaths[index] ?? "")).pipe(
            Effect.filterOrElse(
              (exists) => exists || !operationRefs.has(head),
              () => isOperationRef(head),
            ),
          ),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                operation: "GitVcsDriver.commit.mergeHead",
                command: "git commit",
                cwd,
                detail: "Could not check whether a merge, cherry-pick or revert is in progress.",
                cause,
              }),
          ),
        );
        // Like git commit --only, reject partial commits before reset can discard their state.
        if (Option.isSome(inProgress)) {
          const { operation } = inProgress.value;
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail: `Cannot commit selected files during a ${operation}. Commit all files to finish the ${operation}.`,
          });
        }
        stagedIgnored = yield* readStagedIgnored();
        // A deletion already staged no longer matches git add unless we restore its index entry.
        yield* runGit("GitVcsDriver.commit.reset", cwd, ["reset", "--quiet", ...selection.args], {
          stdin: selection.stdin,
        });
      }
      if (stagedIgnored.size > 0) {
        // add -u refreshes the restored entries without tripping over ignored parent directories.
        yield* runGit(
          "GitVcsDriver.commit.restoreStagedIgnored",
          cwd,
          [...config, "update-index", "-z", "--index-info"],
          { ...(env ? { env } : {}), stdin: [...stagedIgnored.values()].join("") },
        );
        const ignoredSelection = commitPathspecs([...stagedIgnored.keys()], fromStdin);
        yield* runGit(
          "GitVcsDriver.commit.addSelectedIgnored",
          cwd,
          [...config, "add", "-u", ...ignoredSelection.args],
          { env, stdin: ignoredSelection.stdin },
        );
      }
      const remainingFilePaths =
        stagedIgnored.size > 0
          ? filePaths.filter((filePath) => !stagedIgnored.has(filePath))
          : filePaths;
      if (remainingFilePaths.length > 0) {
        const addSelection =
          remainingFilePaths.length === filePaths.length
            ? selection
            : commitPathspecs(remainingFilePaths, fromStdin);
        yield* runGit(
          "GitVcsDriver.commit.addSelected",
          cwd,
          [...config, "add", "-A", ...addSelection.args],
          { env, stdin: addSelection.stdin },
        );
      }
      return { ...selection, filePaths, fromStdin };
    } else {
      // add -A marks unmerged paths resolved, so refuse while one still has conflict markers.
      const unmergedPaths = (yield* runGitStdoutWithOptions(
        "GitVcsDriver.commit.unmergedPaths",
        cwd,
        ["-c", "diff.relative=false", "diff", "--name-only", "--diff-filter=U", "-z"],
        env ? { env } : {},
      ))
        .split("\0")
        .filter((file) => file.length > 0);
      if (unmergedPaths.length > 0) {
        const operation = "GitVcsDriver.commit.conflictMarkers";
        // check-attr reads paths from its own directory; unmerged paths start at the root.
        const root = (yield* runGitStdout(operation, cwd, [
          "rev-parse",
          "--show-toplevel",
        ])).replace(/\n$/, "");
        const attributes = (yield* runGitStdoutWithOptions(
          operation,
          root,
          ["check-attr", "-z", "--stdin", "conflict-marker-size"],
          {
            ...(env ? { env } : {}),
            stdin: `${unmergedPaths.join("\0")}\0`,
            maxOutputBytes: Number.POSITIVE_INFINITY,
          },
        )).split("\0");
        const conflicted: string[] = [];
        for (const [index, file] of unmergedPaths.entries()) {
          // Git merges text under -diff, yet diff --check skips whatever it calls binary. Read the
          // lines added to "ours" as text, after working-tree-encoding and clean filters. Marker
          // lines "ours" already holds are content.
          const added = yield* runGitStdoutWithOptions(
            operation,
            cwd,
            [
              "-c",
              "diff.relative=false",
              "diff",
              "--ours",
              "--text",
              "--no-color",
              "--no-ext-diff",
              "--no-textconv",
              "--submodule=short",
              "--unified=0",
              "--output-indicator-new=~",
              "--",
              `:(top,literal)${file}`,
            ],
            { ...(env ? { env } : {}), maxOutputBytes: Number.POSITIVE_INFINITY },
          ).pipe(
            Effect.mapError(
              (cause) =>
                new GitCommandError({
                  operation,
                  command: "git commit",
                  cwd,
                  detail: `Could not check ${file} for conflict markers.`,
                  cause,
                }),
            ),
          );
          const markerSize = conflictMarkerSize(attributes[index * 3 + 2]);
          // A lone "=======" is valid content such as a heading underline.
          let hasOpen = false;
          let hasClose = false;
          for (const [, marker] of added.matchAll(ADDED_CONFLICT_BOUNDARY)) {
            if (marker!.length !== markerSize) continue;
            if (marker![0] === "<") hasOpen = true;
            else hasClose = true;
          }
          if (hasOpen && hasClose) conflicted.push(file);
        }
        if (conflicted.length > 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.commit",
            command: "git commit",
            cwd,
            detail: `Cannot commit with unresolved merge conflicts in ${conflicted.join(", ")}. Resolve them, then commit.`,
          });
        }
      }
      yield* runGit(
        "GitVcsDriver.commit.addAll",
        cwd,
        [...config, "add", "-A"],
        env ? { env } : {},
      );
    }
  });
  return stageCommitChanges;
}

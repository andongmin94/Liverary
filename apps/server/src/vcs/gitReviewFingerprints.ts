import type { ReviewDiffFileStat } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  type ParsedReviewRawMeta,
  type ParsedReviewNumstat,
  REVIEW_METADATA_MAX_OUTPUT_BYTES,
} from "./gitDiffStats.ts";
import { makeReviewFileHashes, REVIEW_FILE_FINGERPRINT_MAX_BYTES } from "./gitReviewFileHashes.ts";
import type { GitVcsDriver } from "./GitVcsDriverService.ts";

const ZERO_GIT_OID_PATTERN = /^0+$/;
// What a single-file read's fingerprints hashed, so the patch's header can confirm that Git
// diffed the same blobs and modes.
type FingerprintedContent = {
  readonly meta: ParsedReviewRawMeta;
  readonly binary: boolean;
  // A blob OID from `--raw`, or hashed worktree bytes (`path` null: a raw symlink target).
  readonly newContent: string | { readonly bytes: Uint8Array; readonly path: string | null };
};
type ParsedPathAttributes = {
  readonly encoded: string;
  readonly filter: string | null;
};
type ConversionConfig = {
  readonly digest: string;
  readonly externalCleanFilters: ReadonlySet<string>;
};

const formatFingerprint = (
  oldTag: string,
  contentTag: string,
  conversionHash: string,
  status: string,
): string => `${oldTag}:${contentTag}-${conversionHash}:${status}`;

const parseCheckAttrOutput = (
  stdout: string,
  expectedPaths: ReadonlyArray<string>,
): Map<string, ParsedPathAttributes> | null => {
  if (stdout.length > 0 && !stdout.endsWith("\0")) return null;
  const fields = stdout.length === 0 ? [] : stdout.slice(0, -1).split("\0");
  if (fields.length % 3 !== 0) return null;
  const byPath = new Map<string, { entries: Array<string>; filter: string | null }>();
  for (const expectedPath of expectedPaths) {
    byPath.set(expectedPath, { entries: [], filter: null });
  }
  for (let index = 0; index < fields.length; index += 3) {
    const filePath = fields[index]!;
    const attr = fields[index + 1]!;
    const value = fields[index + 2]!;
    const entry = byPath.get(filePath);
    if (entry === undefined) return null;
    entry.entries.push(`${attr.length}:${attr}=${value.length}:${value}`);
    if (attr === "filter") {
      entry.filter = value;
    }
  }
  const parsed = new Map<string, ParsedPathAttributes>();
  for (const [filePath, entry] of byPath) {
    entry.entries.sort();
    parsed.set(filePath, {
      encoded: entry.entries.join("\0"),
      filter: entry.filter,
    });
  }
  return parsed;
};

const parseExternalCleanFilters = (stdout: string): ReadonlySet<string> | null => {
  if (stdout.length === 0) return new Set();
  if (!stdout.endsWith("\0")) return null;
  const active = new Map<string, string>();
  for (const record of stdout.slice(0, -1).split("\0")) {
    const newlineIndex = record.indexOf("\n");
    const key = newlineIndex === -1 ? record : record.slice(0, newlineIndex);
    const value = newlineIndex === -1 ? null : record.slice(newlineIndex + 1);
    if (!key.startsWith("filter.")) continue;
    const separator = key.lastIndexOf(".");
    const setting = key.slice(separator + 1);
    if (separator < "filter.".length || (setting !== "clean" && setting !== "process")) continue;
    // An explicit empty value only cancels that setting. Valueless entries still count as active.
    if (value === "") active.delete(key);
    else active.set(key, key.slice("filter.".length, separator));
  }
  return new Set(active.values());
};

// Batches a per-path Git lookup and caches each answer for this request, scoped by index file.
// A path missing from the lookup's map, or a failed lookup, resolves to null (unknown).
const makePathLookup = <A>(
  lookup: (
    repoPaths: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv | undefined,
  ) => Effect.Effect<ReadonlyMap<string, A> | null>,
) => {
  const cache = new Map<string, Deferred.Deferred<A | null>>();
  const read = Effect.fnUntraced(function* (
    repoPaths: ReadonlyArray<string>,
    env?: NodeJS.ProcessEnv,
  ) {
    const cacheKeyFor = (repoPath: string) => `${env?.GIT_INDEX_FILE ?? ""}\0${repoPath}`;
    const missing: Array<readonly [string, Deferred.Deferred<A | null>]> = [];
    for (const repoPath of repoPaths) {
      const cacheKey = cacheKeyFor(repoPath);
      if (!cache.has(cacheKey)) {
        const deferred = Deferred.makeUnsafe<A | null>();
        cache.set(cacheKey, deferred);
        missing.push([repoPath, deferred]);
      }
    }
    if (missing.length > 0) {
      yield* lookup(
        missing.map(([repoPath]) => repoPath),
        env,
      ).pipe(
        Effect.tap((found) =>
          Effect.sync(() => {
            if (found === null) return;
            for (const [repoPath, deferred] of missing) {
              Deferred.doneUnsafe(deferred, Effect.succeed(found.get(repoPath) ?? null));
            }
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            for (const [, deferred] of missing) {
              Deferred.doneUnsafe(deferred, Effect.succeed(null));
            }
          }),
        ),
      );
    }
    const resolved = new Map<string, A | null>();
    yield* Effect.forEach(
      repoPaths,
      (repoPath) => {
        const deferred = cache.get(cacheKeyFor(repoPath));
        if (deferred === undefined) {
          resolved.set(repoPath, null);
          return Effect.void;
        }
        return Deferred.await(deferred).pipe(
          Effect.tap((value) => Effect.sync(() => resolved.set(repoPath, value))),
        );
      },
      { concurrency: "unbounded" },
    );
    return resolved;
  });
  return { read, clear: () => cache.clear() };
};

export const makeGitReviewFingerprints = Effect.fn("GitReviewFingerprints.make")(function* (
  execute: GitVcsDriver["Service"]["execute"],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const hostPlatform = yield* HostProcess.Platform;

  return (cwd: string, singleFile: boolean) => {
    const hashes = makeReviewFileHashes(fileSystem, digest);
    const fingerprintedContent = new WeakMap<ReviewDiffFileStat, FingerprintedContent>();
    const normalizedCwd = path.resolve(cwd);
    const combinedConversionHashCache = new Map<string, string>();
    let conversionConfigDeferred: Deferred.Deferred<ConversionConfig | null> | undefined;
    const resolveRepoFilePath = (repoRelativePath: string): string | null => {
      const fullPath = path.resolve(normalizedCwd, repoRelativePath);
      const relative = path.relative(normalizedCwd, fullPath);
      if (
        relative === "" ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        return null;
      }
      return fullPath;
    };

    const readConversionConfig = Effect.fnUntraced(function* () {
      if (conversionConfigDeferred !== undefined) {
        return yield* Deferred.await(conversionConfigDeferred);
      }
      const deferred = Deferred.makeUnsafe<ConversionConfig | null>();
      conversionConfigDeferred = deferred;
      return yield* Effect.gen(function* () {
        const hostEnv = yield* HostProcess.Environment;
        // Only `git config` honors `GIT_CONFIG`; `git diff` reads the full config stack.
        const env: NodeJS.ProcessEnv =
          hostPlatform === "win32"
            ? Object.fromEntries(
                [
                  ...Object.keys(hostEnv).filter((key) => key.toUpperCase() === "GIT_CONFIG"),
                  "GIT_CONFIG",
                ].map((key) => [key, undefined]),
              )
            : { GIT_CONFIG: undefined };
        // Replace refs change diffed content without changing the OIDs fingerprints hash.
        if (hostEnv.GIT_REPLACE_REF_BASE) return null;
        const [result, replaceRefs] = yield* Effect.all(
          [
            execute({
              operation: "GitVcsDriver.getReviewDiffPreview.conversionConfig",
              cwd,
              args: [
                "config",
                "--includes",
                "--null",
                "--get-regexp",
                "^(core\\.|diff\\.|filter\\.)",
              ],
              allowNonZeroExit: true,
              maxOutputBytes: REVIEW_FILE_FINGERPRINT_MAX_BYTES,
              env,
            }),
            execute({
              operation: "GitVcsDriver.getReviewDiffPreview.replaceRefs",
              cwd,
              args: ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"],
            }),
          ],
          { concurrency: 2 },
        ).pipe(Effect.orElseSucceed(() => [null, null] as const));
        if (replaceRefs === null || replaceRefs.stdout !== "") return null;
        if (result === null || result.stdoutTruncated) return null;
        // Git exits 1 when no key matches, even if tracing wrote to stderr.
        if (result.exitCode === 1 && result.stdout === "") {
          return {
            digest: "",
            externalCleanFilters: new Set<string>(),
          };
        }
        if (result.exitCode !== 0) return null;
        const externalCleanFilters = parseExternalCleanFilters(result.stdout);
        if (externalCleanFilters === null) return null;
        const configDigest = yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(result.stdout))
          .pipe(
            Effect.map(Hex.encode),
            Effect.orElseSucceed(() => null),
          );
        if (configDigest === null) return null;
        return {
          digest: configDigest,
          externalCleanFilters,
        };
      }).pipe(
        Effect.tap((value) => Deferred.succeed(deferred, value)),
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(deferred, Effect.succeed(null));
          }),
        ),
      );
    });

    const pathAttributes = makePathLookup((repoPaths, env) =>
      execute({
        operation: "GitVcsDriver.getReviewDiffPreview.attributes",
        cwd,
        args: ["check-attr", "--all", "-z", "--stdin"],
        allowNonZeroExit: true,
        stdin: `${repoPaths.join("\0")}\0`,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
        env: { ...env, LANGUAGE: "C" },
      }).pipe(
        Effect.map((result) =>
          result.exitCode !== 0 ||
          result.stdoutTruncated ||
          /(?:^|\n)warning: unable to access /i.test(result.stderr)
            ? null
            : parseCheckAttrOutput(result.stdout, repoPaths),
        ),
        Effect.orElseSucceed(() => null),
      ),
    );
    // Index entries (`mode oid stage` per stage, "" when absent) for hashed worktree files: Git's
    // automatic CRLF conversion keeps CRLF when the index entry already has it.
    const indexEntries = makePathLookup((repoPaths, env) => {
      // ls-files takes no pathspecs on stdin; stay well below Windows' command-line limit.
      const chunks: Array<Array<string>> = [];
      let chunkLength = 0;
      for (const repoPath of repoPaths) {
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
      return Effect.forEach(
        chunks,
        (chunk) =>
          execute({
            operation: "GitVcsDriver.getReviewDiffPreview.indexEntries",
            cwd,
            args: ["ls-files", "--stage", "-z", "--", ...chunk],
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            ...(env === undefined ? {} : { env }),
          }),
        { concurrency: 4 },
      ).pipe(
        Effect.map((results) => {
          const entries = new Map(repoPaths.map((repoPath) => [repoPath, ""]));
          for (const result of results) {
            if (result.exitCode !== 0 || result.stdoutTruncated) return null;
            for (const record of result.stdout.split("\0")) {
              if (record === "") continue;
              const tab = record.indexOf("\t");
              if (tab === -1) return null;
              const filePath = record.slice(tab + 1);
              const current = entries.get(filePath);
              // A literal pathspec also matches entries below a directory of that name.
              if (current !== undefined)
                entries.set(filePath, `${current}${record.slice(0, tab)};`);
            }
          }
          return entries;
        }),
        Effect.orElseSucceed(() => null),
      );
    });

    const attach = Effect.fn("GitVcsDriver.getReviewDiffPreview.fingerprints")(function* (
      parsed: ParsedReviewNumstat,
      options: {
        readonly comparesWorktree: boolean;
        readonly env?: NodeJS.ProcessEnv | undefined;
      },
    ) {
      const withFingerprint = (
        file: ReviewDiffFileStat,
        fingerprint: string,
        newContent: FingerprintedContent["newContent"],
      ): ReviewDiffFileStat => {
        const next = { ...file, fingerprint };
        const meta = parsed.rawByPath.get(file.path);
        if (singleFile && meta !== undefined) {
          fingerprintedContent.set(next, {
            meta,
            binary: parsed.binaryPaths.has(file.path),
            newContent,
          });
        }
        return next;
      };
      const inspected = yield* Effect.forEach(
        parsed.files,
        (file) =>
          Effect.gen(function* () {
            const meta = parsed.rawByPath.get(file.path);
            if (meta === undefined) return { _tag: "done" as const, file };
            const oldTag = `${meta.oldMode}:${meta.newMode}:${meta.oldOid.slice(0, 16)}`;
            // Worktree gitlinks can report a non-zero submodule commit OID even while dirty, so
            // omit their fingerprint and let clients re-read them on every refresh.
            if (
              meta.newMode === "160000" &&
              (options.comparesWorktree || ZERO_GIT_OID_PATTERN.test(meta.newOid))
            ) {
              return { _tag: "done" as const, file };
            }
            const fullPath = resolveRepoFilePath(file.path);
            if (fullPath === null) return { _tag: "done" as const, file };
            const previousFullPath =
              file.previousPath === null ? null : resolveRepoFilePath(file.previousPath);
            if (file.previousPath !== null && previousFullPath === null) {
              return { _tag: "done" as const, file };
            }
            // Rename detection hashes an added worktree file only when the diff also deletes a
            // file, so its OID depends on the rest of the diff; hash the worktree file instead.
            const hashesWorktree =
              ZERO_GIT_OID_PATTERN.test(meta.newOid) ||
              (options.comparesWorktree && meta.status === "A");
            if (meta.newMode === "000000" || !hashesWorktree) {
              return {
                _tag: "resolved" as const,
                file,
                oldTag,
                contentTag: meta.newOid.slice(0, 16),
                newContent: meta.newOid,
                status: meta.status,
              };
            }
            if (meta.newMode === "120000") {
              const target = yield* hashes.readLink(fullPath);
              return target === null
                ? { _tag: "done" as const, file }
                : {
                    _tag: "resolved" as const,
                    file,
                    oldTag,
                    contentTag: `link-${target.hash}`,
                    newContent: { bytes: target.bytes, path: null },
                    status: meta.status,
                  };
            }
            const reserve = yield* hashes.prepareFile(fullPath);
            return reserve === null
              ? { _tag: "done" as const, file }
              : { _tag: "worktree" as const, file, oldTag, status: meta.status, reserve };
          }),
        { concurrency: 16 },
      );
      // Include effective Git attributes (worktree/index .gitattributes, info/attributes,
      // global/system attributes) and conversion/diff config (core.*, diff.*, filter.*) so
      // attribute or filter changes invalidate cached patches across all comparison sources.
      const uniqueAttrPaths = new Set<string>();
      const worktreePaths = new Set<string>();
      for (const entry of inspected) {
        if (entry._tag === "done") continue;
        uniqueAttrPaths.add(entry.file.path);
        if (entry.file.previousPath !== null) uniqueAttrPaths.add(entry.file.previousPath);
        if (entry._tag !== "resolved") worktreePaths.add(entry.file.path);
      }
      const conversionHashByFile = new Map<ReviewDiffFileStat, string>();
      if (uniqueAttrPaths.size > 0) {
        const [conversionConfig, pathAttrs, indexByPath] = yield* Effect.all(
          [
            readConversionConfig(),
            pathAttributes.read([...uniqueAttrPaths].toSorted(), options.env),
            indexEntries.read([...worktreePaths].toSorted(), options.env),
          ],
          { concurrency: 3 },
        );
        for (const entry of inspected) {
          if (entry._tag === "done" || conversionConfig === null) continue;
          const fileAttrs = pathAttrs.get(entry.file.path) ?? null;
          const previousAttrs =
            entry.file.previousPath === null
              ? null
              : (pathAttrs.get(entry.file.previousPath) ?? null);
          if (fileAttrs === null || (entry.file.previousPath !== null && previousAttrs === null)) {
            continue;
          }
          // External clean filters transform worktree bytes via scripts whose edits do not
          // change raw file bytes, attributes, or config; omit fingerprints so clients refetch.
          if (
            entry._tag !== "resolved" &&
            fileAttrs.filter !== null &&
            conversionConfig.externalCleanFilters.has(fileAttrs.filter)
          ) {
            continue;
          }
          const indexEntry =
            entry._tag === "resolved" ? null : (indexByPath.get(entry.file.path) ?? null);
          if (entry._tag !== "resolved" && indexEntry === null) {
            continue;
          }
          const payload = [
            `cfg:${conversionConfig.digest}`,
            `p:${fileAttrs.encoded}`,
            ...(previousAttrs === null ? [] : [`prev:${previousAttrs.encoded}`]),
            ...(indexEntry === null ? [] : [`idx:${indexEntry}`]),
          ].join("\0");
          let hash = combinedConversionHashCache.get(payload);
          if (hash === undefined) {
            const digested = yield* digest
              .digest(Digest.sha256, new TextEncoder().encode(payload))
              .pipe(
                Effect.map((bytes) => Hex.encode(bytes).slice(0, 16)),
                Effect.orElseSucceed(() => null),
              );
            if (digested === null) {
              continue;
            }
            hash = digested;
            combinedConversionHashCache.set(payload, hash);
          }
          conversionHashByFile.set(entry.file, hash);
        }
      }
      // Allocate the shared content-hash byte budget in deterministic file order; files above
      // the budget omit a fingerprint rather than falling back to lossy size+mtime metadata.
      const planned = inspected.map((entry) => {
        if (entry._tag === "done") return entry;
        const conversionHash = conversionHashByFile.get(entry.file) ?? null;
        if (conversionHash === null) {
          return { _tag: "done" as const, file: entry.file };
        }
        if (entry._tag === "resolved") {
          return {
            _tag: "done" as const,
            file: withFingerprint(
              entry.file,
              formatFingerprint(entry.oldTag, entry.contentTag, conversionHash, entry.status),
              entry.newContent,
            ),
          };
        }
        const hash = entry.reserve();
        return hash === null
          ? { _tag: "done" as const, file: entry.file }
          : { ...entry, hash, conversionHash };
      });
      return yield* Effect.forEach(
        planned,
        (entry) => {
          if (entry._tag === "done") return Effect.succeed(entry.file);
          return entry.hash.read.pipe(
            Effect.map((content) =>
              content === null
                ? entry.file
                : withFingerprint(
                    entry.file,
                    formatFingerprint(
                      entry.oldTag,
                      `wt-${content.hash}`,
                      entry.conversionHash,
                      entry.status,
                    ),
                    { bytes: content.bytes, path: entry.file.path },
                  ),
            ),
          );
        },
        { concurrency: 16 },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const entry of planned) {
              if (entry._tag === "worktree") entry.hash.release?.();
            }
          }),
        ),
      );
    });

    // Whether a patch section diffed exactly the blobs and modes a fingerprint hashed. Git prints
    // them in the section header, which a pure rename without a mode change omits.
    const patchShowsContent = Effect.fnUntraced(function* (
      content: FingerprintedContent | undefined,
      section: string | undefined,
      env: NodeJS.ProcessEnv | undefined,
    ) {
      if (content === undefined || section === undefined) return false;
      const { meta } = content;
      let oids: readonly [string, string] | null = null;
      let modes: [string | null, string | null] = [null, null];
      let binary = false;
      let hunks = false;
      for (const line of section.split("\n")) {
        if (line.startsWith("@@")) {
          hunks = true;
          break;
        }
        const index = /^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: ([0-7]+))?$/.exec(line);
        const mode = /^(old|new|new file|deleted file) mode ([0-7]+)$/.exec(line);
        if (index !== null) {
          oids = [index[1]!, index[2]!];
          if (index[3] !== undefined) modes = [index[3], index[3]];
        } else if (mode !== null) {
          if (mode[1] === "old") modes[0] = mode[2]!;
          else if (mode[1] === "new") modes[1] = mode[2]!;
          else modes = mode[1] === "new file" ? ["000000", mode[2]!] : [mode[2]!, "000000"];
        } else if (/^Binary files .* differ$/.test(line)) binary = true;
      }
      if (binary !== content.binary || (oids === null && hunks)) return false;
      // No mode in the header: Git saw the same mode on both sides.
      const [oldMode, newMode] =
        modes[0] === null && modes[1] === null ? [meta.oldMode, meta.oldMode] : modes;
      if (oldMode !== meta.oldMode || newMode !== meta.newMode) return false;
      const [oldOid, newOid] = oids ?? [meta.oldOid, meta.oldOid];
      if (oldOid !== meta.oldOid) return false;
      if (typeof content.newContent === "string") return newOid === content.newContent;
      const { bytes, path: filterPath } = content.newContent;
      // Git's CRLF handling also reads the index entry, which `hash-object` never does. Only bytes
      // that hash the same with and without the path's filters leave no conversion to guess.
      const objectIds = yield* Effect.forEach(
        filterPath === null ? [[]] : [[`--path=${filterPath}`], []],
        (flags) =>
          execute({
            operation: "GitVcsDriver.getReviewDiffPreview.hashObject",
            cwd,
            args: ["hash-object", ...flags, "--stdin"],
            stdin: bytes,
            ...(env === undefined ? {} : { env }),
            allowNonZeroExit: true,
            maxOutputBytes: 1024,
          }).pipe(
            Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
            Effect.orElseSucceed(() => ""),
          ),
        { concurrency: "unbounded" },
      );
      return objectIds.every((hash) => hash === newOid);
    });
    // A file read's patch reads the repo again after its stat. Keep a fingerprint only when the
    // patch's header shows Git diffed the hashed content and a stat after the patch, with nothing
    // cached, still agrees, so clients re-read the rest.
    const confirm = Effect.fnUntraced(function* <E, R>(
      files: ReadonlyArray<ReviewDiffFileStat>,
      patch: string,
      restat: Effect.Effect<ReadonlyArray<ReviewDiffFileStat>, E, R>,
      env?: NodeJS.ProcessEnv,
    ) {
      if (files.every((file) => file.fingerprint === undefined)) return [...files];
      hashes.clear();
      pathAttributes.clear();
      indexEntries.clear();
      conversionConfigDeferred = undefined;
      // `--patch` prints one `diff --git` section per numstat record, in the same order.
      const sections = patch
        .split(/^(?=diff --git )/m)
        .filter((section) => section.startsWith("diff --git "));
      const [after, shownByPatch] = yield* Effect.all(
        [
          restat,
          Effect.forEach(
            files,
            (file, index) =>
              patchShowsContent(
                fingerprintedContent.get(file),
                sections.length === files.length ? sections[index] : undefined,
                env,
              ),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: 2 },
      );
      return files.map((file, index) => {
        const confirmed =
          shownByPatch[index] === true &&
          after.some(
            (next) =>
              next.path === file.path &&
              next.previousPath === file.previousPath &&
              next.fingerprint === file.fingerprint,
          );
        if (confirmed) return file;
        const { fingerprint: _stale, ...unverified } = file;
        return unverified;
      });
    });

    return { attach, confirm };
  };
});

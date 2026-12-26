import type { ReviewDiffFileStat } from "@liverary/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  reviewSectionNamesFile,
  splitReviewPatch,
  type ParsedReviewRawMeta,
  type ParsedReviewNumstat,
  REVIEW_METADATA_MAX_OUTPUT_BYTES,
} from "./gitDiffStats.ts";
import { gitBool } from "./checkpointCaptureIndex.ts";
import { makeReviewFileHashes } from "./gitReviewFileHashes.ts";
import type { GitVcsDriver } from "./GitVcsDriverService.ts";

const ZERO_GIT_OID_PATTERN = /^0+$/;
// What a single-file read's fingerprints hashed, so the patch's header can confirm that Git
// diffed the same blobs and modes.
type FingerprintedContent = {
  readonly meta: ParsedReviewRawMeta;
  readonly binary: boolean;
  // A blob OID from `--raw`, or hashed worktree bytes (`path` null: no conversion).
  readonly newContent:
    | string
    | {
        readonly bytes: Uint8Array;
        readonly path: string | null;
        // The index holds LF-only text or the empty blob, so it cannot inhibit CRLF conversion.
        readonly lfIndex: boolean;
      };
};
type ParsedPathAttributes = {
  readonly encoded: string;
  readonly filter: string | null;
  readonly autoEol: boolean | undefined;
  readonly mayConvert: boolean;
};
type ConversionConfig = {
  readonly autoCrlf: boolean;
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
  const byPath = new Map<
    string,
    { entries: Array<string>; filter: string | null; autoEol?: boolean; mayConvert?: boolean }
  >();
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
    if (attr === "ident" || attr === "working-tree-encoding" || attr === "filter")
      entry.mayConvert = true;
    if (attr === "filter") {
      entry.filter = value;
    } else if (attr === "text") {
      entry.autoEol = value === "auto";
    } else if (attr === "eol" || attr === "crlf") {
      entry.autoEol ??= false;
    }
  }
  const parsed = new Map<string, ParsedPathAttributes>();
  for (const [filePath, entry] of byPath) {
    entry.entries.sort();
    parsed.set(filePath, {
      encoded: entry.entries.join("\0"),
      filter: entry.filter,
      autoEol: entry.autoEol,
      mayConvert: entry.mayConvert === true || entry.autoEol !== undefined,
    });
  }
  return parsed;
};

// Use a byte-preserving string so a newline rewrite never recodes non-UTF-8 text.
function crlfToLfBlobObject(bytes: Uint8Array): Uint8Array {
  const lf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .toString("latin1")
    .replaceAll("\r\n", "\n");
  return Buffer.from("blob " + lf.length + "\0" + lf, "latin1");
}
const parseConversions = (stdout: string) => {
  let autoCrlf = false;
  if (stdout.length > 0 && !stdout.endsWith("\0")) return null;
  const cleanActive = new Map<string, boolean>();
  const processActive = new Map<string, boolean>();
  for (const record of stdout.slice(0, -1).split("\0")) {
    const newlineIndex = record.indexOf("\n");
    const key = newlineIndex === -1 ? record : record.slice(0, newlineIndex);
    const value = newlineIndex === -1 ? null : record.slice(newlineIndex + 1);
    if (key === "core.autocrlf") {
      autoCrlf = value?.toLowerCase() === "input" || gitBool(value);
    }
    if (!key.startsWith("filter.")) continue;
    // Treat valueless keys (omitting `\n`) as active so malformed config fails closed;
    // an explicit empty value (`""`) disables an inherited clean/process filter.
    const isActive = value === null || value.length > 0;
    if (key.endsWith(".clean") && key.length >= "filter.".length + ".clean".length) {
      cleanActive.set(key.slice("filter.".length, -".clean".length), isActive);
    } else if (key.endsWith(".process") && key.length >= "filter.".length + ".process".length) {
      processActive.set(key.slice("filter.".length, -".process".length), isActive);
    }
  }
  const filters = new Set<string>();
  for (const [name, active] of cleanActive) {
    if (active) filters.add(name);
  }
  for (const [name, active] of processActive) {
    if (active) filters.add(name);
  }
  return { externalCleanFilters: filters, autoCrlf };
};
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

  return (
    cwd: string,
    groupSize: number,
    readReviewConversionInputs: (cwd: string) => Effect.Effect<{ readonly stdout: string } | null>,
  ) => {
    const hashes = makeReviewFileHashes(fileSystem, digest, groupSize);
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
        const result = yield* readReviewConversionInputs(cwd);
        if (result === null) return null;
        if (result.stdout === "") {
          return { digest: "", externalCleanFilters: new Set<string>(), autoCrlf: false };
        }
        const config = parseConversions(result.stdout);
        if (config === null) return null;
        const configDigest = yield* digest
          .digest(Digest.sha256, new TextEncoder().encode(result.stdout))
          .pipe(
            Effect.map(Hex.encode),
            Effect.orElseSucceed(() => null),
          );
        if (configDigest === null) return null;
        return {
          digest: configDigest,
          ...config,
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
    // Batches a per-path Git lookup and caches each answer for this request, scoped by index file.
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
    // automatic CRLF conversion keeps CRLF when the index entry already has it. With `eol`,
    // `lfIndex` says the path's only entry is a regular stage-0 blob with no CRLF.
    const readIndexEntries = (
      repoPaths: ReadonlyArray<string>,
      env: NodeJS.ProcessEnv | undefined,
      eol = false,
    ) => {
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
            args: ["ls-files", "--stage", ...(eol ? ["--eol"] : []), "-z", "--", ...chunk],
            allowNonZeroExit: true,
            maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
            ...(eol
              ? { env: { ...env, GIT_NO_LAZY_FETCH: "1" } }
              : env === undefined
                ? {}
                : { env }),
          }),
        { concurrency: 4 },
      ).pipe(
        Effect.map((results) => {
          const entries = new Map(
            repoPaths.map((repoPath) => [repoPath, { entry: "", lfIndex: false }]),
          );
          for (const result of results) {
            if (result.exitCode !== 0 || result.stdoutTruncated) return null;
            for (const record of result.stdout.split("\0")) {
              if (record === "") continue;
              const tab = record.indexOf("\t");
              const nameStart = eol ? record.indexOf("\t", tab + 1) + 1 : tab + 1;
              if (tab === -1 || nameStart === 0) return null;
              const filePath = record.slice(nameStart);
              const current = entries.get(filePath);
              // A literal pathspec also matches entries below a directory of that name.
              if (current === undefined) continue;
              const stage = record.slice(0, tab);
              entries.set(filePath, {
                entry: `${current.entry}${stage};`,
                lfIndex:
                  eol &&
                  current.entry === "" &&
                  /^100(?:644|755) [0-9a-f]+ 0$/.test(stage) &&
                  // Missing blobs can also report i/none. Accept only the known empty blob.
                  (record.startsWith("i/lf ", tab + 1) ||
                    stage.endsWith(" e69de29bb2d1d6434b8b29ae775ad8c2e48c5391 0")),
              });
            }
          }
          return entries;
        }),
        Effect.orElseSucceed(() => null),
      );
    };
    const indexEntries = makePathLookup(readIndexEntries);

    const attach = Effect.fn("GitVcsDriver.getReviewDiffPreview.fingerprints")(function* (
      parsed: ParsedReviewNumstat,
      options: {
        readonly comparesWorktree: boolean;
        readonly probeEol?: boolean;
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
        if (groupSize > 0 && meta !== undefined) {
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
                    newContent: { bytes: target.bytes, path: null, lfIndex: false },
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
      for (const entry of inspected) {
        if (entry._tag === "done") continue;
        uniqueAttrPaths.add(entry.file.path);
        if (entry.file.previousPath !== null) uniqueAttrPaths.add(entry.file.previousPath);
      }
      const conversions = new Map<
        ReviewDiffFileStat,
        { payload: string; encoded: boolean; autoEol: boolean; mayConvert: boolean }
      >();
      if (uniqueAttrPaths.size > 0) {
        const [conversionConfig, pathAttrs] = yield* Effect.all(
          [
            readConversionConfig(),
            pathAttributes.read([...uniqueAttrPaths].toSorted(), options.env),
          ],
          { concurrency: 2 },
        );
        for (const entry of inspected) {
          if (entry._tag === "done") continue;
          if (conversionConfig === null) {
            continue;
          }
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
          const payload = [
            `cfg:${conversionConfig.digest}`,
            `p:${fileAttrs.encoded}`,
            ...(previousAttrs === null ? [] : [`prev:${previousAttrs.encoded}`]),
          ].join("\0");
          conversions.set(entry.file, {
            payload,
            encoded: fileAttrs.encoded.includes(":working-tree-encoding="),
            autoEol: fileAttrs.autoEol ?? conversionConfig.autoCrlf,
            mayConvert: fileAttrs.mayConvert || conversionConfig.autoCrlf,
          });
        }
      }
      // Allocate the shared content-hash byte budget in deterministic file order; files above
      // the budget omit a fingerprint rather than falling back to lossy size+mtime metadata.
      const planned = inspected.map((entry) => {
        if (entry._tag === "done") return entry;
        if (!conversions.has(entry.file)) return { _tag: "done" as const, file: entry.file };
        if (entry._tag === "resolved") return entry;
        const hash = entry.reserve();
        return hash === null ? { _tag: "done" as const, file: entry.file } : { ...entry, hash };
      });
      const contents = yield* Effect.forEach(
        planned,
        (entry) => (entry._tag === "worktree" ? entry.hash.read : Effect.succeed(null)),
        { concurrency: 16 },
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            for (const entry of planned) if (entry._tag === "worktree") entry.hash.release?.();
          }),
        ),
      );
      // Git consults the index for automatic CRLF conversion only. A working-tree
      // encoding can introduce CR during decoding, before Git normalizes newlines.
      const paths = new Set<string>();
      // Ask Git to inspect the index blob only for the initial stat of a single text patch.
      // On confirmation we just need the entry's OID, which is part of the fingerprint.
      let probeEol = false;
      for (const [i, entry] of planned.entries()) {
        const content = contents[i];
        if (!content) continue;
        const conversion = conversions.get(entry.file);
        if (!content.bytes.includes(13) && !conversion?.encoded) continue;
        paths.add(entry.file.path);
        probeEol ||=
          groupSize > 0 &&
          options.probeEol === true &&
          (groupSize > 1 || planned.length === 1) &&
          !parsed.binaryPaths.has(entry.file.path) &&
          conversion?.autoEol === true &&
          Buffer.from(
            content.bytes.buffer,
            content.bytes.byteOffset,
            content.bytes.byteLength,
          ).includes("\r\n");
      }
      const indexByPath = probeEol
        ? yield* readIndexEntries([...paths], options.env, true)
        : paths.size > 0
          ? yield* indexEntries.read([...paths].toSorted(), options.env)
          : undefined;
      return yield* Effect.forEach(planned, (entry, i) =>
        Effect.gen(function* () {
          if (entry._tag === "done") return entry.file;
          const content = contents[i];
          if (entry._tag !== "resolved" && !content) return entry.file;
          const index =
            entry._tag !== "resolved" && paths.has(entry.file.path)
              ? indexByPath?.get(entry.file.path)
              : { entry: "", lfIndex: false };
          if (index == null) return entry.file;
          const { payload: config, mayConvert } = conversions.get(entry.file)!;
          const payload = index.entry === "" ? config : config + "\0idx:" + index.entry;
          let hash = combinedConversionHashCache.get(payload);
          if (hash === undefined) {
            const digested = yield* digest
              .digest(Digest.sha256, new TextEncoder().encode(payload))
              .pipe(
                Effect.map((bytes) => Hex.encode(bytes).slice(0, 16)),
                Effect.orElseSucceed(() => null),
              );
            if (digested === null) {
              return entry.file;
            }
            hash = digested;
            combinedConversionHashCache.set(payload, hash);
          }

          if (entry._tag === "resolved") {
            return withFingerprint(
              entry.file,
              formatFingerprint(entry.oldTag, entry.contentTag, hash, entry.status),
              entry.newContent,
            );
          }
          return withFingerprint(
            entry.file,
            formatFingerprint(entry.oldTag, `wt-${content!.hash}`, hash, entry.status),
            {
              bytes: content!.bytes,
              path: mayConvert ? entry.file.path : null,
              lfIndex: index.lfIndex,
            },
          );
        }),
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
      const { bytes, path: filterPath, lfIndex } = content.newContent;
      const algorithm = newOid.length === 64 ? Digest.sha256 : Digest.sha1;
      const blob = Buffer.concat([Buffer.from(`blob ${bytes.byteLength}\0`), bytes]);
      const raw = yield* digest.digest(algorithm, blob).pipe(Effect.orElseSucceed(() => null));
      if (raw === null) return false;
      const matchesRaw = Hex.encode(raw) === newOid;
      if (filterPath === null) return matchesRaw;
      if (!matchesRaw && (!lfIndex || content.binary)) return false;
      const filtered = yield* execute({
        operation: "GitVcsDriver.getReviewDiffPreview.hashObject",
        cwd,
        args: ["hash-object", `--path=${filterPath}`, "--stdin"],
        stdin: bytes,
        ...(env === undefined ? {} : { env }),
        allowNonZeroExit: true,
        maxOutputBytes: 1024,
      }).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : "")),
        Effect.orElseSucceed(() => ""),
      );
      if (filtered !== newOid) return false;
      if (matchesRaw) return true;
      // Automatic conversion preserves CRLF when the index already contains it. Require a
      // matching stage-0 entry and prove the only transformation was newline normalization.
      const converted = yield* digest
        .digest(algorithm, crlfToLfBlobObject(bytes))
        .pipe(Effect.orElseSucceed(() => null));
      return converted !== null && Hex.encode(converted) === newOid;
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
      const sections = splitReviewPatch(patch);
      const shown = files.map((file) =>
        file.fingerprint === undefined
          ? undefined
          : sections.find((section) => reviewSectionNamesFile(section, file)),
      );
      const unconfirmed = ({ fingerprint: _stale, ...file }: ReviewDiffFileStat) => file;
      if (shown.every((section) => section === undefined)) return files.map(unconfirmed);
      hashes.clear();
      pathAttributes.clear();
      indexEntries.clear();
      conversionConfigDeferred = undefined;
      const [after, shownByPatch] = yield* Effect.all(
        [
          restat,
          Effect.forEach(
            files,
            (file, index) => patchShowsContent(fingerprintedContent.get(file), shown[index], env),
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

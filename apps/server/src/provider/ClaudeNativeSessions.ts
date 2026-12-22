import {
  deleteSession,
  getSessionMessages,
  listSessions,
  type SessionStoreEntry,
} from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeSettings } from "@liverary/contracts";
import {
  NativeSessionError,
  type NativeSessionMessage,
  type NativeSessionSummary,
  type ProviderNativeSessions,
} from "@liverary/provider-core/server/nativeSessions";
import * as HostProcess from "@liverary/shared/HostProcess";
import { normalizeProjectPathForComparison } from "@liverary/shared/path";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeClaudeDesktopCatalogReader } from "../project/ClaudeDesktopHistory.ts";
import { claudeDesktopProfilePaths } from "./ClaudeDesktopExecutable.ts";
import { runClaudeHistoryOperation } from "./ClaudeHistory.ts";
import {
  LIVERARY_CLAUDE_ENTRYPOINT,
  RECORDED_LIVERARY_CLAUDE_ENTRYPOINT,
  makeClaudeEnvironment,
  resolveClaudeHomePath,
} from "./Drivers/ClaudeHome.ts";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSessions = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      summary: Schema.String,
      customTitle: Schema.optional(Schema.String),
      firstPrompt: Schema.optional(Schema.String),
      cwd: Schema.optional(Schema.String),
      createdAt: Schema.optional(Schema.Number),
      lastModified: Schema.Number,
      fileSize: Schema.optional(Schema.Number),
    }),
  ),
);
const decodeMessages = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      uuid: Schema.String,
      type: Schema.Literals(["user", "assistant", "system"]),
      timestamp: Schema.String,
      message: Schema.optional(Schema.Struct({ content: Schema.Unknown })),
      is_meta: Schema.optional(Schema.Boolean),
      parent_tool_use_id: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeTranscriptEntry = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({
        type: Schema.String,
        uuid: Schema.optionalKey(Schema.String),
        timestamp: Schema.optionalKey(Schema.String),
        attachment: Schema.optionalKey(Schema.Unknown),
      }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
// A prompt sent while Claude works is recorded as an attachment, and the SDK returns the prompt's id.
const decodeQueuedPrompt = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("queued_command"), source_uuid: Schema.String }),
);
const queuedPromptId = (attachment: unknown) =>
  Option.map(decodeQueuedPrompt(attachment), ({ source_uuid }) => source_uuid);
const decodeBlocks = Schema.decodeUnknownOption(
  Schema.Struct({
    content: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeText = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
);

// Claude Desktop and compaction inject model-only guidance into user turns, either as its own text block or inline.
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const ENTRYPOINT = /"entrypoint": ?"([^"\\]*)"/g;
// The Agent SDK hides these from its interactive listing; one listing here has to serve both views.
const PROGRAMMATIC_ENTRYPOINTS = new Set(["sdk-cli", "sdk-ts", "sdk-py"]);
const DAEMON_SESSION = /"sessionKind": ?"daemon(?:-worker)?"/;
const ENTRYPOINT_WINDOW_BYTES = 64 * 1024;
const REMEMBERED_TRANSCRIPTS = 16;

/** Keeps what orders and shows a conversation; tool data is most of a long transcript. */
function transcriptEntry(line: string): SessionStoreEntry | undefined {
  const entry = Option.getOrUndefined(decodeTranscriptEntry(line));
  if (entry === undefined) return undefined;
  const blocks = Option.getOrUndefined(decodeBlocks(entry.message));
  return {
    ...entry,
    toolUseResult: undefined,
    ...(entry.attachment === undefined || Option.isSome(queuedPromptId(entry.attachment))
      ? {}
      : { attachment: undefined }),
    ...(blocks === undefined
      ? {}
      : {
          message: {
            ...(entry.message as object),
            content: blocks.content.map((block) =>
              block.type === "text"
                ? block
                : { type: block.type, id: block.id, tool_use_id: block.tool_use_id },
            ),
          },
        }),
  };
}

function messageText(content: unknown, role: "user" | "assistant"): string {
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.flatMap((block) => {
            const decoded = decodeText(block);
            return Option.isSome(decoded) ? [decoded.value.text] : [];
          })
        : [];
  if (role === "assistant") return texts.join("\n");
  return texts
    .map((text) => text.replace(SYSTEM_REMINDER, "").trim())
    .filter((text) => text.length > 0)
    .join("\n");
}

export const makeClaudeNativeSessions = Effect.fn("ClaudeNativeSessions.make")(function* (
  settings: Pick<ClaudeSettings, "homePath">,
  baseEnvironment: NodeJS.ProcessEnv,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const environment = yield* makeClaudeEnvironment(settings, baseEnvironment);
  const configDir = yield* resolveClaudeHomePath(settings, environment);
  const hostConfigDir = yield* resolveClaudeHomePath({ homePath: "" }, hostEnvironment);
  const usesHostConfig =
    normalizeProjectPathForComparison(configDir) ===
    normalizeProjectPathForComparison(hostConfigDir);
  const usesDesktopHome =
    normalizeProjectPathForComparison(configDir) ===
    normalizeProjectPathForComparison(path.join(home, ".claude"));
  const desktopProfiles = usesDesktopHome ? yield* claudeDesktopProfilePaths : [];
  const readDesktopCatalog = yield* makeClaudeDesktopCatalogReader;
  const fail = (operation: string) => (cause: unknown) =>
    new NativeSessionError({
      operation,
      detail: "Could not read or update Claude session history.",
      cause,
    });
  const execute = Effect.fn("ClaudeNativeSessions.execute")(function* (
    method: "listSessions" | "deleteSession",
    sessionId: string | undefined,
    options: { readonly dir?: string; readonly includeProgrammatic?: boolean },
  ) {
    if (usesHostConfig) {
      return yield* Effect.tryPromise({
        try: async (): Promise<unknown> => {
          if (method === "listSessions") return listSessions(options);
          return deleteSession(sessionId!, options).then(() => null);
        },
        catch: fail(method),
      });
    }
    return yield* runClaudeHistoryOperation({
      method,
      ...(sessionId === undefined ? {} : { sessionId }),
      options,
      environment: { ...environment, CLAUDE_CONFIG_DIR: configDir },
    }).pipe(
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.flatMap(decodeJson),
    );
  });
  const projectsDir = path.join(configDir, "projects");
  const sources = new Map<
    string,
    {
      readonly modified: number;
      readonly entrypoint: string | undefined;
      readonly programmatic: boolean;
    }
  >();
  const readSource = Effect.fn("ClaudeNativeSessions.readSource")(function* (file: string) {
    const handle = yield* fs.open(file, { flag: "r" });
    const size = BigInt((yield* handle.stat).size);
    const window = BigInt(ENTRYPOINT_WINDOW_BYTES);
    const readAt = (position: bigint) =>
      handle
        .readAlloc(ENTRYPOINT_WINDOW_BYTES, { position })
        .pipe(
          Effect.map((chunk) =>
            Option.isNone(chunk) ? "" : new TextDecoder().decode(chunk.value),
          ),
        );
    const head = yield* readAt(0n);
    const tail = size > window ? yield* readAt(size - window) : head;
    const first = [...head.matchAll(ENTRYPOINT)];
    // Message lines carry the entrypoint, but leading lines can be large attachments.
    const last = [...tail.matchAll(ENTRYPOINT)].at(-1) ?? first.at(-1);
    const opening = head.split("\n").find((line) => line.includes('"parentUuid":')) ?? head;
    return {
      // Another app can continue a session, which changes who its last messages came from.
      entrypoint: last?.[1],
      programmatic:
        PROGRAMMATIC_ENTRYPOINTS.has((first[0] ?? last)?.[1] ?? "") || DAEMON_SESSION.test(opening),
    };
  }, Effect.scoped);
  /** Reads who started and last continued each changed session; returns those never readable. */
  const refreshSources = Effect.fn("ClaudeNativeSessions.refreshSources")(function* (
    modified: ReadonlyMap<string, number>,
  ) {
    const pending = new Set(
      [...modified.keys()].filter((id) => sources.get(id)?.modified !== modified.get(id)),
    );
    const unreadable = new Set<string>();
    if (pending.size === 0) return unreadable;
    const directories = yield* fs
      .readDirectory(projectsDir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const directory of directories) {
      const files = yield* fs
        .readDirectory(path.join(projectsDir, directory))
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const file of files) {
        const nativeId = file.endsWith(".jsonl") ? file.slice(0, -".jsonl".length) : "";
        if (!pending.delete(nativeId)) continue;
        const read = yield* Effect.option(readSource(path.join(projectsDir, directory, file)));
        if (Option.isSome(read)) {
          sources.set(nativeId, { modified: modified.get(nativeId)!, ...read.value });
        } else if (!sources.has(nativeId)) {
          unreadable.add(nativeId);
        }
      }
    }
    return unreadable;
  });
  const findTranscripts = Effect.fn("ClaudeNativeSessions.findTranscripts")(function* (
    nativeId: string,
  ) {
    if (!(yield* fs.exists(projectsDir))) return [];
    const files: string[] = [];
    for (const directory of yield* fs.readDirectory(projectsDir)) {
      const file = path.join(projectsDir, directory, `${nativeId}.jsonl`);
      if (yield* fs.exists(file)) files.push(file);
    }
    return files;
  });
  const transcripts = new Map<
    string,
    {
      readonly file: string;
      readonly entries: ReadonlyArray<SessionStoreEntry>;
      /** The last line and where it starts, which shows the file only grew since it was read. */
      readonly line: string;
      readonly offset: number;
      /** Conversations that ended in a compaction, by how many entries come before their end. */
      readonly chains: Map<number, Effect.Success<ReturnType<typeof decodeMessages>>>;
    }
  >();
  const parseTranscript = Effect.fn("ClaudeNativeSessions.parseTranscript")(function* (
    nativeId: string,
    file: string,
  ) {
    const known = transcripts.get(nativeId);
    const previous = known?.file === file ? known : undefined;
    const entries = [...(previous?.entries ?? [])];
    const chains: NonNullable<typeof previous>["chains"] = previous?.chains ?? new Map();
    let position = previous?.offset ?? 0;
    let last = { line: "", offset: position, count: entries.length };
    let continues = previous === undefined;
    yield* fs.stream(file, { offset: position }).pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.takeWhile((line) => (continues ||= line.startsWith(previous!.line))),
      Stream.runForEach((line) =>
        Effect.sync(() => {
          if (line !== "") last = { line, offset: position, count: entries.length };
          position += Buffer.byteLength(line) + 1;
          const entry = transcriptEntry(line);
          if (entry !== undefined) entries.push(entry);
        }),
      ),
    );
    transcripts.delete(nativeId);
    if (!continues) return undefined;
    if (last.line !== "") {
      transcripts.set(nativeId, {
        file,
        entries: entries.slice(0, last.count),
        line: last.line,
        offset: last.offset,
        chains,
      });
      if (transcripts.size > REMEMBERED_TRANSCRIPTS)
        transcripts.delete(transcripts.keys().next().value!);
    }
    return { entries, chains };
  });
  // The SDK reads a locked transcript as an empty conversation, so the file is read here.
  const readTranscript = Effect.fn("ClaudeNativeSessions.readTranscript")(function* (
    nativeId: string,
  ) {
    let newest: { readonly file: string; readonly modified: number } | undefined;
    for (const file of yield* findTranscripts(nativeId)) {
      const modified = Option.getOrUndefined((yield* fs.stat(file)).mtime)?.getTime() ?? 0;
      if (newest === undefined || modified > newest.modified) newest = { file, modified };
    }
    if (newest === undefined) return { entries: [], chains: new Map() };
    return (
      (yield* parseTranscript(nativeId, newest.file)) ??
      // A rewritten transcript is forgotten by the attempt to continue it, so this reads all of it.
      (yield* parseTranscript(nativeId, newest.file)) ?? { entries: [], chains: new Map() }
    );
  });
  const readChain = Effect.fn("ClaudeNativeSessions.readChain")(
    (nativeId: string, entries: SessionStoreEntry[]) =>
      Effect.tryPromise({
        try: () =>
          getSessionMessages(nativeId, {
            sessionStore: { append: () => Promise.resolve(), load: () => Promise.resolve(entries) },
            includeSystemMessages: true,
          }),
        catch: fail("read"),
      }).pipe(Effect.flatMap(decodeMessages)),
  );
  return {
    scope: "global",
    reportsMissing: false,
    watchPaths: [configDir, ...desktopProfiles],
    isSessionChange: ({ path }) =>
      path === "config.json" || /^(?:projects|claude-code-sessions)(?:[\\/]|$)/.test(path),
    list: Effect.fn("ClaudeNativeSessions.list")(
      function* ({ cwd }) {
        const catalog = usesDesktopHome ? yield* readDesktopCatalog() : null;
        const listed = yield* execute("listSessions", undefined, {
          ...(cwd === undefined ? {} : { dir: cwd }),
          includeProgrammatic: true,
        }).pipe(Effect.flatMap(decodeSessions));
        const unreadable = yield* refreshSources(
          new Map(listed.map((session) => [session.sessionId, session.lastModified])),
        );
        const visibleNativeIds = new Set(catalog?.complete ? catalog.sessions.keys() : []);
        const cliIds = new Set(
          listed.flatMap(({ sessionId }) =>
            catalog?.deleted.has(`local_${sessionId}`) || sources.get(sessionId)?.programmatic
              ? []
              : [sessionId],
          ),
        );
        for (const desktop of catalog?.sessions.values() ?? []) {
          cliIds.delete(desktop.cliSessionId);
          for (const alias of desktop.aliases) cliIds.delete(alias);
        }
        for (const id of cliIds) {
          // A locked transcript is read again next time; until then it may be one of Liverary's.
          if (unreadable.has(id)) continue;
          const entrypoint = sources.get(id)?.entrypoint;
          // Commands run by Liverary's Claude agents inherit its entrypoint, so their nested `claude`
          // sessions look interactive. Liverary's own sessions are already its threads.
          if (
            catalog?.complete === false
              ? entrypoint === "cli"
              : entrypoint !== LIVERARY_CLAUDE_ENTRYPOINT &&
                entrypoint !== RECORDED_LIVERARY_CLAUDE_ENTRYPOINT &&
                (catalog === null || entrypoint !== "claude-desktop")
          )
            visibleNativeIds.add(id);
        }
        const sessions = new Map<string, NativeSessionSummary>(
          listed
            .filter((session) => visibleNativeIds.has(session.sessionId))
            .map((session) => [
              session.sessionId,
              {
                nativeId: session.sessionId,
                cwd: session.cwd ?? "",
                // Without a title, `summary` is the last prompt and changes every turn.
                title: session.customTitle ?? session.firstPrompt ?? session.summary,
                createdAt: DateTime.formatIso(
                  DateTime.makeUnsafe(session.createdAt ?? session.lastModified),
                ),
                updatedAt: DateTime.formatIso(DateTime.makeUnsafe(session.lastModified)),
                // The suffix rereads histories stored without what came before a compaction.
                revision: `${session.lastModified}:${session.fileSize ?? ""}:full`,
                state: "active",
              },
            ]),
        );
        if (catalog?.complete === false)
          return {
            sessions: [...sessions.values()],
            complete: false,
            warning:
              "Claude Desktop's session list could not be read completely, so only Claude CLI sessions are shared.",
          };
        const catalogIds = new Set<string>();
        for (const session of catalog?.sessions.values() ?? []) {
          if (
            cwd !== undefined &&
            normalizeProjectPathForComparison(session.cwd) !==
              normalizeProjectPathForComparison(cwd)
          )
            continue;
          const native = sessions.get(session.cliSessionId);
          const activity = DateTime.formatIso(DateTime.makeUnsafe(session.lastActivityAt));
          catalogIds.add(session.sessionId);
          for (const alias of session.aliases) sessions.delete(alias);
          sessions.set(session.cliSessionId, {
            nativeId: session.cliSessionId,
            catalogId: session.sessionId,
            aliases: session.aliases,
            cwd: session.cwd,
            title: session.title?.trim() || native?.title || "",
            createdAt: native?.createdAt ?? activity,
            updatedAt: native && native.updatedAt > activity ? native.updatedAt : activity,
            ...(native?.revision === undefined ? {} : { revision: native.revision }),
            state: session.state,
          });
        }
        const deleted = [...(catalog?.deleted ?? [])].flatMap(([catalogId, modified]) => {
          if (catalogIds.has(catalogId)) return [];
          const at = DateTime.formatIso(DateTime.makeUnsafe(modified));
          return [
            {
              nativeId: "",
              catalogId,
              cwd: "",
              title: "",
              createdAt: at,
              updatedAt: at,
              state: "deleted" as const,
            },
          ];
        });
        // SDK enumeration skips unreadable transcripts, so absence is never proof of deletion.
        return {
          sessions: [...sessions.values(), ...deleted],
          excludedNativeIds: listed
            .filter(({ sessionId }) => !sessions.has(sessionId) && !unreadable.has(sessionId))
            .map((session) => session.sessionId),
          complete: false,
        };
      },
      Effect.mapError(fail("list")),
    ),
    read: Effect.fn("ClaudeNativeSessions.read")(
      function* ({ nativeId }) {
        const { entries: transcript, chains } = yield* readTranscript(nativeId);
        let entries = transcript;
        const history = [yield* readChain(nativeId, entries)];
        // A compaction starts a new chain; its boundary names the last message of the one before.
        for (;;) {
          const chainIds = new Set(history[0]!.map((message) => message.uuid));
          const boundary = entries.findIndex(
            (entry) =>
              entry.uuid !== undefined &&
              chainIds.has(entry.uuid) &&
              typeof entry.logicalParentUuid === "string",
          );
          const end = entries.findIndex(
            (entry) => entry.uuid === entries[boundary]?.logicalParentUuid,
          );
          if (boundary === -1 || end === -1 || end >= boundary) break;
          entries = entries.slice(0, end + 1);
          const chain = chains.get(entries.length) ?? (yield* readChain(nativeId, entries));
          chains.set(entries.length, chain);
          history.unshift(chain);
        }
        const fromLiverary = new Set(
          transcript.flatMap(({ uuid, entrypoint, attachment }) =>
            entrypoint === LIVERARY_CLAUDE_ENTRYPOINT ||
            entrypoint === RECORDED_LIVERARY_CLAUDE_ENTRYPOINT
              ? [Option.getOrElse(queuedPromptId(attachment), () => uuid)]
              : [],
          ),
        );
        // Messages a compaction kept belong to both chains.
        const seen = new Set<string>();
        return history.flat().flatMap((message): NativeSessionMessage[] => {
          if (message.type === "system" || message.is_meta || message.parent_tool_use_id) return [];
          if (seen.has(message.uuid)) return [];
          seen.add(message.uuid);
          const text = messageText(message.message?.content, message.type);
          if (!text.trim()) return [];
          return [
            {
              id: message.uuid,
              role: message.type,
              text,
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(message.timestamp)),
              ...(fromLiverary.has(message.uuid) ? { fromLiverary: true } : {}),
            },
          ];
        });
      },
      Effect.mapError(fail("read")),
    ),
    exists: Effect.fn("ClaudeNativeSessions.exists")(
      function* ({ nativeId }) {
        return (yield* findTranscripts(nativeId)).length > 0;
      },
      Effect.mapError(fail("exists")),
    ),
    delete: Effect.fn("ClaudeNativeSessions.delete")(
      function* ({ nativeId }) {
        // Searched in every project: the thread's worktree may be gone by now.
        yield* execute("deleteSession", nativeId, {});
      },
      Effect.mapError(fail("delete")),
    ),
    deletionScope: "transcript",
  } satisfies ProviderNativeSessions;
});

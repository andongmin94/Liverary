import { deleteSession, getSessionMessages, listSessions } from "@anthropic-ai/claude-agent-sdk";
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
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeClaudeDesktopCatalogReader,
  type ClaudeDesktopCatalog,
} from "../project/ClaudeDesktopHistory.ts";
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
      type: Schema.Literals(["user", "assistant"]),
      timestamp: Schema.String,
      message: Schema.Struct({ content: Schema.Unknown }),
      is_meta: Schema.optional(Schema.Boolean),
      parent_tool_use_id: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
);
const decodeText = Schema.decodeUnknownOption(
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
);

// Claude Desktop and compaction inject model-only guidance into user turns, either as its own text block or inline.
const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const ENTRYPOINT = /"entrypoint":"([^"\\]*)"/g;
const ENTRYPOINT_WINDOW_BYTES = 64 * 1024;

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
    method: "listSessions" | "getSessionMessages" | "deleteSession",
    sessionId: string | undefined,
    options: { readonly dir?: string; readonly includeProgrammatic?: boolean },
  ) {
    if (usesHostConfig) {
      return yield* Effect.tryPromise({
        try: async (): Promise<unknown> => {
          if (method === "listSessions") return listSessions(options);
          if (method === "getSessionMessages") return getSessionMessages(sessionId!, options);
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
  // Commands run by Liverary's Claude agents inherit its entrypoint, so their nested `claude`
  // sessions pass the SDK's interactive filter. Liverary's own sessions are already its threads.
  const entrypoints = new Map<
    string,
    { readonly modified: number; readonly value: string | undefined }
  >();
  const readEntrypoint = Effect.fn("ClaudeNativeSessions.readEntrypoint")(function* (file: string) {
    const handle = yield* fs.open(file, { flag: "r" });
    const size = BigInt((yield* handle.stat).size);
    const window = BigInt(ENTRYPOINT_WINDOW_BYTES);
    // Message lines carry the entrypoint, but leading lines can be large attachments.
    for (const position of [size > window ? size - window : 0n, 0n]) {
      const chunk = yield* handle.readAlloc(ENTRYPOINT_WINDOW_BYTES, { position });
      if (Option.isNone(chunk)) continue;
      const matches = [...new TextDecoder().decode(chunk.value).matchAll(ENTRYPOINT)];
      const entrypoint = matches.at(-1)?.[1];
      if (entrypoint !== undefined) return entrypoint;
    }
    return undefined;
  }, Effect.scoped);
  const withoutLiverarySessions = Effect.fn("ClaudeNativeSessions.withoutLiverarySessions")(
    function* (candidates: ReadonlyMap<string, number>, catalog: ClaudeDesktopCatalog | null) {
      const nativeIds = [...candidates.keys()];
      // Another app can continue a session, which changes who its last messages came from.
      const pending = new Set(
        nativeIds.filter((id) => entrypoints.get(id)?.modified !== candidates.get(id)),
      );
      const unreadable = new Set<string>();
      if (pending.size > 0) {
        const projectsDir = path.join(configDir, "projects");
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
            const read = yield* Effect.option(
              readEntrypoint(path.join(projectsDir, directory, file)),
            );
            if (Option.isSome(read)) {
              entrypoints.set(nativeId, {
                modified: candidates.get(nativeId)!,
                value: read.value,
              });
            } else if (!entrypoints.has(nativeId)) {
              unreadable.add(nativeId);
            }
          }
        }
      }
      const visible = nativeIds.filter((nativeId) => {
        // A locked transcript is read again next time; until then it may be one of Liverary's.
        if (unreadable.has(nativeId)) return false;
        const entrypoint = entrypoints.get(nativeId)?.value;
        if (catalog?.complete === false) return entrypoint === "cli";
        return (
          entrypoint !== LIVERARY_CLAUDE_ENTRYPOINT &&
          entrypoint !== RECORDED_LIVERARY_CLAUDE_ENTRYPOINT &&
          (catalog === null || entrypoint !== "claude-desktop")
        );
      });
      return { visible, unreadable };
    },
  );
  return {
    scope: "global",
    watchPaths: [configDir, ...desktopProfiles],
    isSessionChange: ({ path }) =>
      path === "config.json" || /^(?:projects|claude-code-sessions)(?:[\\/]|$)/.test(path),
    list: Effect.fn("ClaudeNativeSessions.list")(
      function* ({ cwd }) {
        const catalog = usesDesktopHome ? yield* readDesktopCatalog() : null;
        const interactive = yield* execute("listSessions", undefined, {
          ...(cwd === undefined ? {} : { dir: cwd }),
          includeProgrammatic: false,
        }).pipe(Effect.flatMap(decodeSessions));
        const history =
          catalog?.complete === false
            ? interactive
            : yield* execute("listSessions", undefined, {
                ...(cwd === undefined ? {} : { dir: cwd }),
                includeProgrammatic: true,
              }).pipe(Effect.flatMap(decodeSessions));
        const visibleNativeIds = new Set(catalog?.complete ? catalog.sessions.keys() : []);
        const cliIds = new Map(
          interactive
            .filter(({ sessionId }) => !catalog?.deleted.has(`local_${sessionId}`))
            .map((session) => [session.sessionId, session.lastModified]),
        );
        for (const desktop of catalog?.sessions.values() ?? []) {
          cliIds.delete(desktop.cliSessionId);
          for (const alias of desktop.aliases) cliIds.delete(alias);
        }
        const { visible, unreadable } = yield* withoutLiverarySessions(cliIds, catalog);
        for (const id of visible) visibleNativeIds.add(id);
        const sessions = new Map<string, NativeSessionSummary>(
          history
            .filter((session) => visibleNativeIds.has(session.sessionId))
            .map((session) => [
              session.sessionId,
              {
                nativeId: session.sessionId,
                cwd: session.cwd ?? "",
                title: session.summary,
                createdAt: DateTime.formatIso(
                  DateTime.makeUnsafe(session.createdAt ?? session.lastModified),
                ),
                updatedAt: DateTime.formatIso(DateTime.makeUnsafe(session.lastModified)),
                revision: `${session.lastModified}:${session.fileSize ?? ""}`,
                state: "active",
              },
            ]),
        );
        if (catalog?.complete === false)
          return { sessions: [...sessions.values()], complete: false };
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
          excludedNativeIds: history
            .filter(({ sessionId }) => !sessions.has(sessionId) && !unreadable.has(sessionId))
            .map((session) => session.sessionId),
          complete: false,
        };
      },
      Effect.mapError(fail("list")),
    ),
    read: Effect.fn("ClaudeNativeSessions.read")(
      function* ({ nativeId, cwd }) {
        const messages = yield* execute("getSessionMessages", nativeId, { dir: cwd }).pipe(
          Effect.flatMap(decodeMessages),
        );
        return messages.flatMap((message): NativeSessionMessage[] => {
          if (message.is_meta || message.parent_tool_use_id) return [];
          const text = messageText(message.message.content, message.type);
          if (!text.trim()) return [];
          return [
            {
              id: message.uuid,
              role: message.type,
              text,
              createdAt: DateTime.formatIso(DateTime.makeUnsafe(message.timestamp)),
            },
          ];
        });
      },
      Effect.mapError(fail("read")),
    ),
    exists: Effect.fn("ClaudeNativeSessions.exists")(
      function* ({ nativeId }) {
        const projectsDir = path.join(configDir, "projects");
        if (!(yield* fs.exists(projectsDir))) return false;
        for (const directory of yield* fs.readDirectory(projectsDir)) {
          if (yield* fs.exists(path.join(projectsDir, directory, `${nativeId}.jsonl`))) return true;
        }
        return false;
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

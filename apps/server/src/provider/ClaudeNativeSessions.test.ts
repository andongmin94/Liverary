import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeClaudeNativeSessions } from "./ClaudeNativeSessions.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const nativeId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const desktopId = (n: number) => `local_40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const userId = (n: number) => `50000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const assistantId = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const startedAt = "2026-11-12T00:00:00.000Z";
const completedAt = "2026-11-12T00:01:00.000Z";

const fixture = Effect.fn("ClaudeNativeSessions.test.fixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-claude-native-" });
  const configDir = path.join(home, ".claude");
  const cwd = path.join(home, "workspace");
  const projectDir = path.join(configDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const profile = path.join(home, "Library", "Application Support", "Claude");
  const account = "10000000-0000-4000-8000-000000000001";
  const org = "20000000-0000-4000-8000-000000000001";
  const catalogDir = path.join(profile, "claude-code-sessions", account, org);
  yield* fs.makeDirectory(cwd, { recursive: true });
  yield* fs.makeDirectory(projectDir, { recursive: true });
  yield* fs.makeDirectory(catalogDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(profile, "config.json"),
    encodeJson({ lastKnownAccountUuid: account }),
  );
  const writeSession = (n: number, extra: object = {}) =>
    fs.writeFileString(
      path.join(projectDir, `${nativeId(n)}.jsonl`),
      [
        {
          type: "user",
          uuid: userId(n),
          parentUuid: null,
          sessionId: nativeId(n),
          cwd,
          timestamp: startedAt,
          isSidechain: false,
          message: { role: "user", content: `Question ${n}` },
          ...extra,
        },
        {
          type: "assistant",
          uuid: assistantId(n),
          parentUuid: userId(n),
          sessionId: nativeId(n),
          cwd,
          timestamp: completedAt,
          isSidechain: false,
          message: {
            id: `msg_${n}`,
            role: "assistant",
            model: "claude-haiku-4-5",
            content: [{ type: "text", text: `Answer ${n}` }],
          },
        },
      ]
        .map((message) => encodeJson(message))
        .join("\n") + "\n",
    );
  const writeDesktop = (n: number, extra: object = {}) =>
    fs.writeFileString(
      path.join(catalogDir, `${desktopId(n)}.json`),
      encodeJson({
        sessionId: desktopId(n),
        cliSessionId: nativeId(n),
        cwd,
        title: `Desktop ${n}`,
        lastActivityAt: Date.parse(completedAt),
        ...extra,
      }),
    );
  const make = (homePath = configDir) =>
    makeClaudeNativeSessions({ homePath }, process.env).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Platform, "darwin"),
      // Force the worker path; SDK filesystem calls must never read the test runner's real home.
      Effect.provideService(HostProcess.Environment, {
        CLAUDE_CONFIG_DIR: path.join(home, "host-config"),
      }),
    );
  return {
    fs,
    path,
    home,
    configDir,
    cwd,
    projectDir,
    profile,
    catalogDir,
    writeSession,
    writeDesktop,
    make,
  };
});

describe("ClaudeNativeSessions", () => {
  // regression: the SDK summarizes an untitled session as its last prompt, so its title changed every turn.
  it.live("keeps the first prompt as an untitled session's title until Claude names it", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.writeSession(1, { entrypoint: "cli" });
      const native = yield* f.make();
      const append = (entry: object) =>
        f.fs.writeFileString(
          f.path.join(f.projectDir, `${nativeId(1)}.jsonl`),
          `${encodeJson({ ...entry, sessionId: nativeId(1) })}\n`,
          { flag: "a" },
        );
      const title = native
        .list({})
        .pipe(Effect.map(({ sessions }) => sessions.map((session) => session.title)));
      yield* append({ type: "last-prompt", lastPrompt: "A later question" });
      expect(yield* title).toEqual(["Question 1"]);
      yield* append({ type: "ai-title", aiTitle: "Named by Claude" });
      expect(yield* title).toEqual(["Named by Claude"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "shares native history with stable IDs and distinguishes desktop lifecycle and rewind aliases",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        for (const n of [1, 2, 3, 4, 5, 6, 7])
          yield* f.writeSession(
            n,
            n === 1
              ? {
                  entrypoint: "sdk-ts",
                  // Claude Desktop prepends its surface guidance as a separate text block.
                  message: {
                    role: "user",
                    content: [
                      {
                        type: "text",
                        text: "<system-reminder>\nThis conversation is now continuing in the Claude desktop app.\n</system-reminder>\n\n",
                      },
                      { type: "text", text: "Question 1" },
                    ],
                  },
                }
              : n === 2
                ? {
                    // Compaction summaries embed reminders inside one string.
                    message: {
                      role: "user",
                      content:
                        "Question 2\n\n<system-reminder>\nTools used before summary.\n</system-reminder>\n",
                    },
                  }
                : {},
          );
        yield* f.writeSession(8);
        yield* f.writeSession(9, { entrypoint: "claude-desktop" });
        yield* f.writeSession(10, { entrypoint: "liverary" });
        yield* f.writeSession(11, { entrypoint: "sdk-ts" });
        for (const n of [1, 2, 3]) yield* f.writeDesktop(n);
        yield* f.writeDesktop(4, {
          priorCliSessionIds: [nativeId(5)],
          rewindEdges: [
            { parent: nativeId(5), child: nativeId(6) },
            { parent: nativeId(6), child: nativeId(4) },
          ],
        });
        yield* f.fs.writeFileString(
          f.path.join(f.catalogDir, "archived-sessions.idx"),
          encodeJson({ archived: [desktopId(2)] }),
        );
        for (const uuid of [desktopId(3).slice("local_".length), nativeId(8)])
          yield* f.fs.writeFileString(f.path.join(f.catalogDir, `deleted_${uuid}`), "");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        let workers = 0;
        const sessions = yield* f.make().pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            spawn: (command) => {
              workers += 1;
              return spawner.spawn(command);
            },
          }),
        );
        const listed = yield* sessions.list({});
        expect(workers).toBe(1);
        expect(listed.warning).toBeUndefined();
        expect(listed.complete).toBe(false);
        expect(listed.sessions.map((session) => [session.nativeId, session.state]).sort()).toEqual(
          [
            ["", "deleted"],
            [nativeId(1), "active"],
            [nativeId(2), "archived"],
            [nativeId(3), "deleted"],
            [nativeId(4), "active"],
            [nativeId(7), "active"],
          ].sort(),
        );
        expect(listed.excludedNativeIds?.toSorted()).toEqual([
          nativeId(5),
          nativeId(6),
          nativeId(8),
          nativeId(9),
          nativeId(10),
          nativeId(11),
        ]);
        expect(listed.sessions.find((session) => session.nativeId === nativeId(4))).toMatchObject({
          catalogId: desktopId(4),
          aliases: [nativeId(5), nativeId(6)],
          title: "Desktop 4",
        });
        expect(
          listed.sessions.find((session) => session.catalogId === `local_${nativeId(8)}`),
        ).toMatchObject({ nativeId: "", cwd: "", state: "deleted" });
        expect(
          (yield* sessions.read!({ nativeId: nativeId(7), cwd: f.cwd })).map((m) => m.text),
        ).toEqual(["Question 7", "Answer 7"]);
        expect(sessions.watchPaths).toContain(f.configDir);
        expect(sessions.watchPaths).toContain(f.profile);
        for (const path of ["projects/p/a.jsonl", "claude-code-sessions\\a.json", "config.json"]) {
          expect(sessions.isSessionChange({ _tag: "Update", path })).toBe(true);
        }
        expect(sessions.isSessionChange({ _tag: "Update", path: "logs/main.log" })).toBe(false);
        expect(yield* sessions.read!({ nativeId: nativeId(1), cwd: f.cwd })).toEqual([
          { id: userId(1), role: "user", text: "Question 1", createdAt: startedAt },
          { id: assistantId(1), role: "assistant", text: "Answer 1", createdAt: completedAt },
        ]);
        expect((yield* sessions.read!({ nativeId: nativeId(2), cwd: f.cwd }))[0]?.text).toBe(
          "Question 2",
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["without Desktop", "separate account"] as const)(
    "lists interactive CLI sessions %s",
    (mode) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.writeSession(1);
        yield* f.writeSession(2, { entrypoint: "sdk-ts" });
        yield* f.writeSession(3, { sessionKind: "daemon-worker" });
        // A `claude` command run by a Liverary agent inherits Liverary's entrypoint.
        yield* f.writeSession(4, { entrypoint: "liverary" });
        yield* f.writeSession(5, { entrypoint: "t3-code" });
        yield* f.writeDesktop(2);
        let homePath = f.configDir;
        if (mode === "without Desktop") {
          yield* f.fs.remove(f.profile, { recursive: true });
        } else {
          homePath = f.path.join(f.home, "separate-account");
          yield* f.fs.rename(f.configDir, homePath);
        }
        const sessions = yield* f.make(homePath);
        const listed = yield* sessions.list({});
        expect(listed.sessions.map((session) => session.nativeId)).toEqual([nativeId(1)]);
        expect(listed.excludedNativeIds?.toSorted()).toEqual([
          nativeId(2),
          nativeId(3),
          nativeId(4),
          nativeId(5),
        ]);
        expect(yield* sessions.read!({ nativeId: nativeId(2), cwd: f.cwd })).toHaveLength(2);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["multiple organizations", "invalid archive", "missing config", "partial metadata"])(
    "continues sharing confirmed CLI sessions when Desktop has %s",
    (mode) =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.writeSession(1);
        yield* f.writeDesktop(1, { isArchived: true });
        yield* f.writeSession(2, { entrypoint: "cli" });
        yield* f.writeSession(3, { entrypoint: "claude-desktop" });
        yield* f.writeSession(4, { entrypoint: "liverary" });
        yield* f.fs.writeFileString(f.path.join(f.catalogDir, `deleted_${nativeId(5)}`), "");
        if (mode === "multiple organizations") {
          yield* f.fs.makeDirectory(f.path.join(f.path.dirname(f.catalogDir), nativeId(6)));
        } else if (mode === "invalid archive") {
          yield* f.fs.writeFileString(f.path.join(f.catalogDir, "archived-sessions.idx"), "{");
        } else if (mode === "partial metadata") {
          yield* f.writeSession(7, { entrypoint: "cli" });
          yield* f.writeDesktop(1, { isArchived: true, priorCliSessionIds: [nativeId(7)] });
          yield* f.fs.writeFileString(f.path.join(f.catalogDir, `${desktopId(6)}.json`), "{");
        } else {
          yield* f.fs.remove(f.path.join(f.profile, "config.json"));
        }
        const sessions = yield* f.make();
        const listed = yield* sessions.list({});
        expect(listed.sessions.map((session) => [session.nativeId, session.state])).toEqual([
          [nativeId(2), "active"],
        ]);
        expect(listed.excludedNativeIds ?? []).toEqual([]);
        expect(listed.complete).toBe(false);
        expect(listed.warning).toContain("Claude Desktop");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads a compacted conversation back to its first message", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const entry = (n: number, parent: number | null, extra: object = {}) => ({
        type: "user",
        uuid: userId(n),
        parentUuid: parent === null ? null : userId(parent),
        sessionId: nativeId(1),
        cwd: f.cwd,
        timestamp: startedAt,
        isSidechain: false,
        message: { role: "user", content: `Message ${n}` },
        ...extra,
      });
      const boundary = (n: number, last: number, extra: object = {}) =>
        entry(n, null, {
          type: "system",
          subtype: "compact_boundary",
          message: undefined,
          logicalParentUuid: userId(last),
          ...extra,
        });
      const compactSummary = { isCompactSummary: true, isVisibleInTranscriptOnly: true };
      yield* f.fs.writeFileString(
        f.path.join(f.projectDir, `${nativeId(1)}.jsonl`),
        [
          entry(1, null, { entrypoint: "liverary" }),
          entry(2, 1),
          // An abandoned branch stays out of the history.
          entry(3, 1),
          entry(4, 2),
          boundary(5, 4),
          entry(6, 5, compactSummary),
          entry(7, 6),
          // Messages kept verbatim are linked after the summary but stored once.
          entry(8, 7),
          boundary(9, 8, {
            compactMetadata: {
              preservedSegment: {
                headUuid: userId(8),
                anchorUuid: userId(10),
                tailUuid: userId(8),
              },
            },
          }),
          entry(10, 9, compactSummary),
          entry(11, 10),
          // A prompt sent while Claude works is recorded as an attachment naming the prompt's id.
          entry(12, 11, {
            type: "attachment",
            message: undefined,
            entrypoint: "liverary",
            attachment: {
              type: "queued_command",
              commandMode: "prompt",
              prompt: "Message 13",
              source_uuid: userId(13),
            },
          }),
        ]
          .map((message) => encodeJson(message))
          .join("\n") + "\n",
      );
      const sessions = yield* f.make();
      // The transcript is found even when the conversation's folder is no longer the project's.
      const messages = yield* sessions.read!({ nativeId: nativeId(1), cwd: f.home });
      expect(messages.map((message) => message.text)).toEqual(
        [1, 2, 4, 7, 8, 11, 13].map((n) => `Message ${n}`),
      );
      expect(messages.map((message) => message.fromLiverary === true)).toEqual([
        true,
        false,
        false,
        false,
        false,
        false,
        true,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads only what was added to a transcript, and all of one that was rewritten", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const file = f.path.join(f.projectDir, `${nativeId(1)}.jsonl`);
      const line = (n: number, text = `Message ${n} \u2014 \ud55c\uae00`) =>
        encodeJson({
          type: "user",
          uuid: userId(n),
          parentUuid: n === 1 ? null : userId(n - 1),
          sessionId: nativeId(1),
          cwd: f.cwd,
          timestamp: startedAt,
          isSidechain: false,
          message: { role: "user", content: text },
        });
      const offsets: number[] = [];
      const sessions = yield* f.make().pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...f.fs,
            stream: (path, options) => {
              offsets.push(Number(options?.offset));
              return f.fs.stream(path, options);
            },
          }),
        ),
      );
      const texts = sessions.read!({ nativeId: nativeId(1), cwd: f.cwd }).pipe(
        Effect.map((messages) => messages.map(({ text }) => text.split(" ")[1])),
      );
      const append = (text: string) => f.fs.writeFileString(file, text, { flag: "a" });

      yield* f.fs.writeFileString(file, `${line(1)}\n${line(2)}\n`);
      expect(yield* texts).toEqual(["1", "2"]);
      // A line can be read while Claude is still writing it.
      yield* append(line(3).slice(0, 40));
      expect(yield* texts).toEqual(["1", "2"]);
      yield* append(`${line(3).slice(40)}\n`);
      expect(yield* texts).toEqual(["1", "2", "3"]);
      const bytes = (text: string) => new TextEncoder().encode(text).length;
      const second = bytes(`${line(1)}\n`);
      expect(offsets).toEqual([0, second, second + bytes(`${line(2)}\n`)]);

      yield* f.fs.writeFileString(
        file,
        `${line(1, "Rewritten one")}\n${line(2)}\n${line(3, "Message three longer than before it was")}\n`,
      );
      expect(yield* texts).toEqual(["one", "2", "three"]);
      expect(offsets.at(-1)).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Claude Desktop keeps listing a session after its transcript was cleaned up.
  it.live("reads a deleted transcript as empty but fails on one it cannot open", () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const sessions = yield* f.make();
      expect(yield* sessions.read!({ nativeId: nativeId(1), cwd: f.cwd })).toEqual([]);
      yield* f.fs.makeDirectory(f.path.join(f.projectDir, `${nativeId(1)}.jsonl`));
      const error = yield* Effect.flip(sessions.read!({ nativeId: nativeId(1), cwd: f.cwd }));
      expect(error._tag).toBe("NativeSessionError");
      expect(error.notFound).toBeUndefined();
      expect(sessions.reportsMissing).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "deletes only the selected native transcript and its subagents, preserving desktop metadata",
    () =>
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* f.writeSession(1);
        yield* f.writeSession(2);
        yield* f.writeDesktop(1);
        const subagents = f.path.join(f.projectDir, nativeId(1), "subagents");
        yield* f.fs.makeDirectory(subagents, { recursive: true });
        yield* f.fs.writeFileString(f.path.join(subagents, "agent-test.jsonl"), "{}\n");
        const sessions = yield* f.make();
        expect(sessions.deletionScope).toBe("transcript");
        expect("setArchived" in sessions).toBe(false);
        yield* sessions.delete!({ nativeId: nativeId(1), cwd: f.cwd });
        expect(yield* f.fs.exists(f.path.join(f.projectDir, `${nativeId(1)}.jsonl`))).toBe(false);
        expect(yield* f.fs.exists(subagents)).toBe(false);
        expect(yield* f.fs.exists(f.path.join(f.projectDir, `${nativeId(2)}.jsonl`))).toBe(true);
        expect(yield* f.fs.exists(f.path.join(f.catalogDir, `${desktopId(1)}.json`))).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@liverary/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { isClaudeDesktopSessionRunning, processStartedAtMs } from "./ClaudeDesktopHistory.ts";

const id = "45f90719-d4c4-4dba-8809-f0ffeae3c951";

describe("isClaudeDesktopSessionRunning", () => {
  it.live("matches only a live Claude Desktop process registered for the session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "liverary-claude-live-" });
      const sessions = path.join(configDir, "sessions");
      yield* fs.makeDirectory(sessions);
      const register = (pid: number, entry: object) =>
        fs.writeFileString(
          path.join(sessions, `${pid}.json`),
          JSON.stringify({ pid, sessionId: id, ...entry }),
        );
      const alive = new Set<number>();
      const started = new Map<number, number>();
      const running = isClaudeDesktopSessionRunning(id, configDir, {
        isAlive: (pid) => alive.has(pid),
        startedAtMs: (pid) => Effect.succeed(started.get(pid)),
      });

      // Liverary's own CLI and a Desktop process that already exited leave registrations behind.
      yield* register(10, { entrypoint: "liverary" });
      yield* register(11, { entrypoint: "claude-desktop" });
      yield* fs.writeFileString(path.join(sessions, "12.json"), "{");
      alive.add(10);
      expect(yield* running).toBe(false);

      alive.add(11);
      expect(yield* running).toBe(true);
      expect(
        yield* isClaudeDesktopSessionRunning("not-a-session", configDir, {
          isAlive: () => true,
          startedAtMs: () => Effect.undefined,
        }),
      ).toBe(false);

      // Another program took the exited process's PID.
      yield* register(11, { entrypoint: "claude-desktop", startedAt: 1_000_000 });
      started.set(11, 2_000_000);
      expect(yield* running).toBe(false);
      started.set(11, 999_600);
      expect(yield* running).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads when a process started", () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const started = yield* processStartedAtMs(process.pid, platform);
      const expected = performance.timeOrigin;
      expect(Math.abs((started ?? 0) - expected)).toBeLessThan(5_000);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

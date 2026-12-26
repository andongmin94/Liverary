import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@liverary/contracts/baseSchemas";
import type { ProjectCloneSnapshot } from "@liverary/contracts/projectClone";
import {
  type SourceControlCloneProtocol,
  SourceControlProviderKind,
  SourceControlRepositoryError,
} from "@liverary/contracts/sourceControl";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scheduler from "effect/Scheduler";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";
import { ProjectConflictError } from "./ProjectService.ts";

const projectId = ProjectId.make("project-1");
const startInput = {
  projectId,
  title: "liverary",
  createdAt: "2026-01-01T00:00:00.000Z",
  remoteUrl: "git@github.com:octocat/liverary.git",
  destinationPath: "/workspace/liverary",
};

function makeRepositoryService(
  overrides: Partial<SourceControlRepositoryService.SourceControlRepositoryService["Service"]> = {},
) {
  return Layer.succeed(
    SourceControlRepositoryService.SourceControlRepositoryService,
    SourceControlRepositoryService.SourceControlRepositoryService.of({
      lookupRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      prepareClone: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          cloneUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      cloneRepository: (input) =>
        Effect.succeed({
          cwd: input.destinationPath,
          remoteUrl: input.remoteUrl ?? "",
          repository: null,
        }),
      discardClone: () => Effect.void,
      publishRepository: () => Effect.die("unused in ProjectCloneTracker tests"),
      publishHost: () => Effect.die("unused in ProjectCloneTracker tests"),
      ...overrides,
    }),
  );
}

function makeHarness(options?: {
  readonly prepare?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["prepareClone"];
  readonly clone?: SourceControlRepositoryService.SourceControlRepositoryService["Service"]["cloneRepository"];
}) {
  const created: Array<{ projectId: ProjectId; workspaceRoot: string }> = [];
  const cloned: Array<ProjectId> = [];
  const discarded: Array<string> = [];
  const hooks: ProjectCloneTracker.ProjectCloneHooks = {
    createProject: (input) =>
      Effect.sync(() => {
        created.push({ projectId: input.projectId, workspaceRoot: input.workspaceRoot });
      }),
    onCloned: (input) => Effect.sync(() => void cloned.push(input.projectId)),
  };
  const layer = ProjectCloneTracker.layer.pipe(
    Layer.provide(
      makeRepositoryService({
        ...(options?.prepare === undefined ? {} : { prepareClone: options.prepare }),
        ...(options?.clone === undefined ? {} : { cloneRepository: options.clone }),
        discardClone: (destination) => Effect.sync(() => void discarded.push(destination)),
      }),
    ),
  );
  return { layer, hooks, created, cloned, discarded };
}

const awaitPhase = (
  tracker: ProjectCloneTracker.ProjectCloneTracker["Service"],
  id: ProjectId,
  phase: ProjectCloneSnapshot["phase"],
) =>
  tracker.stream.pipe(
    Stream.map((clones) => clones.find((clone) => clone.projectId === id)),
    Stream.filter((clone): clone is ProjectCloneSnapshot => clone?.phase === phase),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const hangingClone = () => {
  const started = Deferred.makeUnsafe<void>();
  return {
    started,
    clone: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
  };
};

describe("ProjectCloneTracker", () => {
  it.effect("creates the project first and reports the clone through the stream", () => {
    const progressed = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          yield* (
            options?.onProgress?.({ stage: "receiving", percent: 40, detail: "1 MiB" }) ??
            Effect.void
          );
          yield* Deferred.succeed(progressed, undefined);
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const collected = yield* tracker.stream.pipe(
        Stream.takeUntil((clones) => clones[0]?.phase === "done"),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );

      const result = yield* tracker.start(startInput, harness.hooks);
      expect(result.cwd).toBe("/workspace/liverary");
      expect(harness.created).toEqual([{ projectId, workspaceRoot: "/workspace/liverary" }]);

      yield* Deferred.await(progressed);
      const running = yield* tracker.get(projectId);
      expect(running).toMatchObject({ phase: "running", stage: "receiving", percent: 40 });

      yield* Deferred.succeed(release, undefined);
      const lists = yield* Fiber.join(collected);
      const final = lists.at(-1)?.[0];
      expect(final).toMatchObject({ phase: "done", percent: 100 });
      expect(harness.cloned).toEqual([projectId]);

      yield* TestClock.adjust("31 seconds");
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("flags a clone stalled when git goes quiet and clears it when git speaks", () => {
    const release = Deferred.makeUnsafe<void>();
    const resumed = Deferred.makeUnsafe<void>();
    const harness = makeHarness({
      clone: (input, options) =>
        Effect.gen(function* () {
          const report = options?.onProgress ?? (() => Effect.void);
          yield* report({ stage: "receiving", percent: 24, detail: "168.80 MiB | 20.69 MiB/s" });
          yield* Deferred.await(resumed);
          yield* report({ stage: "receiving", percent: 25, detail: "170.00 MiB | 1.00 MiB/s" });
          yield* Deferred.await(release);
          return { cwd: input.destinationPath, remoteUrl: input.remoteUrl ?? "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Effect.yieldNow;
      expect((yield* tracker.get(projectId))?.stalled).toBe(false);

      yield* TestClock.adjust("19 seconds");
      expect((yield* tracker.get(projectId))?.stalled).toBe(false);
      yield* TestClock.adjust("1 second");
      const stalled = yield* tracker.get(projectId);
      expect(stalled).toMatchObject({ stalled: true, percent: 24 });

      yield* Deferred.succeed(resumed, undefined);
      yield* Effect.yieldNow;
      expect(yield* tracker.get(projectId)).toMatchObject({ stalled: false, percent: 25 });

      yield* TestClock.adjust("20 seconds");
      expect((yield* tracker.get(projectId))?.stalled).toBe(true);
      yield* Deferred.succeed(release, undefined);
      expect(yield* awaitPhase(tracker, projectId, "done")).toMatchObject({
        phase: "done",
        stalled: false,
      });
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect.each([false, true])(
    "keeps a failed clone with git's own explanation and retries it (disconnect: %s)",
    (disconnect) => {
      const protocols: Array<SourceControlCloneProtocol | undefined> = [];
      const release = Deferred.makeUnsafe<void>();
      const failed = Deferred.makeUnsafe<void>();
      const done = Deferred.makeUnsafe<void>();
      const interrupted = Deferred.makeUnsafe<void>();
      let retryRequest: Fiber.Fiber<boolean, SourceControlRepositoryError> | undefined;
      const harness = makeHarness({
        clone: (input) =>
          Effect.suspend(() => {
            protocols.push(input.protocol);
            return protocols.length === 1
              ? Effect.fail(
                  new SourceControlRepositoryError({
                    operation: "cloneRepository",
                    provider: SourceControlProviderKind.make("unknown"),
                    detail: "fatal: repository not found",
                  }),
                )
              : Deferred.await(release).pipe(
                  Effect.as({
                    cwd: input.destinationPath,
                    remoteUrl: input.remoteUrl ?? "",
                    repository: null,
                  }),
                );
          }),
      });
      return Effect.gen(function* () {
        const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
        const subscribed = yield* Deferred.make<void>();
        yield* tracker.stream.pipe(
          Stream.runForEach((clones) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(subscribed, undefined);
              const phase = clones.find((clone) => clone.projectId === projectId)?.phase;
              if (phase === "failed") yield* Deferred.succeed(failed, undefined);
              if (phase === "done") yield* Deferred.succeed(done, undefined);
              if (phase === "running" && retryRequest !== undefined) {
                retryRequest.interruptUnsafe();
                yield* Deferred.succeed(interrupted, undefined);
              }
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);
        yield* tracker.start({ ...startInput, protocol: "ssh" }, harness.hooks);
        yield* Deferred.await(failed);
        expect(yield* tracker.get(projectId)).toMatchObject({
          phase: "failed",
          error: "fatal: repository not found",
        });

        if (disconnect) {
          retryRequest = yield* tracker
            .retry(projectId)
            .pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, 8),
              Effect.provideService(Scheduler.PreventSchedulerYield, false),
              Effect.forkChild,
            );
          yield* Deferred.await(interrupted);
          yield* Fiber.await(retryRequest);
          retryRequest = undefined;
        } else {
          expect(yield* tracker.retry(projectId)).toBe(true);
        }
        expect(harness.discarded).toEqual(["/workspace/liverary"]);
        if (disconnect) {
          const phase = (yield* tracker.get(projectId))?.phase;
          const cancelled = yield* tracker.cancel(projectId);
          const retried = yield* tracker.retry(projectId);
          expect({ phase, cancelled, retried }).toEqual({
            phase: "running",
            cancelled: true,
            retried: true,
          });
        }

        yield* Deferred.succeed(release, undefined);
        yield* Deferred.await(done);
        expect((yield* tracker.get(projectId))?.phase).toBe("done");
        if (!disconnect) expect(protocols).toEqual(["ssh", "ssh"]);
      }).pipe(Effect.provide(harness.layer));
    },
  );
  it.effect("clamps a long failure without splitting an emoji", () => {
    const detail = `${"a".repeat(997)}👍🏽b`;
    const harness = makeHarness({
      clone: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail,
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).error).toBe(`${"a".repeat(997)}…`);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("cancel interrupts the clone and removes the partial checkout", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);

      expect(yield* tracker.cancel(projectId)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("cancelled");
      expect(harness.discarded).toEqual(["/workspace/liverary"]);
      expect(yield* tracker.cancel(projectId)).toBe(false);
      expect(yield* tracker.retry(projectId)).toBe(true);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("reports done only after the project settles, and a late cancel keeps it", () => {
    const settling = Deferred.makeUnsafe<void>();
    const settled = Deferred.makeUnsafe<void>();
    const subdirectories: Array<string | null> = [];
    const harness = makeHarness();
    const hooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      onCloned: (input) =>
        Effect.gen(function* () {
          subdirectories.push(input.subdirectory);
          yield* Deferred.succeed(settling, undefined);
          yield* Deferred.await(settled);
        }),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start({ ...startInput, workspaceSubdirectory: "apps/web" }, hooks);
      yield* Deferred.await(settling);
      expect((yield* tracker.get(projectId))?.phase).toBe("running");

      const cancelled = yield* tracker
        .cancel(projectId)
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(settled, undefined);
      expect(subdirectories).toEqual(["apps/web"]);
      expect(yield* Fiber.join(cancelled)).toBe(true);
      expect((yield* tracker.get(projectId))?.phase).toBe("done");
      expect(harness.discarded).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("hands git the credential-bearing URL while snapshots carry the redacted one", () => {
    const cloneUrls: Array<string> = [];
    const harness = makeHarness({
      prepare: (input) =>
        Effect.succeed({
          destinationPath: input.destinationPath,
          remoteUrl: "https://github.com/octocat/liverary.git",
          cloneUrl: "https://user:s3cret@github.com/octocat/liverary.git",
          repository: null,
        }),
      clone: (input) =>
        Effect.sync(() => {
          cloneUrls.push(input.remoteUrl ?? "");
          return { cwd: input.destinationPath, remoteUrl: "", repository: null };
        }),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const result = yield* tracker.start(startInput, harness.hooks);
      yield* awaitPhase(tracker, projectId, "done");
      expect(result.remoteUrl).toBe("https://github.com/octocat/liverary.git");
      expect(cloneUrls).toEqual(["https://user:s3cret@github.com/octocat/liverary.git"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("discard forgets a project's clone when the project is deleted", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      yield* tracker.discard(projectId);
      expect(yield* tracker.get(projectId)).toBeNull();
      expect(harness.discarded).toEqual(["/workspace/liverary"]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("a fresh clone into a failed clone's destination supersedes it", () => {
    let attempts = 0;
    const harness = makeHarness({
      clone: (input) =>
        Effect.suspend(() =>
          ++attempts === 1
            ? Effect.fail(
                new SourceControlRepositoryError({
                  operation: "cloneRepository",
                  provider: SourceControlProviderKind.make("unknown"),
                  detail: "fatal: repository not found",
                }),
              )
            : Effect.succeed({
                cwd: input.destinationPath,
                remoteUrl: input.remoteUrl ?? "",
                repository: null,
              }),
        ),
    });
    // The failed clone's project still owns the destination.
    const conflictingHooks: ProjectCloneTracker.ProjectCloneHooks = {
      ...harness.hooks,
      createProject: (input) =>
        Effect.fail(
          new ProjectConflictError({
            projectId: input.projectId,
            workspaceRoot: input.workspaceRoot,
            conflictingProjectId: projectId,
          }),
        ),
    };
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      expect((yield* awaitPhase(tracker, projectId, "failed")).phase).toBe("failed");

      const second = ProjectId.make("project-2");
      const result = yield* tracker.start({ ...startInput, projectId: second }, conflictingHooks);
      expect(result.projectId).toBe(projectId);
      expect((yield* awaitPhase(tracker, projectId, "done")).phase).toBe("done");
      expect(yield* tracker.get(second)).toBeNull();
      expect(harness.cloned).toEqual([projectId]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a second clone into a destination that is still cloning", () => {
    const hanging = hangingClone();
    const harness = makeHarness({ clone: hanging.clone });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      yield* tracker.start(startInput, harness.hooks);
      yield* Deferred.await(hanging.started);
      const error = yield* Effect.flip(
        tracker.start({ ...startInput, projectId: ProjectId.make("project-2") }, harness.hooks),
      );
      expect(error.message).toContain("already in progress");
      expect((yield* tracker.get(projectId))?.phase).toBe("running");
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("does not create a project when the clone cannot be prepared", () => {
    const harness = makeHarness({
      prepare: () =>
        Effect.fail(
          new SourceControlRepositoryError({
            operation: "cloneRepository",
            provider: SourceControlProviderKind.make("unknown"),
            detail: "Destination path already exists and is not empty.",
          }),
        ),
    });
    return Effect.gen(function* () {
      const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
      const error = yield* Effect.flip(tracker.start(startInput, harness.hooks));
      expect(error.message).toContain("not empty");
      expect(harness.created).toEqual([]);
      expect(yield* tracker.get(projectId)).toBeNull();
    }).pipe(Effect.provide(harness.layer));
  });
});

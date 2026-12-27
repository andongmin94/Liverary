import { ProjectId } from "@liverary/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import {
  beginPullRequestAction,
  pullRequestActionAtom,
  advanceScopedPullRequestRefreshState,
  appendPullRequestRefreshLog,
  EMPTY_PULL_REQUEST_REFRESH_LOG,
  pullRequestRefreshMatchesList,
  pullRequestRefreshMatchesListStats,
  pullRequestRefreshMatchesRef,
  pullRequestRefreshMatchesStack,
  createLinkedPullRequestSummaryAtomFamily,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
} from "./pullRequests.ts";
import * as PullRequestRefreshes from "./pullRequestRefreshes.ts";
import {
  EnvironmentId,
  IssueTrackerKind,
  PullRequestOperationError,
  WS_METHODS,
  type PullRequestRefreshSignal,
} from "@liverary/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createIssueEnvironmentAtoms } from "./issues.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import { executeAtomQuery } from "./runtime.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { PullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";
import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";

const trustedRouting = {
  get: () => Effect.succeed("read-write" as const),
  changes: Stream.empty,
  set: () => Effect.void,
  forget: () => Effect.void,
};

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client: {
      ...client,
      [WS_METHODS.pullRequestsInvalidate]:
        client[WS_METHODS.pullRequestsInvalidate] ?? (() => Effect.void),
    },
    initialConfig: client[WS_METHODS.serverGetConfig]?.({}).pipe(Effect.orDie) ?? Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeTestRuntime = Effect.fn("makeTestRuntime")(function* (
  client: WsRpcProtocolClient,
  localClient?: WsRpcProtocolClient,
  localOrigin = false,
  onAnswer: Parameters<typeof createPullRequestEnvironmentAtoms>[1] = {},
  queryStore: typeof EnvironmentQueryStore.Service = null,
  diffLoader: PullRequestDiffLoader.PullRequestDiffLoader["Service"] = {
    load: () => Effect.die("unused"),
  },
  routingPermissions?: typeof PullRequestRoutingPermissions.Service,
) {
  const originTarget = localOrigin
    ? new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://localhost:3774",
        wsBaseUrl: "ws://localhost:3774",
      })
    : TARGET;
  const connectionState: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: originTarget,
    state: yield* SubscriptionRef.make(connectionState),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const localTarget = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("local-environment"),
    label: "Local environment",
    httpBaseUrl: "http://localhost:3773",
    wsBaseUrl: "ws://localhost:3773",
  });
  const localSupervisor = {
    ...supervisor,
    target: localTarget,
    session: yield* SubscriptionRef.make(Option.some(session(localClient ?? client))),
  };
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map([
        [
          originTarget.environmentId,
          { target: originTarget, profile: Option.none(), enabled: true },
        ],
        ...(localClient === undefined
          ? []
          : [
              [
                localTarget.environmentId,
                { target: localTarget, profile: Option.none(), enabled: true },
              ] as const,
            ]),
      ]),
    ),
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        environmentId === localTarget.environmentId ? localSupervisor : supervisor,
      ),
    runStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    PullRequestRefreshes.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(PullRequestDiffLoader.PullRequestDiffLoader, diffLoader),
          Layer.succeed(EnvironmentQueryStore, queryStore),
          ...(routingPermissions === undefined
            ? []
            : [Layer.succeed(PullRequestRoutingPermissions, routingPermissions)]),
        ),
      ),
    ),
  );
  const atoms = createPullRequestEnvironmentAtoms(runtime, onAnswer);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return { runtime, atoms, registry, environmentRegistry, supervisor, localSupervisor };
});
const actionReference = {
  projectId: ProjectId.make("project-1"),
  host: "github.example.com",
  repository: "acme/web",
  number: 1,
};
const actionReply = {
  ...actionReference,
  provider: "github",
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  headBranch: "feature",
  baseBranch: "main",
  state: "merged" as const,
  isDraft: false,
  updatedAt: "2026-10-27T10:00:00Z",
  observedAt: 200,
};

function actionReplyClient(overrides: Record<string, unknown> = {}) {
  return {
    [WS_METHODS.pullRequestsSubscribeRefreshes]: () => Stream.never,
    [WS_METHODS.pullRequestsRunAction]: () => Effect.succeed(actionReply),
    ...overrides,
  } as unknown as WsRpcProtocolClient;
}
const initialConfigs = Atom.family((_id: EnvironmentId) => Atom.make<unknown>(null));

it("shares pending actions across host and repository casing without blocking other projects", () => {
  const registry = AtomRegistry.make();
  const env = EnvironmentId.make("local");
  const atom = pullRequestActionAtom(env, actionReference);
  const release = beginPullRequestAction(registry, atom, "merge");
  for (const ref of [
    { ...actionReference, host: "GITHUB.EXAMPLE.COM" },
    { ...actionReference, repository: "Acme/Web" },
  ]) {
    const other = pullRequestActionAtom(env, ref);
    expect(registry.get(other)).toBe("merge");
    expect(beginPullRequestAction(registry, other, "close")).toBeNull();
  }
  expect(
    registry.get(
      pullRequestActionAtom(env, { ...actionReference, projectId: ProjectId.make("other") }),
    ),
  ).toBeNull();
  release?.();
  expect(registry.get(atom)).toBeNull();
  registry.dispose();
});
it("filters scoped pull request refresh events, handles reconnect gaps, and survives ring wraparound", () => {
  const p1 = ProjectId.make("project-1");
  const p2 = ProjectId.make("project-2");
  const pr1 = { projectId: p1, host: "github.com", repository: "acme/web", number: 1 };
  const pr1WithoutHost = { projectId: p1, repository: "acme/web", number: 1 };
  const pr2 = { projectId: p1, host: "github.com", repository: "acme/web", number: 2 };
  const otherProjectPr = { projectId: p2, host: "github.com", repository: "acme/api", number: 1 };

  const p2Turn = { revision: 1, scope: { projectId: p2 }, reason: "turn" as const };
  const p2TurnPushed = { revision: 1, scope: { projectId: p2 }, reason: "turn-pushed" as const };
  // Known serving project p1 excludes unrelated p2 turns; hostless refs never fall back across projects.
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1, p1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1WithoutHost)).toBe(false);
  // Hosted refs without a known serving project conservatively match project-scoped turns without host info.
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2Turn, otherProjectPr)).toBe(true);
  // Plain non-push turns skip PR lists; pushed turns refresh only matching lists.
  expect(pullRequestRefreshMatchesList(p2Turn, { projectId: p1 })).toBe(false);
  expect(pullRequestRefreshMatchesList(p2Turn, { projectId: p2 })).toBe(false);
  expect(pullRequestRefreshMatchesList(p2Turn, {})).toBe(false);
  expect(pullRequestRefreshMatchesList(p2TurnPushed, { projectId: p1 })).toBe(false);
  expect(pullRequestRefreshMatchesList(p2TurnPushed, { projectId: p2 })).toBe(true);
  expect(pullRequestRefreshMatchesList(p2TurnPushed, {})).toBe(true);
  expect(pullRequestRefreshMatchesListStats(p2Turn, { refs: [pr1] })).toBe(false);
  expect(pullRequestRefreshMatchesListStats(p2Turn, { refs: [pr1, otherProjectPr] })).toBe(true);

  const pr1Mutation = {
    revision: 2,
    scope: {
      projectId: p1,
      projectIds: [p1],
      repositories: [{ host: "github.com", repository: "acme/web" }],
      reference: pr1,
    },
    reason: "mutation" as const,
  };
  expect(pullRequestRefreshMatchesRef(pr1Mutation, pr1WithoutHost)).toBe(true);
  expect(pullRequestRefreshMatchesRef(pr1Mutation, pr2)).toBe(false);
  expect(pullRequestRefreshMatchesStack(pr1Mutation, pr2)).toBe(true);
  expect(pullRequestRefreshMatchesStack(pr1Mutation, otherProjectPr)).toBe(false);
  expect(pullRequestRefreshMatchesList(pr1Mutation, { projectId: p1 })).toBe(true);
  expect(pullRequestRefreshMatchesList(pr1Mutation, { projectId: p2 })).toBe(false);

  // Two checkouts (p1, p2) sharing github.com/acme/web: both lists refresh on mutation and pushed turn,
  // while an unrelated third project p3 is excluded.
  const p3 = ProjectId.make("project-3");
  const sharedCheckoutMutation = {
    revision: 2,
    scope: {
      projectId: p1,
      projectIds: [p1, p2],
      repositories: [{ host: "github.com", repository: "acme/web" }],
      reference: pr1,
    },
    reason: "mutation" as const,
  };
  expect(pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectId: p2 })).toBe(true);
  expect(pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectIds: [p2, p3] })).toBe(
    true,
  );
  expect(pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectId: p3 })).toBe(false);
  expect(
    pullRequestRefreshMatchesList(sharedCheckoutMutation, { projectId: p2, host: "gitlab.com" }),
  ).toBe(false);

  // Reference-scoped event without repository membership (no projectIds) conservatively refreshes
  // another project's list on the same host so a second checkout cannot go stale.
  const minimalRefMutation = {
    revision: 2,
    scope: { projectId: p1, reference: pr1 },
    reason: "mutation" as const,
  };
  expect(pullRequestRefreshMatchesList(minimalRefMutation, { projectId: p2 })).toBe(true);
  expect(
    pullRequestRefreshMatchesList(minimalRefMutation, { projectId: p2, host: "gitlab.com" }),
  ).toBe(false);

  // Cross-project reference (projectId: p1 naming repo served by p2) matches p2's turn refresh both
  // via scope.repositories and via resolved serving project identity.
  const crossProjectRef = {
    projectId: p1,
    host: "github.com",
    repository: "acme/api",
    number: 7,
  };
  const p2RepoTurn = {
    revision: 3,
    scope: {
      projectId: p2,
      projectIds: [p2],
      repositories: [{ host: "github.com", repository: "acme/api" }],
    },
    reason: "turn" as const,
  };
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, crossProjectRef)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, pr1, p1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2Turn, crossProjectRef, p2)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2Turn, pr1, p1)).toBe(false);

  // Ref and stack readers without a known serving project conservatively match same-host project events,
  // exclude other hosts and hostless refs, and narrow once the serving project is known.
  const externalStackRef = {
    projectId: p1,
    host: "github.com",
    repository: "external/oss",
    number: 9,
  };
  const gitlabP3Turn = {
    revision: 4,
    scope: {
      projectId: p3,
      projectIds: [p3],
      repositories: [{ host: "gitlab.com", repository: "acme/ops" }],
    },
    reason: "turn" as const,
  };
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, externalStackRef)).toBe(true);
  expect(pullRequestRefreshMatchesRef(gitlabP3Turn, externalStackRef)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, externalStackRef, p1)).toBe(false);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, externalStackRef, p2)).toBe(true);
  expect(pullRequestRefreshMatchesRef(p2RepoTurn, pr1WithoutHost)).toBe(false);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, externalStackRef)).toBe(true);
  expect(pullRequestRefreshMatchesStack(gitlabP3Turn, externalStackRef)).toBe(false);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, externalStackRef, p1)).toBe(false);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, externalStackRef, p2)).toBe(true);
  expect(pullRequestRefreshMatchesStack(p2RepoTurn, pr1WithoutHost)).toBe(false);

  // Mounted query ignores >64 unrelated events; quiet reconnect replays do not bump revision.
  let log = EMPTY_PULL_REQUEST_REFRESH_LOG;
  let mountedState = advanceScopedPullRequestRefreshState(undefined, log, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  for (let revision = 1; revision <= 70; revision += 1) {
    log = appendPullRequestRefreshLog(log, {
      revision,
      scope: { projectId: p2 },
      reason: "turn",
    });
    mountedState = advanceScopedPullRequestRefreshState(mountedState, log, (event) =>
      pullRequestRefreshMatchesRef(event, pr1, p1),
    );
  }
  expect(mountedState.matchingRevision).toBe(0);
  expect(log.evictedRevision).toBeGreaterThan(0);

  const replayed = appendPullRequestRefreshLog(log, {
    revision: 70,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(replayed).toBe(log);

  // Idle query whose scannedRevision fell behind evictedRevision safely catches up.
  const idleState = advanceScopedPullRequestRefreshState(
    { scannedRevision: 1, matchingRevision: 0 },
    log,
    (event) => pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(idleState.matchingRevision).toBe(70);

  // Revision gap across a disconnect strips scope to unscoped so missed updates refresh all queries.
  const gapped = appendPullRequestRefreshLog(log, {
    revision: 75,
    scope: { projectId: p2 },
    reason: "turn",
  });
  const afterGap = advanceScopedPullRequestRefreshState(mountedState, gapped, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(afterGap.matchingRevision).toBe(75);

  // Server restart resets sequence to 1 (unscoped once), dedupes quiet reconnect replays of 1,
  // and resumes scoped filtering on consecutive revision 2 without refetching unrelated PRs.
  const restarted = appendPullRequestRefreshLog(gapped, {
    revision: 1,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(restarted.latestRevision).toBe(76);
  const afterRestart = advanceScopedPullRequestRefreshState(afterGap, restarted, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(afterRestart.matchingRevision).toBe(76);

  const replayedAfterRestart = appendPullRequestRefreshLog(restarted, {
    revision: 1,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(replayedAfterRestart).toBe(restarted);

  const nextAfterRestart = appendPullRequestRefreshLog(restarted, {
    revision: 2,
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(nextAfterRestart.latestRevision).toBe(77);
  const afterNext = advanceScopedPullRequestRefreshState(afterRestart, nextAfterRestart, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  expect(afterNext.matchingRevision).toBe(76);

  // Revision gap followed by an unscoped plain turn clears `reason` as well as `scope` so mounted
  // lists catch missed mutations, while a consecutive unscoped plain turn still skips lists.
  let listLog = appendPullRequestRefreshLog(EMPTY_PULL_REQUEST_REFRESH_LOG, {
    revision: 1,
    scope: { projectId: p1 },
    reason: "turn",
  });
  let listState = advanceScopedPullRequestRefreshState(undefined, listLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(listState.matchingRevision).toBe(0);

  listLog = appendPullRequestRefreshLog(listLog, {
    revision: 3,
    reason: "turn",
  });
  listState = advanceScopedPullRequestRefreshState(listState, listLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(listState.matchingRevision).toBe(3);

  listLog = appendPullRequestRefreshLog(listLog, {
    revision: 4,
    reason: "turn",
  });
  listState = advanceScopedPullRequestRefreshState(listState, listLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(listState.matchingRevision).toBe(3);

  // Server restart changes `streamId`: even if the replayed revision looks consecutive (`1 -> 2`
  // plain turn after a missed mutation at new rev 1), treat it as unscoped once, preserve quiet
  // reconnect deduplication within the same `streamId`, and resume scoped filtering on rev 3.
  let genLog = appendPullRequestRefreshLog(EMPTY_PULL_REQUEST_REFRESH_LOG, {
    revision: 1,
    streamId: "stream-a",
    scope: { projectId: p1 },
    reason: "turn",
  });
  expect(
    appendPullRequestRefreshLog(genLog, {
      revision: 1,
      streamId: "stream-a",
      scope: { projectId: p1 },
      reason: "turn",
    }),
  ).toBe(genLog);
  let genListState = advanceScopedPullRequestRefreshState(undefined, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(0);

  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 2,
    streamId: "stream-b",
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(genLog.latestRevision).toBe(2);
  genListState = advanceScopedPullRequestRefreshState(genListState, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(2);

  // Quiet reconnect to the restarted stream replays rev 2 with the same streamId -> deduped.
  expect(
    appendPullRequestRefreshLog(genLog, {
      revision: 2,
      streamId: "stream-b",
      scope: { projectId: p2 },
      reason: "turn",
    }),
  ).toBe(genLog);

  // Next consecutive event on `stream-b` resumes scoped filtering (plain turn skips P1 list).
  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 3,
    streamId: "stream-b",
    scope: { projectId: p2 },
    reason: "turn",
  });
  genListState = advanceScopedPullRequestRefreshState(genListState, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(2);

  // Another restart that happens to land on the exact same revision/scope/reason is NOT deduped.
  genLog = appendPullRequestRefreshLog(genLog, {
    revision: 3,
    streamId: "stream-c",
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(genLog.latestRevision).toBe(4);
  genListState = advanceScopedPullRequestRefreshState(genListState, genLog, (event) =>
    pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(genListState.matchingRevision).toBe(4);

  // First observed signal past revision 1 may have missed earlier scopes: treat it as unscoped
  // once for already-mounted queries, dedupe quiet reconnect replays, and resume scoped filtering.
  let initialGapLog = EMPTY_PULL_REQUEST_REFRESH_LOG;
  let initialGapRefState = advanceScopedPullRequestRefreshState(undefined, initialGapLog, (event) =>
    pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  let initialGapListState = advanceScopedPullRequestRefreshState(
    undefined,
    initialGapLog,
    (event) => pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  initialGapLog = appendPullRequestRefreshLog(initialGapLog, {
    revision: 2,
    streamId: "stream-d",
    scope: { projectId: p2 },
    reason: "turn",
  });
  expect(initialGapLog.latestRevision).toBe(2);
  initialGapRefState = advanceScopedPullRequestRefreshState(
    initialGapRefState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  initialGapListState = advanceScopedPullRequestRefreshState(
    initialGapListState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(initialGapRefState.matchingRevision).toBe(2);
  expect(initialGapListState.matchingRevision).toBe(2);
  expect(
    appendPullRequestRefreshLog(initialGapLog, {
      revision: 2,
      streamId: "stream-d",
      scope: { projectId: p2 },
      reason: "turn",
    }),
  ).toBe(initialGapLog);

  initialGapLog = appendPullRequestRefreshLog(initialGapLog, {
    revision: 3,
    streamId: "stream-d",
    scope: { projectId: p2 },
    reason: "turn",
  });
  initialGapRefState = advanceScopedPullRequestRefreshState(
    initialGapRefState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesRef(event, pr1, p1),
  );
  initialGapListState = advanceScopedPullRequestRefreshState(
    initialGapListState,
    initialGapLog,
    (event) => pullRequestRefreshMatchesList(event, { projectId: p1 }),
  );
  expect(initialGapRefState.matchingRevision).toBe(2);
  expect(initialGapListState.matchingRevision).toBe(2);
});

const makeRefreshStreamDriver = (
  signals: PubSub.PubSub<PullRequestRefreshSignal>,
  registry: AtomRegistry.AtomRegistry,
  refreshesAtom: Atom.Atom<AsyncResult.AsyncResult<number, unknown>>,
) => {
  const awaitRefreshRevision = (expectedRevision: number) =>
    Effect.callback<void>((resume) => {
      if (AsyncResult.getOrElse(registry.get(refreshesAtom), () => 0) >= expectedRevision) {
        resume(Effect.void);
        return;
      }
      const cancel = registry.subscribe(refreshesAtom, (result) => {
        if (AsyncResult.getOrElse(result, () => 0) >= expectedRevision) {
          cancel();
          resume(Effect.void);
        }
      });
      return Effect.sync(cancel);
    });
  const flushRegistry = Effect.callback<void>((resume) => {
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
  });
  const awaitAtomSettled = (atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>) =>
    Effect.callback<void>((resume) => {
      const current = registry.get(atom);
      if (current._tag !== "Initial" && !current.waiting) {
        resume(Effect.void);
        return;
      }
      const cancel = registry.subscribe(atom, (result) => {
        if (result._tag !== "Initial" && !result.waiting) {
          cancel();
          resume(Effect.void);
        }
      });
      return Effect.sync(cancel);
    });
  return (
    signal: PullRequestRefreshSignal,
    expectedRevision: number,
    mountedAtoms: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>>,
  ) =>
    Effect.gen(function* () {
      yield* PubSub.publish(signals, signal);
      yield* awaitRefreshRevision(expectedRevision);
      yield* flushRegistry;
      for (const atom of mountedAtoms) {
        yield* awaitAtomSettled(atom);
      }
    });
};

it.effect(
  "refetches only matching scoped PR queries while preserving legacy unscoped signals",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
        const subscribed = yield* Deferred.make<void>();
        const subscribedInputs: unknown[] = [];
        const counts = {
          detail1: 0,
          detail2: 0,
          activity1: 0,
          listP1: 0,
          listP2: 0,
          listStats: 0,
        };
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const ref1 = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 1,
        };
        const ref2 = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 2,
        };
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsSubscribeRefreshes]: (input: unknown) => {
            subscribedInputs.push(input);
            return Stream.unwrap(
              PubSub.subscribe(signals).pipe(
                Effect.tap(() => Deferred.succeed(subscribed, undefined)),
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            );
          },
          [WS_METHODS.pullRequestsDetail]: (input: { number: number }) =>
            Effect.sync(() => {
              if (input.number === 1) counts.detail1 += 1;
              else counts.detail2 += 1;
              return { ...actionReference, number: input.number, state: "open", observedAt: 100 };
            }),
          [WS_METHODS.pullRequestsActivity]: () =>
            Effect.sync(() => {
              counts.activity1 += 1;
              return {
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
                reactions: [],
              };
            }),
          [WS_METHODS.pullRequestsList]: (input: { projectId?: ProjectId }) =>
            Effect.sync(() => {
              if (input.projectId === p1) counts.listP1 += 1;
              else counts.listP2 += 1;
              return {
                entries: [],
                viewers: {},
                providers: [],
                errors: [],
                truncated: false,
                nextCursors: {},
              };
            }),
          [WS_METHODS.pullRequestsListStats]: () =>
            Effect.sync(() => {
              counts.listStats += 1;
              return { stats: [] };
            }),
        });
        const { atoms, registry } = yield* makeTestRuntime(client);
        const detail1 = atoms.detail({ environmentId: TARGET.environmentId, input: ref1 });
        const detail2 = atoms.detail({ environmentId: TARGET.environmentId, input: ref2 });
        const activity1 = atoms.activity({ environmentId: TARGET.environmentId, input: ref1 });
        const listP1 = atoms.list({
          environmentId: TARGET.environmentId,
          input: { state: "open", projectId: p1 },
        });
        const listP2 = atoms.list({
          environmentId: TARGET.environmentId,
          input: { state: "open", projectId: p2 },
        });
        const listStats = atoms.listStats({
          environmentId: TARGET.environmentId,
          input: { refs: [ref1] },
        });
        const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
          detail1,
          detail2,
          activity1,
          listP1,
          listP2,
          listStats,
        ];
        for (const atom of mounted) {
          registry.mount(atom);
          yield* Effect.promise(() => executeAtomQuery(registry, atom));
        }
        yield* Deferred.await(subscribed);
        const publishRefresh = makeRefreshStreamDriver(
          signals,
          registry,
          atoms.refreshes({ environmentId: TARGET.environmentId, input: {} }),
        );
        expect(subscribedInputs).toEqual([{ scoped: true }]);
        expect(counts).toEqual({
          detail1: 1,
          detail2: 1,
          activity1: 1,
          listP1: 1,
          listP2: 1,
          listStats: 1,
        });

        // Plain non-push turn on project-1 refreshes project-1 detail/activity/listStats, skipping both PR lists.
        yield* publishRefresh(
          { revision: 1, scope: { projectId: p1 }, reason: "turn" },
          1,
          mounted,
        );
        expect(counts).toEqual({
          detail1: 2,
          detail2: 2,
          activity1: 2,
          listP1: 1,
          listP2: 1,
          listStats: 2,
        });

        // Pushed turn on project-2 refreshes only project-2's list.
        yield* publishRefresh(
          {
            revision: 2,
            scope: { projectId: p2 },
            reason: "turn-pushed",
          },
          2,
          mounted,
        );
        expect(counts).toEqual({
          detail1: 2,
          detail2: 2,
          activity1: 2,
          listP1: 1,
          listP2: 2,
          listStats: 2,
        });

        // Single-PR mutation refreshes PR #1's detail, activity, stats, and project-1's list, not PR #2 or unrelated project-2.
        yield* publishRefresh(
          {
            revision: 3,
            scope: {
              projectId: p1,
              projectIds: [p1],
              repositories: [{ host: "github.example.com", repository: "acme/web" }],
              reference: ref1,
            },
            reason: "mutation",
          },
          3,
          mounted,
        );
        expect(counts).toEqual({
          detail1: 3,
          detail2: 2,
          activity1: 3,
          listP1: 2,
          listP2: 2,
          listStats: 3,
        });

        // Legacy bare number revision refreshes every mounted PR query.
        yield* publishRefresh(4, 4, mounted);
        expect(counts).toEqual({
          detail1: 4,
          detail2: 3,
          activity1: 4,
          listP1: 3,
          listP2: 3,
          listStats: 4,
        });
      }),
    ),
);

it.effect(
  "refreshes sibling checkout PR lists and cross-project references routed to another serving project",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
        const subscribed = yield* Deferred.make<void>();
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const counts = {
          listP1: 0,
          listP2: 0,
          listP3: 0,
          crossDetail: 0,
          crossActivity: 0,
        };
        // Reference requested through p1 but served by p3 (e.g. cross-repo link or public host fallback).
        const crossRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };
        const sharedRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "acme/web",
          number: 1,
        };
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsSubscribeRefreshes]: () =>
            Stream.unwrap(
              PubSub.subscribe(signals).pipe(
                Effect.tap(() => Deferred.succeed(subscribed, undefined)),
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            ),
          [WS_METHODS.pullRequestsList]: (input: { projectId?: ProjectId }) =>
            Effect.sync(() => {
              if (input.projectId === p1) counts.listP1 += 1;
              else if (input.projectId === p2) counts.listP2 += 1;
              else counts.listP3 += 1;
              return {
                entries: [],
                viewers: {},
                providers: [],
                errors: [],
                truncated: false,
                nextCursors: {},
              };
            }),
          [WS_METHODS.pullRequestsDetail]: () =>
            Effect.sync(() => {
              counts.crossDetail += 1;
              // Server resolved canonical serving project as p3 even though input.projectId was p1.
              return {
                ...actionReference,
                projectId: p3,
                repository: crossRef.repository,
                number: crossRef.number,
                state: "open",
                observedAt: 100,
              };
            }),
          [WS_METHODS.pullRequestsActivity]: () =>
            Effect.sync(() => {
              counts.crossActivity += 1;
              return {
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
                reactions: [],
              };
            }),
        });
        const { atoms, registry } = yield* makeTestRuntime(client);
        const listP1 = atoms.list({
          environmentId: TARGET.environmentId,
          input: { state: "open", projectId: p1 },
        });
        const listP2 = atoms.list({
          environmentId: TARGET.environmentId,
          input: { state: "open", projectId: p2 },
        });
        const listP3 = atoms.list({
          environmentId: TARGET.environmentId,
          input: { state: "open", projectId: p3 },
        });
        const crossDetail = atoms.detail({
          environmentId: TARGET.environmentId,
          input: crossRef,
        });
        const crossActivity = atoms.activity({
          environmentId: TARGET.environmentId,
          input: crossRef,
        });
        const mounted: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
          listP1,
          listP2,
          listP3,
          crossDetail,
          crossActivity,
        ];
        for (const atom of mounted) {
          registry.mount(atom);
          yield* Effect.promise(() => executeAtomQuery(registry, atom));
        }
        yield* Deferred.await(subscribed);
        const publishRefresh = makeRefreshStreamDriver(
          signals,
          registry,
          atoms.refreshes({ environmentId: TARGET.environmentId, input: {} }),
        );
        expect(counts).toEqual({
          listP1: 1,
          listP2: 1,
          listP3: 1,
          crossDetail: 1,
          crossActivity: 1,
        });

        // Mutation through p1 on shared repo acme/web refreshes BOTH p1 and sibling checkout p2, not p3.
        yield* publishRefresh(
          {
            revision: 1,
            scope: {
              projectId: p1,
              projectIds: [p1, p2],
              repositories: [{ host: "github.example.com", repository: "acme/web" }],
              reference: sharedRef,
            },
            reason: "mutation",
          },
          1,
          mounted,
        );
        expect(counts).toEqual({
          listP1: 2,
          listP2: 2,
          listP3: 1,
          crossDetail: 1,
          crossActivity: 1,
        });

        // Turn refresh on serving project p3 refreshes both detail and activity for crossRef (stored under p1).
        yield* publishRefresh(
          {
            revision: 2,
            scope: {
              projectId: p3,
              projectIds: [p3],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          2,
          mounted,
        );
        expect(counts).toEqual({
          listP1: 2,
          listP2: 2,
          listP3: 1,
          crossDetail: 2,
          crossActivity: 2,
        });
      }),
    ),
);

it.effect(
  "refreshes standalone cross-project stack readers before detail answers and narrows once serving project is known",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
        const subscribed = yield* Deferred.make<void>();
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const p4 = ProjectId.make("project-4");
        const crossRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };
        let stackReads = 0;
        let detailReads = 0;
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsSubscribeRefreshes]: () =>
            Stream.unwrap(
              PubSub.subscribe(signals).pipe(
                Effect.tap(() => Deferred.succeed(subscribed, undefined)),
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            ),
          [WS_METHODS.pullRequestsStack]: () =>
            Effect.sync(() => {
              stackReads += 1;
              return null;
            }),
          [WS_METHODS.pullRequestsDetail]: () =>
            Effect.sync(() => {
              detailReads += 1;
              return {
                ...actionReference,
                projectId: p2,
                repository: crossRef.repository,
                number: crossRef.number,
                state: "open",
                observedAt: 100,
              };
            }),
        });
        const { atoms, registry, runtime } = yield* makeTestRuntime(client);
        const stacks = createPullRequestStackAtomFamily(runtime, atoms.refreshes);
        const stackAtom = stacks({ environmentId: TARGET.environmentId, input: crossRef });
        const unmountStack = registry.mount(stackAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountStack));
        yield* Effect.promise(() => executeAtomQuery(registry, stackAtom));
        yield* Deferred.await(subscribed);
        const publishRefresh = makeRefreshStreamDriver(
          signals,
          registry,
          atoms.refreshes({ environmentId: TARGET.environmentId, input: {} }),
        );
        expect(stackReads).toBe(1);

        // Before detail answers, a same-host project turn (p2) refreshes the stack reader.
        yield* publishRefresh(
          {
            revision: 1,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          1,
          [stackAtom],
        );
        expect(stackReads).toBe(2);

        // A different-host project turn (p4 on gitlab) is excluded even before detail answers.
        yield* publishRefresh(
          {
            revision: 2,
            scope: {
              projectId: p4,
              projectIds: [p4],
              repositories: [{ host: "gitlab.example.com", repository: "acme/ops" }],
            },
            reason: "turn",
          },
          2,
          [stackAtom],
        );
        expect(stackReads).toBe(2);

        // Once detail answers with serving project p2, unrelated same-host p3 is excluded while p2 still matches.
        const detailAtom = atoms.detail({ environmentId: TARGET.environmentId, input: crossRef });
        const unmountDetail = registry.mount(detailAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountDetail));
        yield* Effect.promise(() => executeAtomQuery(registry, detailAtom));
        expect(detailReads).toBe(1);

        yield* publishRefresh(
          {
            revision: 3,
            scope: {
              projectId: p3,
              projectIds: [p3],
              repositories: [{ host: "github.example.com", repository: "acme/other" }],
            },
            reason: "turn",
          },
          3,
          [stackAtom, detailAtom],
        );
        expect(stackReads).toBe(2);

        yield* publishRefresh(
          {
            revision: 4,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          4,
          [stackAtom, detailAtom],
        );
        expect(stackReads).toBe(3);
        expect(detailReads).toBe(2);
      }),
    ),
);

it.effect(
  "refreshes standalone preview and activity readers on same-host turns before serving project is known and narrows once preview answers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
        const subscribed = yield* Deferred.make<void>();
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const p4 = ProjectId.make("project-4");
        const crossRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };
        let activityReads = 0;
        let previewCardReads = 0;
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsSubscribeRefreshes]: () =>
            Stream.unwrap(
              PubSub.subscribe(signals).pipe(
                Effect.tap(() => Deferred.succeed(subscribed, undefined)),
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            ),
          [WS_METHODS.pullRequestsActivity]: () =>
            Effect.sync(() => {
              activityReads += 1;
              return {
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
                reactions: [],
              };
            }),
          [WS_METHODS.pullRequestsPreview]: () =>
            Effect.sync(() => {
              previewCardReads += 1;
              // Server served the cross-project preview through same-host checkout p2.
              return {
                projectId: p2,
                repository: crossRef.repository,
                number: crossRef.number,
                title: "External OSS PR",
                url: "https://github.example.com/external/oss/pull/9",
                author: null,
                state: "open",
                isDraft: false,
                createdAt: "2026-10-27T08:00:00Z",
                updatedAt: "2026-10-27T08:00:00Z",
                observedAt: 100,
              };
            }),
        });
        const { atoms, registry } = yield* makeTestRuntime(client);
        const activityAtom = atoms.activity({
          environmentId: TARGET.environmentId,
          input: crossRef,
        });
        const unmountActivity = registry.mount(activityAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountActivity));
        yield* Effect.promise(() => executeAtomQuery(registry, activityAtom));
        yield* Deferred.await(subscribed);
        const publishRefresh = makeRefreshStreamDriver(
          signals,
          registry,
          atoms.refreshes({ environmentId: TARGET.environmentId, input: {} }),
        );
        expect(activityReads).toBe(1);

        // Before preview answers, a same-host turn (p2) refreshes standalone activity.
        yield* publishRefresh(
          {
            revision: 1,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          1,
          [activityAtom],
        );
        expect(activityReads).toBe(2);

        // A different-host turn (p4 on gitlab) is ignored even when serving project is unknown.
        yield* publishRefresh(
          {
            revision: 2,
            scope: {
              projectId: p4,
              projectIds: [p4],
              repositories: [{ host: "gitlab.example.com", repository: "acme/ops" }],
            },
            reason: "turn",
          },
          2,
          [activityAtom],
        );
        expect(activityReads).toBe(2);

        // Once previewCard answers with serving project p2, unrelated same-host p3 is ignored while p2 refreshes both.
        const previewCardAtom = atoms.previewCard({
          environmentId: TARGET.environmentId,
          input: crossRef,
        });
        const unmountPreview = registry.mount(previewCardAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountPreview));
        yield* Effect.promise(() => executeAtomQuery(registry, previewCardAtom));
        expect(previewCardReads).toBe(1);

        yield* publishRefresh(
          {
            revision: 3,
            scope: {
              projectId: p3,
              projectIds: [p3],
              repositories: [{ host: "github.example.com", repository: "acme/other" }],
            },
            reason: "turn",
          },
          3,
          [activityAtom, previewCardAtom],
        );
        expect(activityReads).toBe(2);
        expect(previewCardReads).toBe(1);

        yield* publishRefresh(
          {
            revision: 4,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          4,
          [activityAtom, previewCardAtom],
        );
        expect(activityReads).toBe(3);
        expect(previewCardReads).toBe(2);
      }),
    ),
);

it.effect(
  "keeps cross-project linked summaries refreshable after alternate-routed rewrites and narrows on origin fallback",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const signals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
        const subscribed = yield* Deferred.make<void>();
        const p1 = ProjectId.make("project-1");
        const p2 = ProjectId.make("project-2");
        const p3 = ProjectId.make("project-3");
        const p4 = ProjectId.make("project-4");
        const crossRef = {
          projectId: p1,
          host: "github.example.com",
          repository: "external/oss",
          number: 9,
        };
        let alternateAvailable = true;
        let alternateReads = 0;
        let originReads = 0;
        const originClient = actionReplyClient({
          [WS_METHODS.pullRequestsSubscribeRefreshes]: () =>
            Stream.unwrap(
              PubSub.subscribe(signals).pipe(
                Effect.tap(() => Deferred.succeed(subscribed, undefined)),
                Effect.map((subscription) => Stream.fromSubscription(subscription)),
              ),
            ),
          [WS_METHODS.pullRequestsRouting]: () =>
            Effect.succeed({
              host: "github.example.com",
              provider: "github",
              viewer: "maria",
              accountId: "123",
              projectTitle: "Origin checkout P2",
              workspaceRoot: "/srv/p2",
            }),
          [WS_METHODS.pullRequestsSummary]: () =>
            Effect.sync(() => {
              originReads += 1;
              // Origin serves the cross-project PR through same-host checkout p2.
              return {
                ...actionReference,
                projectId: p2,
                repository: crossRef.repository,
                number: crossRef.number,
                state: "open",
                observedAt: 200 + originReads,
              };
            }),
          [WS_METHODS.pullRequestsReportState]: () => Effect.void,
        });
        const localClient = actionReplyClient({
          [WS_METHODS.pullRequestsRoutingIdentity]: () =>
            Effect.succeed({
              host: "github.example.com",
              provider: "github",
              viewer: "maria",
              accountId: "123",
            }),
          [WS_METHODS.pullRequestsSummary]: () =>
            alternateAvailable
              ? Effect.sync(() => {
                  alternateReads += 1;
                  return {
                    ...actionReference,
                    projectId: ProjectId.make("local-project"),
                    repository: crossRef.repository,
                    number: crossRef.number,
                    state: "open",
                    observedAt: 100 + alternateReads,
                  };
                })
              : Effect.fail(
                  new PullRequestOperationError({
                    operation: "summary",
                    detail: "alternate unavailable",
                  }),
                ),
        });
        const { atoms, registry, runtime } = yield* makeTestRuntime(
          originClient,
          localClient,
          false,
          {},
          null,
          undefined,
          trustedRouting,
        );
        const linkedSummaries = createLinkedPullRequestSummaryAtomFamily(runtime, atoms.refreshes);
        const summaryAtom = linkedSummaries({
          environmentId: TARGET.environmentId,
          input: crossRef,
        });
        const unmountSummary = registry.mount(summaryAtom);
        yield* Effect.addFinalizer(() => Effect.sync(unmountSummary));
        const routedSummary = yield* Effect.promise(() => executeAtomQuery(registry, summaryAtom));
        expect(routedSummary._tag).toBe("Success");
        if (routedSummary._tag === "Success") {
          expect(routedSummary.value.projectId).toBe(p1);
        }
        yield* Deferred.await(subscribed);
        const publishRefresh = makeRefreshStreamDriver(
          signals,
          registry,
          atoms.refreshes({ environmentId: TARGET.environmentId, input: {} }),
        );
        expect(alternateReads).toBe(1);
        expect(originReads).toBe(0);

        // Alternate-routed reply was rewritten to presentation projectId p1, so origin's serving
        // project stays unknown and a turn refresh from same-host checkout p2 (different repo) refreshes it.
        yield* publishRefresh(
          {
            revision: 1,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          1,
          [summaryAtom],
        );
        expect(alternateReads).toBe(2);
        expect(originReads).toBe(0);

        // Different-host turns stay excluded even while origin's serving project is unknown.
        yield* publishRefresh(
          {
            revision: 2,
            scope: {
              projectId: p4,
              projectIds: [p4],
              repositories: [{ host: "gitlab.example.com", repository: "acme/ops" }],
            },
            reason: "turn",
          },
          2,
          [summaryAtom],
        );
        expect(alternateReads).toBe(2);
        expect(originReads).toBe(0);

        // When the alternate fails and origin answers via fallback checkout p2, origin's true
        // serving project p2 is recorded (not overwritten with p1).
        alternateAvailable = false;
        yield* publishRefresh(
          {
            revision: 3,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          3,
          [summaryAtom],
        );
        expect(originReads).toBe(1);
        const fallbackResult = registry.get(summaryAtom);
        expect(fallbackResult._tag).toBe("Success");
        if (fallbackResult._tag === "Success") {
          expect(fallbackResult.value.projectId).toBe(p2);
        }

        // Now unrelated same-host p3 is excluded while serving project p2 still refreshes.
        yield* publishRefresh(
          {
            revision: 4,
            scope: {
              projectId: p3,
              projectIds: [p3],
              repositories: [{ host: "github.example.com", repository: "acme/other" }],
            },
            reason: "turn",
          },
          4,
          [summaryAtom],
        );
        expect(originReads).toBe(1);

        yield* publishRefresh(
          {
            revision: 5,
            scope: {
              projectId: p2,
              projectIds: [p2],
              repositories: [{ host: "github.example.com", repository: "acme/api" }],
            },
            reason: "turn",
          },
          5,
          [summaryAtom],
        );
        expect(originReads).toBe(2);
      }),
    ),
);

it.effect(
  "shares one linked-thread refresh stream across pull request and issue atoms and skips identical emissions",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        let refreshSubscriptions = 0;
        const prReads = yield* Queue.unbounded<void>();
        const issueReads = yield* Queue.unbounded<void>();
        const linkSignals = yield* Queue.unbounded<number>();
        const linkSignalsConsumed = yield* Queue.unbounded<number>();
        const prSignals = yield* PubSub.unbounded<PullRequestRefreshSignal>();
        const client = {
          [WS_METHODS.serverGetConfig]: () =>
            Effect.succeed({
              environment: { capabilities: { linkedThreadRefreshes: true } },
            }),
          [WS_METHODS.pullRequestsSubscribeRefreshes]: () => Stream.fromPubSub(prSignals),
          [WS_METHODS.pullRequestsSubscribeLinkedThreadRefreshes]: () => {
            refreshSubscriptions += 1;
            return Stream.fromQueue(linkSignals).pipe(
              Stream.rechunk(1),
              Stream.tap((value) => Queue.offer(linkSignalsConsumed, value)),
            );
          },
          [WS_METHODS.pullRequestsLinkedThreads]: () =>
            Effect.sync(() => {
              Queue.offerUnsafe(prReads, undefined);
              return { threads: [] };
            }),
          [WS_METHODS.issuesLinkedThreads]: () =>
            Effect.sync(() => {
              Queue.offerUnsafe(issueReads, undefined);
              return { threads: [] };
            }),
        } as unknown as WsRpcProtocolClient;
        const { runtime, registry, supervisor } = yield* makeTestRuntime(client);
        registry.set(initialConfigs(TARGET.environmentId), {
          environment: { capabilities: { linkedThreadRefreshes: true } },
        });
        const pullRequests = createPullRequestEnvironmentAtoms(runtime);
        const issues = createIssueEnvironmentAtoms(runtime);
        const prLinkedAtom = pullRequests.linkedThreads({
          environmentId: TARGET.environmentId,
          input: actionReference,
        });
        const issueLinkedAtom = issues.linkedThreads({
          environmentId: TARGET.environmentId,
          input: {
            tracker: IssueTrackerKind.make("github"),
            host: "github.com",
            scope: "acme/web",
            key: "42",
          },
        });
        const unsubPr = registry.mount(prLinkedAtom);
        const unsubIssue = registry.mount(issueLinkedAtom);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubPr();
            unsubIssue();
          }),
        );

        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        expect(refreshSubscriptions).toBe(1);

        yield* Queue.offer(linkSignals, 1);
        expect(yield* Queue.take(linkSignalsConsumed)).toBe(1);
        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        expect(refreshSubscriptions).toBe(1);

        // Replacing config with the same capability and re-emitting revision 1 within the same session must not refetch either query.
        registry.set(initialConfigs(TARGET.environmentId), {
          environment: { capabilities: { linkedThreadRefreshes: true } },
        });
        yield* Queue.offer(linkSignals, 1);
        expect(yield* Queue.take(linkSignalsConsumed)).toBe(1);
        yield* Effect.yieldNow;
        expect(yield* Queue.size(prReads)).toBe(0);
        expect(yield* Queue.size(issueReads)).toBe(0);

        // A replacement session (e.g. after server restart) that emits revision 1 must refresh both queries.
        yield* SubscriptionRef.set(supervisor.session, Option.some(session(client)));
        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        expect(refreshSubscriptions).toBe(2);

        yield* Queue.offer(linkSignals, 1);
        expect(yield* Queue.take(linkSignalsConsumed)).toBe(1);
        yield* Queue.take(prReads);
        yield* Queue.take(issueReads);
        expect(yield* Queue.size(prReads)).toBe(0);
        expect(yield* Queue.size(issueReads)).toBe(0);
        expect(refreshSubscriptions).toBe(2);

        const publishRefresh = makeRefreshStreamDriver(
          prSignals,
          registry,
          pullRequests.refreshes({ environmentId: TARGET.environmentId, input: {} }),
        );
        const mounted = [prLinkedAtom, issueLinkedAtom];
        // Another PR's update leaves this PR's linked threads and the issue view alone.
        yield* publishRefresh(
          {
            revision: 1,
            scope: {
              projectId: actionReference.projectId,
              reference: { ...actionReference, number: 2 },
            },
            reason: "mutation",
          },
          1,
          mounted,
        );
        expect(yield* Queue.size(prReads)).toBe(0);
        expect(yield* Queue.size(issueReads)).toBe(0);

        // This PR's own update refetches only its linked threads.
        yield* publishRefresh(
          {
            revision: 2,
            scope: { projectId: actionReference.projectId, reference: actionReference },
            reason: "mutation",
          },
          2,
          mounted,
        );
        yield* Queue.take(prReads);
        expect(yield* Queue.size(prReads)).toBe(0);
        expect(yield* Queue.size(issueReads)).toBe(0);
      }),
    ),
);

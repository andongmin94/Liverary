import { findProjectOnChangeRequestHost } from "@liverary/client-runtime/change-request-links";
import { type MergedPullRequestList } from "@liverary/client-runtime/pull-request-list-merge";
import type { EnvironmentProject } from "@liverary/client-runtime/state/shell";
import { scopeProjectRef } from "@liverary/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@liverary/client-runtime/source-control-clients";
import {
  applyPullRequestSummaryEdits,
  acceptsObservedMergeability,
  comparePullRequestSummaries,
  createLinkedPullRequestSummaryAtomFamily,
  newestPullRequestSummary,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  pullRequestPendingEditsFor,
  type PullRequestPendingEdit,
} from "@liverary/client-runtime/state/pull-requests";

export { newestPullRequestSummary };
import type { EnvironmentId, ProjectId } from "@liverary/contracts/baseSchemas";
import type { RepositoryIdentity } from "@liverary/contracts/environment";
import {
  type PullRequestChecksState,
  type PullRequestFilesViewedResult,
  type PullRequestListInput,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestRef,
  type PullRequestSummary,
} from "@liverary/contracts/pullRequest";
import type { ThreadPullRequestLink } from "@liverary/contracts/threadPullRequest";
import {
  resolveThreadPullRequestBadge,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@liverary/client-runtime/thread-pull-requests";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { UNDATED_PULL_REQUEST_UPDATED_AT } from "../components/pullRequest/pullRequestRow.logic";
import {
  readPullRequestDetailSnapshot,
  rememberPullRequestListAnswer,
  restorePullRequestList,
  snapshotStorage,
  writePullRequestDetailSnapshot,
} from "./pullRequestSnapshots";
import { pullRequestChecksState } from "../components/pullRequest/pullRequestPresentation";
import { useGuideRunStore } from "../components/pullRequest/guide/guideRunStore";
import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";

export interface ObservedPullRequestSummary {
  readonly summary: PullRequestSummary;
  /** Client arrival time, the only ordering older servers leave us for same-dated snapshots. */
  readonly observedAt: number;
}

/** A stored snapshot carries no edit, so a shared summary dated the same wins over it. */
export function newestDisplayedPullRequestSummary(
  detail: PullRequestSummary | null,
  fromSnapshot: boolean,
  shared: PullRequestSummary | null,
  reference: PullRequestRef,
  edits: ReadonlyArray<PullRequestPendingEdit>,
): PullRequestSummary | null {
  // With no shared summary the snapshot is all there is, and no answer applied its edits yet.
  return applyPullRequestSummaryEdits(
    reference,
    fromSnapshot
      ? newestPullRequestSummary(detail, shared)
      : newestPullRequestSummary(shared, detail),
    edits,
  );
}

export function pullRequestListEntryToSummary(entry: PullRequestListEntry): PullRequestSummary {
  return {
    provider: entry.provider,
    projectId: entry.projectId,
    repository: entry.repository,
    number: entry.number,
    title: entry.title,
    url: entry.url,
    state: entry.state,
    isDraft: entry.isDraft,
    headBranch: entry.headBranch,
    baseBranch: entry.baseBranch,
    updatedAt: entry.updatedAt,
    ...(entry.observedAt === undefined ? {} : { observedAt: entry.observedAt }),
    author: entry.author,
    ...(entry.reviewDecision === undefined ? {} : { reviewDecision: entry.reviewDecision }),
    ...(entry.checksState === undefined ? {} : { checksState: entry.checksState }),
    mergeability: entry.mergeability,
  };
}

function projectRepositoryIdentity(
  get: <A>(atom: Atom.Atom<A>) => A,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
) {
  return get(environmentProjects.projectAtom(scopeProjectRef(environmentId, reference.projectId)))
    ?.repositoryIdentity;
}

export function pullRequestObservationReference(
  reference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestRef {
  const host = identity?.provider
    ? sourceControlClients.changeRequestHost(identity, identity.provider)
    : null;
  return host === null || reference.host !== undefined ? reference : { ...reference, host };
}

function pullRequestSummaryKey(environmentId: EnvironmentId, reference: PullRequestRef): string {
  return JSON.stringify([
    environmentId,
    reference.projectId,
    reference.host === undefined
      ? [reference.repository.toLowerCase(), reference.number]
      : threadPullRequestKeyOf({ ...reference, host: reference.host }),
  ]);
}

function checkoutObservationKey(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string {
  return pullRequestSummaryKey(
    environmentId,
    pullRequestObservationReference(
      reference,
      projectRepositoryIdentity((atom) => registry.get(atom), environmentId, reference),
    ),
  );
}

export function newestPullRequestObservation(
  current: ObservedPullRequestSummary | null,
  incoming: ObservedPullRequestSummary | null,
): ObservedPullRequestSummary | null {
  if (current === null) return incoming;
  if (incoming === null) return current;
  let order = comparePullRequestSummaries(current.summary, incoming.summary);
  if (
    order === 0 &&
    current.summary.observedAt === undefined &&
    incoming.summary.observedAt === undefined
  ) {
    order = incoming.observedAt - current.observedAt;
  }
  if (!(order > 0)) return current;
  // A sparse summary must not erase known status, or carry old detail stats into a new list read.
  return {
    ...incoming,
    summary: {
      ...incoming.summary,
      isDraft: incoming.summary.isDraft ?? current.summary.isDraft,
      mergeability: incoming.summary.mergeability ?? current.summary.mergeability,
      reviewDecision:
        incoming.summary.reviewDecision === undefined
          ? current.summary.reviewDecision
          : incoming.summary.reviewDecision,
      checksState:
        incoming.summary.checksState === undefined
          ? current.summary.checksState
          : incoming.summary.checksState,
    },
  };
}

export interface ObservedPullRequestChecks {
  readonly checksState: PullRequestChecksState | null;
  /** Server read time, when the server reports one. */
  readonly readAt: number | undefined;
  /** Client arrival time. */
  readonly observedAt: number;
}

/**
 * Checks are reread far more often than the rest of a pull request, so they keep their own
 * freshness: a checks read must not carry old metadata forward, and a list read must not take
 * back newer checks.
 */
export interface PullRequestObservations {
  readonly metadata: ObservedPullRequestSummary | null;
  readonly checks: ObservedPullRequestChecks | null;
}

const noObservations: PullRequestObservations = { metadata: null, checks: null };

const pullRequestObservationsAtom = Atom.family((key: string) =>
  Atom.make<PullRequestObservations>(noObservations).pipe(
    Atom.setIdleTTL(5 * 60_000),
    Atom.withLabel(`web-pull-requests:observations:${key}`),
  ),
);

// Checks poll independently and should not regroup the list.
const observedMetadataAtom = Atom.family((key: string) =>
  Atom.make((get) => get(pullRequestObservationsAtom(key)).metadata?.summary),
);

const observedMergeabilityRows = new WeakMap<
  PullRequestListEntry,
  WeakMap<PullRequestSummary, PullRequestListEntry>
>();

// A detail read can settle a conflict while the page still holds an older list or continuation.
export function withObservedMergeability<Entry extends PullRequestListEntry>(
  get: <A>(atom: Atom.Atom<A>) => A,
  environmentId: EnvironmentId,
  entry: Entry,
): Entry {
  if (entry.state !== "open") return entry;
  const reference = entry.repository.includes("/")
    ? entry
    : pullRequestObservationReference(entry, projectRepositoryIdentity(get, environmentId, entry));
  const summary = get(observedMetadataAtom(pullRequestSummaryKey(environmentId, reference)));
  if (summary?.mergeability === undefined || !acceptsObservedMergeability(entry, summary)) {
    return entry;
  }
  // The same row for the same observation, so list readers can compare rows by identity.
  let bySummary = observedMergeabilityRows.get(entry);
  if (bySummary === undefined) {
    bySummary = new WeakMap();
    observedMergeabilityRows.set(entry, bySummary);
  }
  let row = bySummary.get(summary) as Entry | undefined;
  if (row === undefined) {
    row = { ...entry, mergeability: summary.mergeability };
    bySummary.set(summary, row);
  }
  return row;
}

export function observePullRequestChecks(
  current: PullRequestObservations,
  incoming: ObservedPullRequestChecks,
): PullRequestObservations {
  const previous = current.checks;
  const newer =
    previous === null ||
    (previous.readAt !== undefined && incoming.readAt !== undefined
      ? incoming.readAt >= previous.readAt
      : incoming.observedAt >= previous.observedAt);
  return newer ? { ...current, checks: incoming } : current;
}

export function observePullRequestMetadata(
  current: PullRequestObservations,
  incoming: ObservedPullRequestSummary,
): PullRequestObservations {
  const metadata = newestPullRequestObservation(current.metadata, incoming);
  const next = metadata === current.metadata ? current : { ...current, metadata };
  const { checksState } = incoming.summary;
  return checksState === undefined
    ? next
    : observePullRequestChecks(next, {
        checksState,
        readAt: incoming.summary.observedAt,
        observedAt: incoming.observedAt,
      });
}

const summariesWithChecks = new WeakMap<PullRequestSummary, PullRequestSummary>();

/**
 * One object per metadata and checks state: checks are reread often, and every sidebar row on the
 * pull request re-renders for a new summary.
 */
export function observedPullRequestSummary(
  observations: PullRequestObservations,
): PullRequestSummary | null {
  const { metadata, checks } = observations;
  if (metadata === null) return null;
  if (checks === null) return metadata.summary;
  const cached = summariesWithChecks.get(metadata.summary);
  if (cached?.checksState === checks.checksState) return cached;
  const summary = { ...metadata.summary, checksState: checks.checksState };
  summariesWithChecks.set(metadata.summary, summary);
  return summary;
}

function recordObservation(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  observe: (current: PullRequestObservations) => PullRequestObservations,
): void {
  registry.modify(pullRequestObservationsAtom(key), (previous) => {
    const next = observe(previous);
    return next === previous ? [false, previous] : [true, next];
  });
}

function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  summary: PullRequestSummary,
  observedAt: number,
): void {
  recordObservation(registry, key, (current) =>
    observePullRequestMetadata(current, { summary, observedAt }),
  );
}

export function restoredPullRequestList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestList | null {
  return restorePullRequestList(snapshotStorage(), targets);
}

const filesViewedAnswerListeners = new Map<
  string,
  Set<(answer: PullRequestFilesViewedResult) => void>
>();

function filesViewedAnswerKey({ environmentId, input }: EnvironmentQueryTarget<PullRequestRef>) {
  return JSON.stringify([
    environmentId,
    input.projectId,
    input.host,
    input.expectedAccountId,
    input.allowStale,
    input.repository,
    input.number,
  ]);
}

export function subscribePullRequestFilesViewedAnswers(
  target: EnvironmentQueryTarget<PullRequestRef>,
  onAnswer: (answer: PullRequestFilesViewedResult) => void,
) {
  const key = filesViewedAnswerKey(target);
  let listeners = filesViewedAnswerListeners.get(key);
  if (listeners === undefined) filesViewedAnswerListeners.set(key, (listeners = new Set()));
  listeners.add(onAnswer);
  return () => {
    listeners.delete(onAnswer);
    if (listeners.size === 0) filesViewedAnswerListeners.delete(key);
  };
}

// Answers are stamped on arrival: older servers leave no other ordering for same-dated reads.
export const pullRequestEnvironment = createPullRequestEnvironmentAtoms(connectionAtomRuntime, {
  acceptedEdit: ({ environmentId, input }, edit, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) => {
      const reference = pullRequestObservationReference(
        input,
        projectRepositoryIdentity((atom) => registry.get(atom), environmentId, input),
      );
      const saved = registry.get(
        savedPullRequestSummaryAtom(savedPullRequestKey(environmentId, reference)),
      );
      recordObservation(registry, pullRequestSummaryKey(environmentId, reference), (current) => {
        const summary = applyPullRequestSummaryEdits(
          input,
          newestPullRequestSummary(saved, observedPullRequestSummary(current)),
          [edit],
        );
        return summary === null ? current : { ...current, metadata: { summary, observedAt } };
      });
    }),
  filesViewed: (target, answer) =>
    Effect.sync(() => {
      for (const listener of filesViewedAnswerListeners.get(filesViewedAnswerKey(target)) ?? [])
        listener(answer);
    }),
  list: ({ environmentId, input }, answer, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) => {
      rememberPullRequestListAnswer(snapshotStorage(), { environmentId, input }, answer);
      for (const entry of answer.entries) {
        observePullRequestSummary(
          registry,
          checkoutObservationKey(registry, environmentId, entry),
          pullRequestListEntryToSummary(entry),
          observedAt,
        );
      }
    }),
  detail: ({ environmentId, input }, detail, registry) =>
    Effect.map(Clock.currentTimeMillis, (at) => {
      // Only fresh reads seed the cold-start snapshot; a stale one could replace a newer record.
      if (input.allowStale === false) {
        writePullRequestDetailSnapshot(snapshotStorage(), environmentId, input, detail);
      }
      observePullRequestSummary(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        { ...detail, checksState: pullRequestChecksState(detail.checks) },
        at,
      );
    }),
  checks: ({ environmentId, input }, checks, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) => {
      if (checks === null) return;
      recordObservation(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        (current) =>
          observePullRequestChecks(current, {
            checksState: pullRequestChecksState(checks.checks),
            readAt: checks.observedAt,
            observedAt,
          }),
      );
    }),
  // Covers runs started elsewhere (another client, an agent) as well as this client's own.
  reviewGuide: ({ environmentId, input }, guide) =>
    Effect.map(Clock.currentTimeMillis, (since) => {
      if (guide.run?._tag !== "Running") return;
      useGuideRunStore.getState().watch({
        environmentId,
        reference: input,
        title: null,
        previousGuideAt: guide.guide?.generatedAt ?? null,
        previousFailedAt: null,
        since,
        answeredRunning: true,
      });
    }),
});

export const linkedPullRequestDetailAtom = createLinkedPullRequestSummaryAtomFamily(
  connectionAtomRuntime,
  pullRequestEnvironment.refreshes,
  ({ environmentId, input }, summary, registry) =>
    Effect.map(Clock.currentTimeMillis, (observedAt) =>
      observePullRequestSummary(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        summary,
        observedAt,
      ),
    ),
);

export function threadPullRequestLinkToSummary(
  link: ThreadPullRequestLink,
  projectId: ProjectId,
): PullRequestSummary | null {
  if (link.snapshot === null) return null;
  return {
    ...link.snapshot,
    provider: (
      sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
    ).kind,
    projectId,
    repository: link.repository,
    number: link.number,
    url: link.url,
    // Undated links supply fallback fields and can still establish a final merged state.
    updatedAt: link.snapshot.updatedAt ?? UNDATED_PULL_REQUEST_UPDATED_AT,
  };
}

function savedPullRequestKey(
  environmentId: EnvironmentId,
  reference: Pick<PullRequestRef, "host" | "repository" | "number">,
): string {
  return reference.host === undefined
    ? ""
    : `${environmentId}:${threadPullRequestKeyOf({ ...reference, host: reference.host })}`;
}

interface SavedPullRequestThreadSource {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink> | undefined;
}

export interface SavedPullRequestSummariesState {
  readonly sources: ReadonlyArray<SavedPullRequestThreadSource>;
  readonly summaries: ReadonlyMap<string, PullRequestSummary>;
}

export function deriveSavedPullRequestSummaries(
  threads: ReadonlyArray<SavedPullRequestThreadSource>,
  previous: SavedPullRequestSummariesState | null,
): SavedPullRequestSummariesState {
  if (previous !== null) {
    let matched = 0;
    let unchanged = true;
    for (const thread of threads) {
      if (thread.pullRequests === undefined || thread.pullRequests.length === 0) continue;
      const prior = previous.sources[matched];
      if (
        prior === undefined ||
        prior.environmentId !== thread.environmentId ||
        prior.projectId !== thread.projectId ||
        prior.pullRequests !== thread.pullRequests
      ) {
        unchanged = false;
        break;
      }
      matched += 1;
    }
    if (unchanged && matched === previous.sources.length) {
      return previous;
    }
  }
  const sources: Array<SavedPullRequestThreadSource> = [];
  const summaries = new Map<string, PullRequestSummary>();
  for (const thread of threads) {
    if (thread.pullRequests === undefined || thread.pullRequests.length === 0) continue;
    sources.push({
      environmentId: thread.environmentId,
      projectId: thread.projectId,
      pullRequests: thread.pullRequests,
    });
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      const summary = threadPullRequestLinkToSummary(link, thread.projectId);
      if (summary === null) continue;
      const key = savedPullRequestKey(thread.environmentId, link);
      summaries.set(key, newestPullRequestSummary(summaries.get(key) ?? null, summary) ?? summary);
    }
  }
  return { sources, summaries };
}

const savedPullRequestSummariesAtom = Atom.make((get) =>
  deriveSavedPullRequestSummaries(
    get(environmentThreadShells.threadShellsAtom),
    Option.getOrNull(get.self<SavedPullRequestSummariesState>()),
  ),
);

const savedPullRequestSummaryAtom = Atom.family((key: string) =>
  Atom.make((get) => get(savedPullRequestSummariesAtom).summaries.get(key) ?? null).pipe(
    Atom.withEquality(
      (previous, next) => previous === next || JSON.stringify(previous) === JSON.stringify(next),
    ),
    Atom.setIdleTTL(5 * 60_000),
  ),
);

const emptyHasSavedPullRequestSummaryAtom = Atom.make(false);

const hasSavedPullRequestSummaryAtom = Atom.family((key: string) =>
  Atom.make((get) => get(savedPullRequestSummariesAtom).summaries.has(key)).pipe(
    Atom.setIdleTTL(5 * 60_000),
  ),
);

export function useHasSavedPullRequestSummary(
  environmentId: EnvironmentId | null,
  reference: Pick<PullRequestRef, "host" | "repository" | "number"> | null,
): boolean {
  const key =
    environmentId === null || reference === null
      ? ""
      : savedPullRequestKey(environmentId, reference);
  return useAtomValue(
    key === "" ? emptyHasSavedPullRequestSummaryAtom : hasSavedPullRequestSummaryAtom(key),
  );
}

export function observedPullRequestTitle(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string | null {
  return (
    registry.get(
      pullRequestObservationsAtom(checkoutObservationKey(registry, environmentId, reference)),
    ).metadata?.summary.title ?? null
  );
}

function restoreSharedPullRequestDetail(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  observationReference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestSummary | null {
  const storage = snapshotStorage();
  let detail = readPullRequestDetailSnapshot(storage, environmentId, reference);
  if (!identity?.provider || observationReference.host === undefined) return detail;

  const provider = sourceControlClients.get(identity.provider);
  const hosted = { ...observationReference, host: observationReference.host };
  // A hostless cache entry can predate a change to the checkout's remote, so share only its own.
  const matches = (cached: PullRequestDetail | null): cached is PullRequestDetail => {
    const link =
      cached === null ? undefined : sourceControlClients.parseChangeRequestUrl(cached.url)?.link;
    return link !== undefined && threadPullRequestKeyOf(link) === threadPullRequestKeyOf(hosted);
  };
  if (!matches(detail)) detail = null;
  const [projectHost, ...projectPath] = identity.canonicalKey.split("/");
  if (!projectHost || projectPath.length === 0) return detail;
  const ownKey = threadPullRequestKeyOf({
    host: projectHost,
    repository: projectPath.join("/"),
    number: reference.number,
  });
  if (threadPullRequestKeyOf(hosted) !== ownKey) return detail;

  const checkout = {
    ...reference,
    host: provider.checkoutChangeRequestHost(identity) ?? undefined,
    repository: sourceControlClients.repositorySelector(identity) ?? hosted.repository,
  };
  // Each cache key still uses the original RPC selector.
  for (const alternate of [hosted, checkout]) {
    const cached = readPullRequestDetailSnapshot(storage, environmentId, alternate);
    if (matches(cached) && newestPullRequestSummary(detail, cached) === cached) detail = cached;
  }
  return detail;
}

const emptyPullRequestSummaryAtom = Atom.make(null);

const sharedPullRequestSummaries = Atom.family((key: string) => {
  const [environmentId, reference, restoreDetail] = JSON.parse(key) as [
    EnvironmentId,
    PullRequestRef,
    boolean,
  ];
  return Atom.make((get) => {
    const identity = projectRepositoryIdentity(get, environmentId, reference);
    const observationReference = pullRequestObservationReference(reference, identity);
    const observed = observedPullRequestSummary(
      get(pullRequestObservationsAtom(pullRequestSummaryKey(environmentId, observationReference))),
    );
    const saved = get(
      savedPullRequestSummaryAtom(savedPullRequestKey(environmentId, observationReference)),
    );
    const cached = restoreDetail
      ? restoreSharedPullRequestDetail(environmentId, reference, observationReference, identity)
      : null;
    const remembered = newestPullRequestSummary(saved, cached);
    const summary = newestPullRequestSummary(remembered, observed);
    const withDraft =
      summary !== null && summary.isDraft === undefined && remembered?.isDraft !== undefined
        ? { ...summary, isDraft: remembered.isDraft }
        : summary;
    return applyPullRequestSummaryEdits(
      reference,
      withDraft,
      get(pullRequestPendingEditsFor(environmentId, reference)),
    );
  }).pipe(Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)));
});

/** Reconciles list, detail, checks and linked-summary answers with the thread's saved link. */
export function sharedPullRequestSummaryAtom(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
  restoreDetail = false,
): Atom.Atom<PullRequestSummary | null> {
  if (environmentId === null || reference === null) return emptyPullRequestSummaryAtom;
  const { projectId, host, repository, number } = reference;
  return sharedPullRequestSummaries(
    JSON.stringify([environmentId, { projectId, host, repository, number }, restoreDetail]),
  );
}

export function useSharedPullRequestSummary(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
  options: { readonly restoreDetail?: boolean } = {},
): PullRequestSummary | null {
  return useAtomValue(
    sharedPullRequestSummaryAtom(environmentId, reference, options.restoreDetail),
  );
}
type LinkedPullRequestIdentity = Pick<ThreadPullRequestLink, "host" | "repository" | "number">;

export function linkedThreadPullRequestReference(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  threadProjectId: ProjectId | null,
  { host, repository, number }: LinkedPullRequestIdentity,
): PullRequestRef | null {
  const link = { host, repository, number };
  const candidates = projects.filter((project) => project.environmentId === environmentId);
  const own = candidates.find((candidate) => candidate.id === threadProjectId);
  const ordered =
    own === undefined ? candidates : [own, ...candidates.filter((candidate) => candidate !== own)];
  const projectId = findProjectOnChangeRequestHost(ordered, link)?.id ?? threadProjectId;
  return projectId === null ? null : { projectId, ...link };
}

const linkedThreadPullRequestSummaries = Atom.family((key: string) => {
  const [environmentId, projectId, link] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId | null,
    LinkedPullRequestIdentity,
  ];
  return Atom.make((get) =>
    get(
      sharedPullRequestSummaryAtom(
        environmentId,
        linkedThreadPullRequestReference(
          get(environmentProjects.projectsAtom),
          environmentId,
          projectId,
          link,
        ),
        true,
      ),
    ),
  );
});

function linkedThreadPullRequestSummaryAtom(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: LinkedPullRequestIdentity | null,
) {
  if (environmentId === null || link === null) return emptyPullRequestSummaryAtom;
  const { host, repository, number } = link;
  return linkedThreadPullRequestSummaries(
    JSON.stringify([environmentId, projectId, { host, repository, number }]),
  );
}

export function useLinkedThreadPullRequestSummary(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: LinkedPullRequestIdentity | null,
) {
  return useAtomValue(linkedThreadPullRequestSummaryAtom(environmentId, projectId, link));
}

const emptyThreadPullRequestBadge = Atom.make(null);
const threadPullRequestBadges = Atom.family((key: string) => {
  const [environmentId, projectId, links] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId,
    ReadonlyArray<ThreadPullRequestLink>,
  ];
  return Atom.make((get) =>
    resolveThreadPullRequestBadge(
      links,
      (link) =>
        get(linkedThreadPullRequestSummaryAtom(environmentId, projectId, link)) ?? link.snapshot,
    ),
  ).pipe(Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)));
});

export function useSharedThreadPullRequestBadge(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
) {
  return useAtomValue(
    projectId === undefined || !links?.length
      ? emptyThreadPullRequestBadge
      : threadPullRequestBadges(JSON.stringify([environmentId, projectId, links])),
  );
}

export const pullRequestStackAtom = createPullRequestStackAtomFamily(
  connectionAtomRuntime,
  pullRequestEnvironment.refreshes,
);

export interface EnvironmentQueryTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

export function usePullRequestTurnRefresh(
  environmentId: EnvironmentId,
  reference?: PullRequestRef | undefined,
): number | null {
  const result = useAtomValue(
    reference === undefined
      ? pullRequestEnvironment.refreshes({ environmentId, input: {} })
      : pullRequestEnvironment.refreshesForRef({ environmentId, input: reference }),
  );
  return AsyncResult.getOrElse(result, () => null);
}

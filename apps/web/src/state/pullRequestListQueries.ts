import { useAtomValue } from "@effect/atom-react";
import {
  mergePullRequestLists,
  type MergedPullRequestList,
} from "@liverary/client-runtime/pull-request-list-merge";
import { pullRequestHostAnswer } from "@liverary/client-runtime/state/pull-requests";
import { isAwaitingAnswer } from "@liverary/client-runtime/state/runtime";
import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import {
  type PullRequestListResult,
  PullRequestOperationError,
  PullRequestUnavailableError,
  type PullRequestListInput,
  type PullRequestFilterOptionsInput,
  type PullRequestListStatsInput,
} from "@liverary/contracts/pullRequest";
import { useMessages } from "gt-react";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { EnvironmentPullRequestStat } from "../components/pullRequest/pullRequestList.logic";
import { formatEnvironmentQueryError } from "./query";
import { pullRequestEnvironment, type EnvironmentQueryTarget } from "./pullRequests";

interface EnvironmentQueryError {
  readonly environmentId: EnvironmentId;
  readonly message: string;
  readonly failure: unknown;
}

interface MergedEnvironmentQueryView<Input, A> {
  readonly observations: ReadonlyArray<readonly [EnvironmentId, A, number]>;
  readonly values: ReadonlyArray<readonly [EnvironmentId, A]>;
  readonly error: {
    readonly environmentId: EnvironmentId;
    readonly cause: Cause.Cause<unknown>;
  } | null;
  /** Targets whose latest read failed, even when an earlier answer is still shown. */
  readonly failed: ReadonlyArray<EnvironmentQueryTarget<Input>>;
  readonly isPending: boolean;
  /** A target is reading and has not failed; a retry after a failure is pending but not this. */
  readonly awaitingFirstAnswer: boolean;
}

const failedListObservedAt = new WeakMap<object, number>();
const isUnavailableList = Schema.is(PullRequestUnavailableError);
const isFailedList = Schema.is(PullRequestOperationError);

function observeFailedPullRequestList(
  result: AsyncResult.Failure<PullRequestListResult, unknown>,
): { readonly value: PullRequestListResult; readonly observedAt: number } | undefined {
  if (result.waiting) return undefined;
  const error = Option.getOrNull(Cause.findErrorOption(result.cause));
  if ((!isUnavailableList(error) && !isFailedList(error)) || error.listResult === undefined) {
    return undefined;
  }
  let observedAt = failedListObservedAt.get(result.cause);
  if (observedAt === undefined) {
    observedAt = Date.now();
    failedListObservedAt.set(result.cause, observedAt);
  }
  return { value: error.listResult, observedAt };
}

// Use one derived atom for variable fan-out; unreachable environments must not hide other rows.
function createMergedEnvironmentQuery<Input, A>(
  label: string,
  atomFor: (
    target: EnvironmentQueryTarget<Input>,
  ) => Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
  observeFailure?: (
    result: AsyncResult.Failure<A, unknown>,
  ) => { readonly value: A; readonly observedAt: number } | undefined,
) {
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedEnvironmentQueryView<Input, A> => {
      const targets = JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>;
      const values: Array<readonly [EnvironmentId, A]> = [];
      const observations: Array<readonly [EnvironmentId, A, number]> = [];
      const pendingEnvironments = new Set<EnvironmentId>();
      const failed: Array<EnvironmentQueryTarget<Input>> = [];
      let error: MergedEnvironmentQueryView<Input, A>["error"] = null;
      let isPending = false;
      let awaitingFirstAnswer = false;
      for (const target of targets) {
        const result = get(atomFor(target));
        isPending ||= result.waiting;
        awaitingFirstAnswer ||= isAwaitingAnswer(result);
        if (result.waiting) pendingEnvironments.add(target.environmentId);
        if (result._tag === "Failure" && error === null) {
          error = {
            environmentId: target.environmentId,
            cause: result.cause,
          };
        }
        const value = AsyncResult.getOrElse(result, () => null);
        if (value !== null) values.push([target.environmentId, value]);
        if (result._tag === "Failure") failed.push(target);
        if (result._tag === "Success") {
          observations.push([target.environmentId, result.value, result.timestamp]);
        } else if (result._tag === "Failure") {
          const observation = observeFailure?.(result);
          if (observation !== undefined) {
            observations.push([target.environmentId, observation.value, observation.observedAt]);
          }
        }
      }
      return {
        values,
        error,
        failed,
        isPending,
        awaitingFirstAnswer,
        // Another batch can still find a readable checkout on this environment.
        observations: observations.filter(
          ([environmentId]) => !pendingEnvironments.has(environmentId),
        ),
      };
    }).pipe(Atom.withLabel(`${label}:${key}`)),
  );
  const empty = Atom.make<MergedEnvironmentQueryView<Input, A>>({
    observations: [],
    values: [],
    error: null,
    failed: [],
    isPending: false,
    awaitingFirstAnswer: false,
  }).pipe(Atom.withLabel(`${label}:empty`));
  return function useMergedQuery(targets: ReadonlyArray<EnvironmentQueryTarget<Input>>) {
    const key = JSON.stringify(targets);
    const view = useAtomValue(targets.length === 0 ? empty : family(key));
    const refresh = (override?: ReadonlyArray<EnvironmentQueryTarget<Input>>) => {
      const refreshTargets =
        override ?? (JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>);
      for (const atom of new Set(refreshTargets.map(atomFor))) {
        appAtomRegistry.refresh(atom);
      }
    };
    // Retry reloads only failed environments, so a read still in flight elsewhere is not restarted.
    const retry = () => {
      for (const atom of new Set(
        (JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>).map(atomFor),
      )) {
        const result = appAtomRegistry.get(atom);
        if (result._tag === "Failure" && !result.waiting) appAtomRegistry.refresh(atom);
      }
    };
    const m = useMessages();
    const error =
      view.error === null
        ? null
        : {
            environmentId: view.error.environmentId,
            message: formatEnvironmentQueryError(view.error.cause, m),
            failure: Cause.squash(view.error.cause),
          };
    return { ...view, error, refresh, retry };
  };
}

const usePullRequestHostListsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:host-list",
  (target: EnvironmentQueryTarget<PullRequestListInput>) =>
    pullRequestHostAnswer(pullRequestEnvironment.list(target)),
  observeFailedPullRequestList,
);

const usePullRequestStatsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:list-stats",
  pullRequestEnvironment.listStats,
);

const usePullRequestFilterOptionsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:filter-options",
  pullRequestEnvironment.filterOptions,
);

const usePullRequestTurnRefreshQuery = createMergedEnvironmentQuery(
  "web-pull-requests:turn-refreshes",
  ({ environmentId }: EnvironmentQueryTarget<Readonly<Record<string, never>>>) =>
    pullRequestEnvironment.refreshes({ environmentId, input: {} }),
);

export function usePullRequestTurnRefreshes(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<readonly [EnvironmentId, number]> {
  return usePullRequestTurnRefreshQuery(
    environmentIds.map((environmentId) => ({ environmentId, input: {} })),
  ).values;
}

interface MergedPullRequestListView {
  readonly data: MergedPullRequestList | null;
  readonly error: EnvironmentQueryError | null;
  readonly failed: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>;
  readonly isPending: boolean;
  readonly awaitingFirstAnswer: boolean;
  readonly observations: ReadonlyArray<readonly [EnvironmentId, PullRequestListResult, number]>;
  readonly refresh: (targets?: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>) => void;
  readonly retry: () => void;
}

export function usePullRequestHostList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestListView {
  const query = usePullRequestHostListsQuery(targets);
  const data = mergePullRequestLists(query.values);
  return {
    data,
    error: query.error,
    failed: query.failed,
    isPending: query.isPending,
    awaitingFirstAnswer: query.awaitingFirstAnswer,
    observations: query.observations,
    refresh: query.refresh,
    retry: query.retry,
  };
}

export function usePullRequestListStats(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListStatsInput>>,
): {
  readonly stats: ReadonlyArray<EnvironmentPullRequestStat> | null;
  readonly isPending: boolean;
  readonly refresh: (
    targets?: ReadonlyArray<EnvironmentQueryTarget<PullRequestListStatsInput>>,
  ) => void;
} {
  const query = usePullRequestStatsQuery(targets);
  const stats =
    query.values.length === 0
      ? null
      : query.values.flatMap(([environmentId, result]) =>
          result.stats.map((stat) => ({ ...stat, environmentId })),
        );
  return { stats, isPending: query.isPending, refresh: query.refresh };
}

export function usePullRequestFilterOptions(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestFilterOptionsInput>>,
) {
  const query = usePullRequestFilterOptionsQuery(targets);
  return {
    labels: query.values.flatMap(([, options]) => options.labels),
    authors: query.values.flatMap(([, options]) => options.authors),
    references: query.values.flatMap(([, options]) => options.references),
    error: query.error,
    isPending: query.isPending,
  };
}

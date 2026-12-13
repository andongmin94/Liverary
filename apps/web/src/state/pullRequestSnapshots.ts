import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  type EnvironmentId,
  PullRequestDetail,
  type PullRequestListInput,
  PullRequestListResult,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  mergePullRequestLists,
  type MergedPullRequestList,
} from "../components/pullRequest/pullRequestList.logic";
import type { EnvironmentQueryTarget } from "./pullRequests";

// Reading localStorage throws where the browser blocks storage; that must not break the page.
export function snapshotStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

type SnapshotStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type ListAnswerStorage = SnapshotStorage & Pick<Storage, "key" | "length">;

const decodeSnapshotIndex = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

function snapshotKeys(storage: SnapshotStorage, index: string, prefix: string) {
  const keys = Option.getOrElse(decodeSnapshotIndex(storage.getItem(index)), () => []);
  // Only keys owned by this cache may be evicted, even if its index was corrupted.
  return [...new Set(keys.filter((key) => key.startsWith(prefix)))];
}

const LIST_SCOPE_INDEX_KEY = "t3.pullRequests.listScopes";
const LIST_SCOPE_KEY_PREFIX = "t3.pullRequests.listScope:";
const LEGACY_SNAPSHOT_KEY_PREFIX = "t3.pullRequests.list:";
const LIST_ANSWER_MAX_ENTRIES = 99;
/**
 * A scope holds a page of rows per environment, so only the scopes visited most recently are
 * kept. Eviction drops a whole scope, never one environment's answer, so a restored list is never
 * missing environments that did answer.
 */
const LIST_SCOPE_MAX_KEPT = 8;
const listScopeCodec = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.toCodecJson(PullRequestListResult)),
);
const decodeListScope = Schema.decodeUnknownOption(listScopeCodec);
const encodeListScope = Schema.encodeOption(listScopeCodec);
const sweptStorages = new WeakSet<ListAnswerStorage>();

/**
 * The project assignment is left out: a cold start asks before the project shells load, when
 * every environment is asked for all of its projects, while the answers were remembered after
 * overlapping projects were split between environments. Each environment's answer covers only
 * its assigned projects, so the scope's answers together still cover the whole scope.
 */
const listScopeKey = ({ projectIds: _projectIds, ...scope }: PullRequestListInput) =>
  `${LIST_SCOPE_KEY_PREFIX}${JSON.stringify(scope)}`;

function readListScope(storage: ListAnswerStorage | undefined, key: string) {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {}
  return Option.getOrElse(decodeListScope(raw), (): Record<string, PullRequestListResult> => ({}));
}

/** The single composite snapshot this replaced is never read again. */
function sweepLegacySnapshots(storage: ListAnswerStorage): void {
  if (sweptStorages.has(storage)) return;
  sweptStorages.add(storage);
  const legacy: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(LEGACY_SNAPSHOT_KEY_PREFIX)) legacy.push(key);
  }
  for (const key of legacy) storage.removeItem(key);
}

/**
 * Keeps what a cold start can show before the host answers again. Searches, continuation pages
 * and grown pages are never shown that way, so only first-page reads are kept. Failures and
 * cursors are dropped: they describe the moment of the read, and a restored list must not
 * continue from it.
 */
export function rememberPullRequestListAnswer(
  storage: ListAnswerStorage | undefined,
  target: EnvironmentQueryTarget<PullRequestListInput>,
  answer: PullRequestListResult,
): void {
  const { input } = target;
  if (storage === undefined || input.query !== undefined || input.cursors !== undefined) return;
  if (input.limit !== undefined && input.limit > LIST_ANSWER_MAX_ENTRIES) return;
  const key = listScopeKey(input);
  try {
    sweepLegacySnapshots(storage);
    const scope = readListScope(storage, key);
    // An answer for some projects replaces only their rows. A repository this environment no
    // longer owns stays covered until the environment that took it over answers; the next answer
    // for all of the environment's projects, which every cold start asks for, drops them.
    const assigned = input.projectIds === undefined ? undefined : new Set(input.projectIds);
    const retained =
      assigned === undefined
        ? []
        : (scope[target.environmentId]?.entries ?? []).filter(
            (entry) => !assigned.has(entry.projectId),
          );
    const encoded = encodeListScope({
      ...scope,
      [target.environmentId]: {
        ...answer,
        // The fresh rows come first, so retained rows only fill what is left of the page.
        entries: [...answer.entries, ...retained].slice(0, LIST_ANSWER_MAX_ENTRIES),
        errors: [],
        nextCursors: {},
      },
    });
    if (Option.isNone(encoded)) return;
    const index = snapshotKeys(storage, LIST_SCOPE_INDEX_KEY, LIST_SCOPE_KEY_PREFIX);
    const kept = [key, ...index.filter((held) => held !== key)];
    for (const evicted of kept.slice(LIST_SCOPE_MAX_KEPT)) storage.removeItem(evicted);
    storage.setItem(key, encoded.value);
    storage.setItem(LIST_SCOPE_INDEX_KEY, JSON.stringify(kept.slice(0, LIST_SCOPE_MAX_KEPT)));
  } catch {}
}

/**
 * The kept answers for these reads, merged the way live answers are. An environment without a
 * kept answer is left out rather than failing the restore: one whose projects were all assigned
 * to another environment was never asked, and its pull requests are in that environment's answer.
 */
export function restorePullRequestList(
  storage: ListAnswerStorage | undefined,
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestList | null {
  const scopes = new Map<string, Record<string, PullRequestListResult>>();
  const answers: Array<readonly [EnvironmentId, PullRequestListResult]> = [];
  for (const target of targets) {
    const key = listScopeKey(target.input);
    const scope = scopes.get(key) ?? readListScope(storage, key);
    scopes.set(key, scope);
    const answer = scope[target.environmentId];
    if (answer !== undefined) answers.push([target.environmentId, answer]);
  }
  const merged = mergePullRequestLists(answers);
  if (merged === null) return null;
  // Answers kept before the projects were reassigned between environments can overlap.
  const seen = new Set<string>();
  const entries = merged.entries.filter((entry) => {
    const key = `${entry.host}:${entry.repository}#${entry.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...merged, entries };
}

const DETAIL_KEY_PREFIX = "t3.pullRequests.detail:";
const DETAIL_INDEX_KEY = "t3.pullRequests.recentDetails";
const DETAIL_SNAPSHOT_LIMIT = 20;

interface PullRequestDetailSnapshotRef {
  readonly host?: string | undefined;
  readonly projectId: string;
  readonly repository: string;
  readonly number: number;
}

const pullRequestDetailSnapshotKey = (
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
) =>
  reference.host
    ? `${DETAIL_KEY_PREFIX}${JSON.stringify([environmentId, reference.projectId, reference.host.toLowerCase(), reference.repository.toLowerCase(), reference.number])}`
    : `${DETAIL_KEY_PREFIX}${environmentId}:${reference.projectId}:${reference.repository}#${reference.number}`;

const decodeDetailSnapshot = Schema.decodeUnknownOption(PullRequestDetail);

export function readPullRequestDetailSnapshot(
  storage: SnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
): PullRequestDetail | null {
  try {
    const raw =
      storage?.getItem(pullRequestDetailSnapshotKey(environmentId, reference)) ??
      (reference.host === undefined
        ? null
        : storage?.getItem(
            pullRequestDetailSnapshotKey(environmentId, { ...reference, host: undefined }),
          ));
    if (!raw) return null;
    const decoded = decodeDetailSnapshot(JSON.parse(raw));
    return decoded._tag === "Some"
      ? resolveDisplayedPullRequestDetail({ live: null, cached: decoded.value, reference })
      : null;
  } catch {
    return null;
  }
}

export function writePullRequestDetailSnapshot(
  storage: SnapshotStorage | undefined,
  environmentId: string,
  reference: PullRequestDetailSnapshotRef,
  detail: PullRequestDetail,
): void {
  if (!storage) return;
  try {
    const key = pullRequestDetailSnapshotKey(environmentId, reference);
    const recent = snapshotKeys(storage, DETAIL_INDEX_KEY, DETAIL_KEY_PREFIX).filter(
      (entry) => entry !== key,
    );
    recent.push(key);
    for (const evicted of recent.splice(0, recent.length - DETAIL_SNAPSHOT_LIMIT)) {
      storage.removeItem(evicted);
    }
    storage.setItem(DETAIL_INDEX_KEY, JSON.stringify(recent));
    storage.setItem(key, JSON.stringify(detail));
  } catch {}
}

export function resolveDisplayedPullRequestDetail(input: {
  readonly live: PullRequestDetail | null;
  readonly cached: PullRequestDetail | null;
  readonly reference: PullRequestDetailSnapshotRef;
}): PullRequestDetail | null {
  if (input.live !== null) return input.live;
  if (
    input.cached === null ||
    input.cached.projectId !== input.reference.projectId ||
    input.cached.repository.toLowerCase() !== input.reference.repository.toLowerCase() ||
    input.cached.number !== input.reference.number
  ) {
    return null;
  }
  if (input.reference.host === undefined) return input.cached;
  const link = sourceControlClients.parseChangeRequestUrl(input.cached.url)?.link;
  return link !== undefined && (link.authority ?? link.host) === input.reference.host.toLowerCase()
    ? input.cached
    : null;
}

import type {
  OrchestrationV2AppThread,
  OrchestrationV2ServerCommand,
  PullRequestWatchUntil,
  ThreadLinkedPullRequest,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";

import {
  legacyThreadPullRequestKey,
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";

function withPullRequestWatch(
  link: ThreadPullRequestLink,
  watch: ThreadPullRequestWatch | undefined,
): ThreadPullRequestLink {
  const { watch: previous, endedWatch, ...rest } = link;
  if (watch !== undefined) return { ...rest, watch };
  const ended = previous ?? endedWatch;
  return ended === undefined ? rest : { ...rest, endedWatch: ended };
}

export function endPullRequestWatch(link: ThreadPullRequestLink) {
  return withPullRequestWatch(link, undefined);
}

function syncedPullRequestWatch(
  existing: ThreadPullRequestWatch | undefined,
  command: {
    readonly watch: ThreadPullRequestWatch | null;
    readonly checksPendingBefore?: boolean | undefined;
  },
): ThreadPullRequestWatch | undefined {
  if (command.watch === null) return undefined;
  // Only the agent sets `until`, so a read in flight keeps what the watch has now.
  const watch = withUntil(command.watch, existing?.until ?? "checks");
  // A push cleared the answer while this read was in flight, so its answer is the old head's.
  if (command.checksPendingBefore === undefined || existing?.checksPending !== undefined) {
    return watch;
  }
  return withoutChecksAnswer(watch);
}

function withUntil(
  watch: ThreadPullRequestWatch,
  until: PullRequestWatchUntil | undefined,
): ThreadPullRequestWatch {
  if (until === undefined || until === (watch.until ?? "checks")) return watch;
  if (until === "merged") return { ...watch, until };
  const { until: _checks, ...rest } = watch;
  return rest;
}

const withoutChecksAnswer = (
  { checksPending: _answer, ...watch }: ThreadPullRequestWatch,
  pushedAt?: string,
): ThreadPullRequestWatch => (pushedAt === undefined ? watch : { ...watch, pushedAt });

/**
 * Links stored before a forge's key canonicalization widened (a TanStack Source companion
 * repository) can name one pull request twice. One link stands for all of them in the first
 * one's place: a visible one if any is, keeping a watch any of them holds.
 */
export function foldDuplicatesInto(
  existing: ThreadPullRequestLink,
  links: ReadonlyArray<ThreadPullRequestLink>,
): {
  readonly existing: ThreadPullRequestLink;
  readonly links: ReadonlyArray<ThreadPullRequestLink>;
} {
  const duplicates = new Set(
    links.filter((link) => link !== existing && threadPullRequestKeysEqual(link, existing)),
  );
  if (duplicates.size === 0) return { existing, links };
  const group = [existing, ...duplicates];
  const kept = group.find((link) => link.source !== "stack-dismissed") ?? existing;
  const watch = kept.watch ?? group.find((link) => link.watch !== undefined)?.watch;
  const survivor = watch === kept.watch ? kept : withPullRequestWatch(kept, watch);
  return {
    existing: survivor,
    links: links.flatMap((link) =>
      link === existing ? [survivor] : duplicates.has(link) ? [] : [link],
    ),
  };
}

export function replaceLegacyPullRequest(
  thread: OrchestrationV2AppThread,
  linked: ThreadLinkedPullRequest | null | undefined,
  now: DateTime.Utc,
) {
  if (linked === undefined) return {};
  const previous = thread.linkedPullRequest && legacyThreadPullRequestKey(thread.linkedPullRequest);
  const links = threadPullRequestsOf(thread);
  const key = linked && legacyThreadPullRequestKey(linked);
  const kept = links.filter(
    (link) =>
      (!previous || !threadPullRequestKeysEqual(link, previous)) &&
      (!key || !threadPullRequestKeysEqual(link, key)),
  );
  if (!linked || !key) return { linkedPullRequest: null, pullRequests: kept };
  const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
  const replacement = withPullRequestWatch(
    {
      ...key,
      url: linked.url,
      source: "manual",
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
      ...(existing?.repositoryWebUrl !== undefined && {
        repositoryWebUrl: existing.repositoryWebUrl,
      }),
      ...(existing?.endedWatch && { endedWatch: existing.endedWatch }),
    },
    existing?.watch,
  );
  return {
    linkedPullRequest: linked,
    pullRequests: [...kept, replacement],
  };
}

export function updatePullRequestLink(
  thread: OrchestrationV2AppThread,
  command: Extract<
    OrchestrationV2ServerCommand,
    {
      type:
        | "thread.pull-request.link"
        | "thread.pull-request.unlink"
        | "thread.pull-request-link.sync";
    }
  >,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  // A sync's url is the host's address for the link it names, not part of that key.
  const key = normalizeThreadPullRequestKey(
    command.type === "thread.pull-request-link.sync"
      ? { host: command.host, repository: command.repository, number: command.number }
      : command,
  );
  const links = threadPullRequestsOf(thread);
  const existing = links.find((link) => threadPullRequestKeysEqual(link, key));
  let pullRequests = links;
  if (command.type === "thread.pull-request.link") {
    const undismisses =
      existing?.source === "stack-dismissed" &&
      command.source !== "stack" &&
      command.source !== "stack-dismissed";
    if (existing && !undismisses) return thread;
    // A synced link carries the host's URL, whose path can give another key for the
    // same pull request (a forge served under a subpath).
    const { url } = command;
    if (!existing && links.some((link) => link.source !== "stack-dismissed" && link.url === url))
      return thread;
    const link: ThreadPullRequestLink = {
      ...(existing ?? { ...key, linkedAt: DateTime.formatIso(now), snapshot: null, stack: null }),
      source: command.source,
      // Restoring a dismissed link links it anew; settlement and sync read linkedAt.
      linkedAt: DateTime.formatIso(now),
      url,
      ...(command.repositoryWebUrl !== undefined && { repositoryWebUrl: command.repositoryWebUrl }),
    };
    const branch = thread.branchPullRequest;
    const branchKey = branch ? legacyThreadPullRequestKey(branch) : null;
    // A link hides the branch pull request, so the first one keeps it: always when the
    // user links, and for one opened here when it is in another repository, such as a
    // tracked one.
    const keepsBranchPullRequest =
      command.source === "manual" ||
      (command.source === "created" &&
        branchKey !== null &&
        (branchKey.host !== key.host || branchKey.repository !== key.repository));
    pullRequests = [
      ...(keepsBranchPullRequest &&
      branch &&
      branchKey &&
      visibleThreadPullRequests(links).length === 0 &&
      !threadPullRequestKeysEqual(branchKey, key) &&
      !links.some((entry) => threadPullRequestKeysEqual(entry, branchKey))
        ? [
            {
              ...branchKey,
              url: branch.url,
              source: "manual" as const,
              linkedAt: DateTime.formatIso(now),
              snapshot: null,
              stack: null,
            },
          ]
        : []),
      ...links.filter((entry) => !threadPullRequestKeysEqual(entry, key)),
      link,
    ];
  } else {
    if (!existing) return thread;
    const folded = foldDuplicatesInto(existing, links);
    if (command.type === "thread.pull-request.unlink") {
      // Clients show the branch's pull request when nothing is linked, so it needs a
      // tombstone too, or unlinking it brings it straight back.
      const isBranchPullRequest =
        thread.branchPullRequest != null &&
        threadPullRequestKeysEqual(legacyThreadPullRequestKey(thread.branchPullRequest), key);
      const keepsTombstone =
        isBranchPullRequest ||
        existing.source === "stack" ||
        existing.stack !== null ||
        links.some(
          (link) => link.source === "stack-dismissed" && threadPullRequestKeysEqual(link, key),
        ) ||
        links.some((link) => {
          if (!link.stack) return false;
          const normalized = normalizeThreadPullRequestKey(link);
          return (
            normalized.host === key.host &&
            normalized.repository === key.repository &&
            link.stack.layers.some((layer) => layer.number === key.number)
          );
        });
      pullRequests = folded.links.flatMap((link) =>
        link !== folded.existing
          ? [link]
          : keepsTombstone
            ? [
                {
                  ...endPullRequestWatch(link),
                  source: "stack-dismissed" as const,
                  reviewTarget: undefined,
                },
              ]
            : [],
      );
    } else {
      pullRequests = folded.links.map((link) =>
        link === folded.existing
          ? {
              ...link,
              // An older spelling of the key (a Source companion) takes the canonical one.
              host: key.host,
              repository: key.repository,
              ...(command.url !== undefined && {
                url: command.url,
              }),
              snapshot: command.snapshot,
              stack: command.stack,
            }
          : link,
      );
    }
  }
  const previous = thread.linkedPullRequest && legacyThreadPullRequestKey(thread.linkedPullRequest);
  return {
    ...thread,
    pullRequests,
    linkedPullRequest:
      previous &&
      pullRequests.some(
        (link) => link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, previous),
      )
        ? thread.linkedPullRequest
        : null,
    updatedAt: command.type === "thread.pull-request-link.sync" ? thread.updatedAt : now,
  };
}

function startWatch(
  existing: ThreadPullRequestLink,
  startedAt: string,
  checksPending: boolean | undefined,
): ThreadPullRequestWatch {
  const pending =
    checksPending ??
    (existing.snapshot?.checksState === "pending" || existing.endedWatch?.checksPending === true);
  return {
    startedAt,
    headSha: null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    conflicting: false,
    // Watching again must not repeat check or conflict news the last watch told.
    ...(existing.endedWatch && {
      headSha: existing.endedWatch.headSha,
      failedChecks: existing.endedWatch.failedChecks,
      passed: existing.endedWatch.passed,
      passedChecks: existing.endedWatch.passedChecks,
      conflicting: existing.endedWatch.conflicting,
      rebaseRequired: existing.endedWatch.rebaseRequired,
    }),
    awaitingBaseline: existing.endedWatch ? existing.endedWatch.awaitingBaseline : "all",
    ...(existing.endedWatch?.owedChecks !== undefined && {
      owedChecks: existing.endedWatch.owedChecks,
    }),
    ...(existing.endedWatch?.awaitingApproval !== undefined && {
      awaitingApproval: existing.endedWatch.awaitingApproval,
    }),
    ...(existing.endedWatch?.approvalAnnounced !== undefined && {
      approvalAnnounced: existing.endedWatch.approvalAnnounced,
    }),
    // CI pending with no failure yet at the start may fail before the first
    // read. A caller's fresh read beats the link's last sync; a finished-checks
    // answer kept from the last watch may be an older head's.
    ...(pending && { checksPending: true }),
    ...(existing.endedWatch?.checksAwaitedSince !== undefined && {
      checksAwaitedSince: existing.endedWatch.checksAwaitedSince,
    }),
    remarksThrough: startedAt,
    remarkIds: [],
    wakes: 0,
  };
}

export function updatePullRequestWatch(
  thread: OrchestrationV2AppThread,
  command: Extract<
    OrchestrationV2ServerCommand,
    {
      type:
        | "thread.pull-request.watch"
        | "thread.pull-request-watch.sync"
        | "thread.pull-request-watch.checks-reopen";
    }
  >,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const linked = threadPullRequestsOf(thread);
  if (command.type === "thread.pull-request-watch.checks-reopen") {
    const pushedAt = command.afterPush ? DateTime.formatIso(now) : undefined;
    let changed = false;
    const pullRequests = linked.map((link) => {
      if (!link.watch || (!command.afterPush && link.watch.checksPending === undefined)) {
        return link;
      }
      changed = true;
      return { ...link, watch: withoutChecksAnswer(link.watch, pushedAt) };
    });
    return changed ? { ...thread, pullRequests } : thread;
  }
  const key = normalizeThreadPullRequestKey(command);
  const startedAt = DateTime.formatIso(now);
  const visible = (link: ThreadPullRequestLink) =>
    link.source !== "stack-dismissed" && threadPullRequestKeysEqual(link, key);
  let existing = linked.find(visible);
  let links = linked;
  if (!existing) {
    if (command.type !== "thread.pull-request.watch" || !command.watching || !command.link)
      return thread;
    const dismissed = linked.find((link) => threadPullRequestKeysEqual(link, key));
    const repositoryWebUrl = command.link.repositoryWebUrl ?? dismissed?.repositoryWebUrl;
    existing = {
      ...key,
      url: command.link.url,
      ...(repositoryWebUrl !== undefined && { repositoryWebUrl }),
      source: command.link.source,
      linkedAt: startedAt,
      snapshot: null,
      stack: null,
      ...(dismissed?.endedWatch && { endedWatch: dismissed.endedWatch }),
    };
    if (!visible(existing)) return thread;
    links = [...linked.filter((link) => !threadPullRequestKeysEqual(link, key)), existing];
  } else if (
    command.type === "thread.pull-request.watch" &&
    command.watching &&
    command.expectedEndedWatch !== undefined &&
    existing.watch === undefined &&
    (existing.endedWatch?.startedAt ?? null) !== command.expectedEndedWatch
  )
    return thread;
  const watch =
    command.type === "thread.pull-request-watch.sync"
      ? existing.watch?.startedAt === command.startedAt
        ? syncedPullRequestWatch(existing.watch, command)
        : existing.watch
      : !command.watching
        ? undefined
        : withUntil(
            existing.watch ?? startWatch(existing, startedAt, command.checksPending),
            command.until,
          );
  if (watch === existing.watch && links === linked) return thread;
  const final =
    command.type === "thread.pull-request-watch.sync" && watch === undefined
      ? command.endedWatch
      : undefined;
  return {
    ...thread,
    pullRequests: links.map((link) =>
      link === existing
        ? withPullRequestWatch(final ? { ...link, watch: final } : link, watch)
        : link,
    ),
    updatedAt: command.type === "thread.pull-request.watch" ? now : thread.updatedAt,
  };
}

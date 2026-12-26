import {
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Notification,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import { combinePullRequestWatchWakes, type PullRequestWatchWake } from "./pullRequestWatch.ts";

function pullRequestSnapshotEndsWatch(
  snapshot: ThreadPullRequestLink["snapshot"],
  watchStartedAt: ThreadPullRequestWatch["startedAt"],
): boolean {
  return (
    snapshot?.state === "merged" ||
    // A restarted watch can see a closed snapshot from before the PR reopened.
    (snapshot?.state === "closed" &&
      DateTime.isGreaterThanOrEqualTo(
        DateTime.makeUnsafe(snapshot.syncedAt),
        DateTime.makeUnsafe(watchStartedAt),
      ))
  );
}

type MonitorPullRequestStamp = NonNullable<
  Extract<OrchestrationV2Notification["source"], { readonly kind: "monitor" }>["pullRequest"]
>;

function monitorPullRequestStamps(
  source: OrchestrationV2Notification["source"] | undefined,
): ReadonlyArray<MonitorPullRequestStamp> {
  if (source?.kind !== "monitor" || source.pullRequest === undefined) return [];
  return [source.pullRequest, ...(source.otherPullRequests ?? [])];
}

function isStalePullRequestWatchStamp(
  links: ReadonlyArray<ThreadPullRequestLink>,
  messages: OrchestrationV2ThreadProjection["messages"],
  stamp: MonitorPullRequestStamp,
): boolean {
  const link = links.find(
    (candidate) =>
      candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, stamp),
  );
  if (link === undefined) return true;
  if (stamp.watchEnded === true) {
    // The final notice outlives its watch, but a replacement watch supersedes it.
    const latestWatch = link.watch ?? link.endedWatch;
    return latestWatch?.startedAt !== stamp.watchStartedAt;
  }
  if (link.watch === undefined) {
    // A watch the server ended with a final notice still owes the wakes it queued before it.
    const endedWithNotice = messages.some((message) =>
      monitorPullRequestStamps(message.notification?.source).some(
        (ending) =>
          ending.watchEnded === true &&
          ending.watchStartedAt === stamp.watchStartedAt &&
          threadPullRequestKeysEqual(ending, stamp),
      ),
    );
    return (
      !endedWithNotice ||
      link.endedWatch?.startedAt !== stamp.watchStartedAt ||
      pullRequestSnapshotEndsWatch(link.snapshot, stamp.watchStartedAt)
    );
  }
  return (
    link.watch.startedAt !== stamp.watchStartedAt ||
    (stamp.headSha !== null && link.watch.headSha !== stamp.headSha) ||
    pullRequestSnapshotEndsWatch(link.snapshot, link.watch.startedAt)
  );
}

// A push invalidates the checks for this head. Other queued work can run while the watch refreshes.
export function pullRequestWatchWakeAwaitsRead(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): boolean {
  // Sections already stale are dropped when the wake starts, so only the others decide.
  const links = threadPullRequestsOf(projection.thread);
  const stamps = monitorPullRequestStamps(
    projection.messages.find((message) => message.id === run.userMessageId)?.notification?.source,
  ).filter((stamp) => !isStalePullRequestWatchStamp(links, projection.messages, stamp));
  return (
    stamps.length > 0 &&
    stamps.every(
      (stamp) =>
        // A wake with remarks has no head, since a push does not make its news stale.
        stamp.headSha !== null &&
        stamp.watchEnded !== true &&
        links.some(
          (link) =>
            link.source !== "stack-dismissed" &&
            threadPullRequestKeysEqual(link, stamp) &&
            link.watch?.startedAt === stamp.watchStartedAt &&
            link.watch.checksPending === undefined,
        ),
    )
  );
}

// A queued notification can outlive all or just some of its watched pull requests.
export function queuedPullRequestWatchWake(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  message: OrchestrationV2ConversationMessage | undefined,
):
  | { action: "cancel" }
  | { action: "replace"; message: OrchestrationV2ConversationMessage }
  | undefined {
  const stamps = monitorPullRequestStamps(message?.notification?.source);
  if (!message || stamps.length === 0) return undefined;
  const links = threadPullRequestsOf(projection.thread);
  const current = stamps.filter(
    (stamp) => !isStalePullRequestWatchStamp(links, projection.messages, stamp),
  );
  if (current.length === stamps.length) return undefined;
  const [first, ...rest] = current;
  if (!first) return { action: "cancel" };
  const [section, ...remaining] = current.flatMap(({ section }) => (section ? [section] : []));
  if (!section || remaining.length !== rest.length) return undefined;
  const toWake = ({ text, outcome, summary }: typeof section): PullRequestWatchWake => ({
    text,
    notification: { source: { kind: "monitor" }, outcome, summary },
  });
  const wake = combinePullRequestWatchWakes([toWake(section), ...remaining.map(toWake)]);
  return {
    action: "replace",
    message: {
      ...message,
      text: wake.text,
      notification: {
        ...wake.notification,
        source: {
          kind: "monitor",
          pullRequest: rest.length === 0 ? withoutSection(first) : first,
          ...(rest.length === 0 ? {} : { otherPullRequests: rest }),
        },
      },
    },
  };
}

function withoutSection({ section: _, ...stamp }: MonitorPullRequestStamp) {
  return stamp;
}

type WatchSync = Extract<OrchestrationV2ServerCommand, { type: "thread.pull-request-watch.sync" }>;

// Validate the entire batch before applying its first mutation.
export function planPullRequestWatchSync(
  thread: OrchestrationV2AppThread,
  command: WatchSync,
):
  | {
      mutations: ReadonlyArray<WatchSync>;
      message?: Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>;
    }
  | undefined {
  const links = threadPullRequestsOf(thread);
  const { others = [], wake, ...primary } = command;
  const entries = [
    { ...primary, includesRemarks: wake?.includesRemarks },
    ...others.map((other) => ({
      type: primary.type,
      commandId: primary.commandId,
      threadId: primary.threadId,
      ...other,
    })),
  ].map((entry) => {
    const key = normalizeThreadPullRequestKey(entry);
    const link = links.find(
      (candidate) =>
        candidate.source !== "stack-dismissed" && threadPullRequestKeysEqual(candidate, key),
    );
    return { entry, key, link };
  });
  const inactive =
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.settledAt !== null ||
    thread.handoff?.state === "departing" ||
    thread.handoff?.state === "departed" ||
    isProviderNativeSubagentThread(thread);
  // An idle thread dispatches immediately, bypassing queued-wake validation.
  const outdated = entries.map(
    ({ entry, link }) =>
      wake?.notification.source.kind === "monitor" &&
      entry.watch !== null &&
      pullRequestSnapshotEndsWatch(link?.snapshot ?? null, entry.startedAt),
  );
  // A push or rerun during the read makes its news on checks and conflicts the replaced head's,
  // and an idle thread would start it at once. The read after the push reports it instead.
  const raced = entries.some(
    ({ entry, link }) =>
      entry.watch !== null &&
      entry.includesRemarks !== true &&
      entry.checksPendingBefore !== undefined &&
      link?.watch?.checksPending === undefined,
  );
  if (
    entries.some(
      ({ entry, link }) =>
        link?.watch?.startedAt !== entry.startedAt ||
        (entry.watch !== null && entry.pushedAtBefore !== link.watch.pushedAt),
    ) ||
    (wake && (inactive || raced)) ||
    // One wake cannot drop the news of just some of its pull requests; the sender splits it.
    (entries.length > 1 && outdated.some(Boolean))
  ) {
    return undefined;
  }
  const mutations = entries.map(({ entry: { includesRemarks: _, ...mutation } }) => mutation);
  if (wake === undefined || outdated[0]) return { mutations };
  const { sections, ...wakeMessage } = wake;
  const stamps = entries.map(({ entry, key }, index) => ({
    ...key,
    watchStartedAt: entry.startedAt,
    headSha: entry.includesRemarks === true ? null : (entry.watch?.headSha ?? null),
    ...(entry.watch === null ? { watchEnded: true } : {}),
    ...(entries.length > 1 && sections?.[index] !== undefined ? { section: sections[index] } : {}),
  }));
  return {
    mutations,
    message: {
      type: "message.dispatch",
      commandId: command.commandId,
      threadId: command.threadId,
      messageId: wakeMessage.messageId,
      text: wakeMessage.text,
      notification: {
        ...wakeMessage.notification,
        source:
          wake.notification.source.kind === "monitor"
            ? {
                ...wake.notification.source,
                pullRequest: stamps[0]!,
                ...(stamps.length > 1 ? { otherPullRequests: stamps.slice(1) } : {}),
              }
            : wake.notification.source,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    },
  };
}

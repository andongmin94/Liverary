import type { ThreadLinkedPullRequest, ThreadPullRequestKey } from "@t3tools/contracts";

/** Migrations 050 and 064 identify a link by its URL hostname and stored repository. */
export function legacyThreadPullRequestKey(
  linked: Pick<ThreadLinkedPullRequest, "repository" | "number" | "url">,
  fallbackHost?: string,
): ThreadPullRequestKey {
  const host = fallbackHost ?? URL.parse(linked.url)?.hostname;
  return {
    host: host?.trim().toLowerCase() || "unknown",
    repository: linked.repository.trim().toLowerCase(),
    number: linked.number,
  };
}

import type { GitRunStackedActionResult, RepositoryIdentity } from "@liverary/contracts";
import { makeThreadPullRequests } from "@liverary/source-control-core/shared/threadPullRequests";

import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export { visibleThreadPullRequests } from "@liverary/shared/threadPullRequests";

export const {
  normalizeThreadPullRequestKey,
  legacyThreadPullRequestKey,
  threadPullRequestKeysEqual,
  threadPullRequestKeyOf,
  resolveThreadPullRequestChains,
  threadPullRequestsOf,
  applyThreadPullRequestLinkUpdate,
} = makeThreadPullRequests(sourceControlDefinitions);

export interface CreatedPullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export function createdPullRequestKey(
  result: Pick<GitRunStackedActionResult, "pr">,
  /** Of the repository the action ran in, which a tracked repository does not share with its project. */
  identity: RepositoryIdentity | null | undefined,
): CreatedPullRequestKey | null {
  const { status, number, url } = result.pr;
  if ((status !== "created" && status !== "opened_existing") || number === undefined || !url) {
    return null;
  }
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
  if (parsed !== undefined) {
    return {
      host: parsed.authority ?? parsed.host,
      repository: parsed.repository,
      number: parsed.number,
      url,
    };
  }
  const kind = identity?.provider;
  const selector = sourceControlDefinitions.repositorySelector(identity);
  if (!identity || kind === undefined || selector === null) return null;
  const host = sourceControlDefinitions.changeRequestHost(identity, kind);
  const repository = selector.toLowerCase();
  const canonicalUrl = sourceControlDefinitions.find(kind)?.changeRequestUrl({
    host,
    repository,
    number,
    remoteUrl: identity.locator.remoteUrl,
  });
  return canonicalUrl ? { host, repository, number, url: canonicalUrl } : null;
}

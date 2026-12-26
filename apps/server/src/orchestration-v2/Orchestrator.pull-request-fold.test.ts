import { assert, it } from "@effect/vitest";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@liverary/contracts/threadPullRequest";

import { foldDuplicatesInto } from "./threadPullRequestState.ts";

const at = "2026-12-04T12:00:00.000Z";
const watch: ThreadPullRequestWatch = {
  startedAt: at,
  headSha: "abc123",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: at,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};
// GitLab.com names the projects behind its port-443 SSH alias on gitlab.com.
const link = (
  host: string,
  repository: string,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink => ({
  host,
  repository,
  number: 49038,
  url: `https://${host}/${repository}/-/merge_requests/49038`,
  source: "manual",
  linkedAt: at,
  snapshot: null,
  stack: null,
  ...overrides,
});

it("keeps a visible, watched companion duplicate over a dismissed first link", () => {
  const dismissed = link("altssh.gitlab.com", "acme/app", { source: "stack-dismissed" });
  const visible = link("gitlab.com", "acme/app", { watch });
  const other = link("gitlab.com", "acme/other");

  const folded = foldDuplicatesInto(dismissed, [dismissed, other, visible]);

  assert.strictEqual(folded.existing, visible);
  assert.deepEqual(folded.links, [visible, other]);
});

it("moves a duplicate's watch onto the first visible link", () => {
  const first = link("altssh.gitlab.com", "acme/app");
  const watched = link("gitlab.com", "acme/app", { watch });

  const folded = foldDuplicatesInto(first, [first, watched]);

  assert.deepEqual(folded.links, [{ ...first, watch }]);
  assert.strictEqual(folded.existing, folded.links[0]);
});

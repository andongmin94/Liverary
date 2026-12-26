import type { PullRequestChangeBreakdown } from "@liverary/contracts/pullRequest";
import { summarizeChangedFiles } from "@liverary/shared/changedFileKind";
import type { ProviderFileStats } from "@liverary/source-control-core/server/PullRequestProvider";

export function toChangeBreakdown(stats: ProviderFileStats): PullRequestChangeBreakdown {
  if (stats.truncated) return null;
  return summarizeChangedFiles(stats.files);
}

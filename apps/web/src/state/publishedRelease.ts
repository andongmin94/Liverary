import { compareSemverVersions } from "@t3tools/shared/semver";

import { APP_VERSION } from "../branding";
import { usePrimaryEnvironmentId } from "./environments";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";

export const isNewerThanThisApp = (tag: string | undefined) =>
  tag !== undefined && compareSemverVersions(tag.replace(/^v/, ""), APP_VERSION) > 0;

/** Whether Liverary published a newer version, for an app that cannot download it itself. */
export function useHasNewerPublishedVersion(enabled: boolean): boolean {
  const environmentId = usePrimaryEnvironmentId();
  const release = useEnvironmentQuery(
    enabled && environmentId !== null
      ? serverEnvironment.publishedLiverary({ environmentId, input: {} })
      : null,
  );
  return enabled && isNewerThanThisApp(release.data?.published.tag);
}

import { ProjectId, SourceControlProviderKind, type RepositoryIdentity } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pullRequestSyncKey } from "./pullRequestSyncKey.ts";

describe("pullRequestSyncKey", () => {
  const reference = { projectId: ProjectId.make("project"), repository: "web", number: 7 };
  it("resolves a hosted reference from its checkout or its explicit host", () => {
    const identity = {
      canonicalKey: "gitlab.com/group/sub/web",
      provider: SourceControlProviderKind.make("gitlab"),
      displayName: "group/sub/web",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://gitlab.com/group/sub/web.git",
      },
    };
    expect(pullRequestSyncKey({ ...reference, repository: "group/sub/web" }, identity)).toEqual({
      host: "gitlab.com",
      repository: "group/sub/web",
      number: 7,
    });
    expect(
      pullRequestSyncKey({ ...reference, host: "github.com", repository: "acme/web" }),
    ).toEqual({ host: "github.com", repository: "acme/web", number: 7 });
    expect(pullRequestSyncKey(reference)).toBeNull();
  });

  it("resolves bare Azure DevOps repositories across cloud host aliases within the same org", () => {
    const identity = (canonicalKey: string): RepositoryIdentity => ({
      canonicalKey,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
      displayName: canonicalKey,
      provider: SourceControlProviderKind.make("azure-devops"),
      owner: "acme",
      name: "web",
    });
    const legacy = identity("acme.visualstudio.com/proj/_git/web");
    const modern = identity("dev.azure.com/acme/proj/_git/web");
    const expected = { host: "dev.azure.com", repository: "acme/proj/_git/web", number: 7 };

    expect(pullRequestSyncKey({ ...reference, host: "dev.azure.com" }, legacy)).toEqual(expected);
    expect(pullRequestSyncKey({ ...reference, host: "acme.visualstudio.com" }, modern)).toEqual(
      expected,
    );
    expect(
      pullRequestSyncKey({ ...reference, host: "otherorg.visualstudio.com" }, modern),
    ).toBeNull();
  });
});

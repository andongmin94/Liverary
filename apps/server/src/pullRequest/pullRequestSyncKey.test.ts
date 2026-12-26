import { ProjectId } from "@liverary/contracts/baseSchemas";
import type { RepositoryIdentity } from "@liverary/contracts/environment";
import { SourceControlProviderKind } from "@liverary/contracts/sourceControl";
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

  it("normalizes a GitLab checkout and explicit host without conflating separate installations", () => {
    const identity = (canonicalKey: string): RepositoryIdentity => ({
      canonicalKey,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
      displayName: canonicalKey,
      provider: SourceControlProviderKind.make("gitlab"),
      owner: "acme",
      name: "web",
    });
    const hosted = identity("gitlab.example.com/acme/proj/web");
    const nested = { ...reference, repository: "Acme/Proj/Web" };
    const expected = { host: "gitlab.example.com", repository: "acme/proj/web", number: 7 };

    expect(pullRequestSyncKey(nested, hosted)).toEqual(expected);
    expect(pullRequestSyncKey({ ...nested, host: "GITLAB.EXAMPLE.COM" }, hosted)).toEqual(expected);
    expect(pullRequestSyncKey({ ...nested, host: "gitlab.com" }, hosted)).toEqual({
      ...expected,
      host: "gitlab.com",
    });
  });
});

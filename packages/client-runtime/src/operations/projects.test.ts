import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@liverary/contracts/baseSchemas";
import type { SourceControlDiscoveryResult } from "@liverary/contracts/sourceControl";
import { SourceControlProviderKind } from "@liverary/contracts";
import * as Option from "effect/Option";
import {
  findExistingAddProject,
  getCloneDestinationForPickedFolder,
  getCloneDestinationPath,
  getCloneDirectoryLeafName,
  getCloneDirectoryName,
  getCloneDirectoryPath,
  type KnownSourceControlHosts,
  normalizePastedCloneUrl,
  getAddProjectInitialQuery,
  getDefaultCloneUrl,
  githubIncompleteOwnerRepositoryMessage,
  sortAddProjectProviderSources,
} from "./projects.ts";
import type { EnvironmentProject } from "../state/models.ts";
import { isFilesystemBrowseQuery } from "../state/projects.ts";

describe("add project shared logic", () => {
  it("starts the Add Project picker on a browsable path for a relative base directory", () => {
    expect(isFilesystemBrowseQuery(getAddProjectInitialQuery("Desktop/dev"))).toBe(true);
    expect(getAddProjectInitialQuery("Desktop/dev")).toBe("~/Desktop/dev/");
    expect(getAddProjectInitialQuery("/srv/code")).toBe("/srv/code/");
    expect(getAddProjectInitialQuery("~")).toBe("~/");
    expect(getAddProjectInitialQuery("./work")).toBe("./work/");
    expect(getAddProjectInitialQuery("C:\\dev")).toBe("C:\\dev\\");
  });

  it("offers only GitHub until other hosts are turned on", () => {
    const ready = () => ({ ready: true, hint: null });
    expect(sortAddProjectProviderSources(ready, {})).toEqual(["github"]);
    expect(sortAddProjectProviderSources(ready, { gitlab: true, github: false })).toEqual([
      "gitlab",
    ]);
  });

  it("asks for a repository name when GitHub input is only an owner path", () => {
    const github = SourceControlProviderKind.make("github");
    expect(githubIncompleteOwnerRepositoryMessage(github, "pingdotgg/")).toBe(
      "Enter the full owner/repository name.",
    );
    expect(githubIncompleteOwnerRepositoryMessage(github, "  pingdotgg//  ")).toBe(
      "Enter the full owner/repository name.",
    );
    expect(githubIncompleteOwnerRepositoryMessage(github, "mona-cat_octo/")).toBe(
      "Enter the full owner/repository name.",
    );

    for (const input of [
      "pingdotgg/t3code",
      "mona-cat_octo/repo",
      "pingdotgg",
      "https://github.com/pingdotgg/t3code.git",
      "git@github.com:pingdotgg/t3code.git",
    ]) {
      expect(githubIncompleteOwnerRepositoryMessage(github, input)).toBeNull();
    }
    expect(
      githubIncompleteOwnerRepositoryMessage(SourceControlProviderKind.make("gitlab"), "group/"),
    ).toBeNull();
    expect(githubIncompleteOwnerRepositoryMessage("url", "owner/")).toBeNull();
    expect(
      githubIncompleteOwnerRepositoryMessage(SourceControlProviderKind.make("gitlab"), "owner/"),
    ).toBeNull();
  });

  it("routes owner/repository shorthand to GitHub over HTTPS", () => {
    expect(normalizePastedCloneUrl("imputnet/helium")).toBe(
      "https://github.com/imputnet/helium.git",
    );
    expect(normalizePastedCloneUrl("  pingdotgg/t3code  ")).toBe(
      "https://github.com/pingdotgg/t3code.git",
    );
  });

  it("keeps explicit clone URLs and local paths unchanged", () => {
    expect(normalizePastedCloneUrl("https://gitlab.com/group/project.git")).toBe(
      "https://gitlab.com/group/project.git",
    );
    expect(normalizePastedCloneUrl("git@github.com:owner/repo.git")).toBe(
      "git@github.com:owner/repo.git",
    );
    expect(normalizePastedCloneUrl("group/subgroup/project")).toBe("group/subgroup/project");
    expect(normalizePastedCloneUrl("/srv/git/repo.git")).toBe("/srv/git/repo.git");
    for (const gitlabProject of [
      "https://gitlab.com/groups/gitlab-org/-/epics/7023",
      "https://gitlab.com/acme/tools/src/branch/worker.git",
      "https://scm.example.test/acme/tools/src/branch/worker.git",
      "https://scm.example.test/acme/tools/src/branch/worker",
      "https://forgejo.example.test/a/b/src/branch/mount/team/repo.git",
    ]) {
      expect(normalizePastedCloneUrl(gitlabProject)).toBe(gitlabProject);
    }
  });

  it("clones the repository when given a page URL copied from the browser", () => {
    for (const [pageUrl, pageRoute, repository] of [
      ["https://github.com/andongmin94/liverary/tree/main", "/tree/", "liverary"],
      ["https://gitlab.com/gitlab-org/gitlab-runner/-/tree/main", "/-/", "gitlab-runner"],
      ["https://gitlab.example.test/g/p/-/blob/main/src/branch/x", "/-/", "p"],
      ["https://code.company.test/g/p/-/tree/main", "/-/", "p"],
      ["https://github.com/andongmin94/liverary/tree/release.git", "/tree/", "liverary"],
      ["https://github.com/pingdotgg/pull/pull/3/files", "/pull/pull", "pull"],
    ] as const) {
      const cloneUrl = normalizePastedCloneUrl(pageUrl);
      expect(cloneUrl).not.toContain(pageRoute);
      expect(getCloneDirectoryName(cloneUrl)).toBe(repository);
    }
  });

  it("uses each provider's preferred clone transport", () => {
    expect(
      getDefaultCloneUrl({
        provider: SourceControlProviderKind.make("github"),
        url: "https://github.com/imputnet/helium",
        sshUrl: "git@github.com:imputnet/helium.git",
      }),
    ).toBe("https://github.com/imputnet/helium");
    expect(
      getDefaultCloneUrl({
        provider: SourceControlProviderKind.make("gitlab"),
        url: "https://gitlab.example.test:8443/owner/repo.git",
        sshUrl: "ssh://git@gitlab.example.test:2222/owner/repo.git",
      }),
    ).toBe("ssh://git@gitlab.example.test:2222/owner/repo.git");

    for (const [pageUrl, repositoryUrl] of [
      ["https://github.com/workspace/repo/pull/5", "https://github.com/workspace/repo"],
      [
        "https://github.com/workspace/repo/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "https://github.com/workspace/repo",
      ],
      ["https://github.com/workspace/pull-requests", "https://github.com/workspace/pull-requests"],
      ["https://gitlab.com/group/tools/-/merge_requests/3", "https://gitlab.com/group/tools"],
      [
        "https://gitlab.com/group/tools/-/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "https://gitlab.com/group/tools",
      ],
      ["https://gitlab.com/group/tools/-/issues/3", "https://gitlab.com/group/tools"],
      ["https://gitlab.com/group/sub/repo/-/tree/main", "https://gitlab.com/group/sub/repo"],
    ] as const) {
      expect.soft(normalizePastedCloneUrl(pageUrl)).toBe(repositoryUrl);
    }
  });

  it("clones the repository from a page on a host only the environment knows is GitHub", () => {
    const github = SourceControlProviderKind.make("github");
    const unknown: KnownSourceControlHosts = { discovery: null, settings: null, projects: [] };
    const ghLogin: SourceControlDiscoveryResult = {
      versionControlSystems: [],
      sourceControlProviders: [
        {
          kind: github,
          label: "GitHub",
          status: "available",
          version: Option.none(),
          installHint: "Install gh.",
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.some("octocat"),
            host: Option.some("github.com"),
            detail: Option.none(),
            accounts: ["github.com", "code.example.com"].map((host) => ({
              host,
              account: "octocat",
              active: true,
              authenticated: true,
            })),
          },
        },
      ],
    };
    const savedToken = (token: string) => ({
      sourceControlHosts: { github: { tokens: { "code.example.com": token } } },
    });
    const project = (provider: SourceControlProviderKind) => ({
      repositoryIdentity: {
        canonicalKey: "code.example.com/acme/api",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "git@code.example.com:acme/api.git",
        },
        provider,
      },
    });
    const unidentified = project(SourceControlProviderKind.make("unknown"));
    const page = "https://code.example.com/acme/web/tree/main";
    for (const [source, known] of Object.entries({
      "gh login": { ...unknown, discovery: ghLogin },
      "saved token": { ...unknown, settings: savedToken("••••••") },
      project: { ...unknown, projects: [unidentified, project(github)] },
    })) {
      expect
        .soft(normalizePastedCloneUrl(page, known), source)
        .toBe("https://code.example.com/acme/web");
      const otherHost = "https://other.example.com/acme/web/tree/main";
      expect.soft(normalizePastedCloneUrl(otherHost, known), source).toBe(otherHost);
    }
    expect(
      normalizePastedCloneUrl(page, {
        ...unknown,
        settings: savedToken(""),
        projects: [unidentified],
      }),
    ).toBe(page);
  });

  it("leaves page URLs of unsupported hosts intact", () => {
    for (const url of [
      "https://code.example.test/team/repo/pipelines#latest",
      "https://git.example.test/project/_git/repo/commits",
      "https://code.example.test/team/_git/subgroup/pullrequest/12",
    ])
      expect(normalizePastedCloneUrl(url)).toBe(url);
  });

  it("derives the clone folder name from any pasted clone URL", () => {
    expect(getCloneDirectoryName("https://github.com/owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("https://github.com/owner/repo")).toBe("repo");
    expect(getCloneDirectoryName("https://github.com/owner/repo/")).toBe("repo");
    expect(getCloneDirectoryName("git@github.com:owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("ssh://git@github.com:22/owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("https://user@bitbucket.org/owner/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("https://dev.azure.com/org/project/_git/repo")).toBe("repo");
    expect(getCloneDirectoryName("https://github.com/owner/repo.git?ref=main#readme")).toBe("repo");
    expect(getCloneDirectoryName("/srv/git/repo.git")).toBe("repo");
    expect(getCloneDirectoryName("C:\\src\\repo.git")).toBe("repo");
    expect(getCloneDirectoryName("git@github.com:repo.git")).toBe("repo");
    expect(getCloneDirectoryName("git@forge.example:team/spec#2026.git")).toBe("spec#2026");
    expect(getCloneDirectoryName("forge.example:team#1/spec.git")).toBe("spec");
    expect(getCloneDirectoryName("  https://github.com/owner/repo.git  ")).toBe("repo");
    expect(getCloneDirectoryName("/srv/git/firmware#2.git")).toBe("firmware#2");
    expect(getCloneDirectoryName("~/git/what?.git")).toBe("what?");
    expect(getCloneDirectoryName("../firmware#2.git")).toBe("firmware#2");
    expect(getCloneDirectoryName("C:\\src\\firmware#2.git")).toBe("firmware#2");
    expect(getCloneDirectoryName("github.com:owner/repo.git?ref=main")).toBe("repo");
  });

  it("lays clone folders out like ghq only when asked, and only when the URL is safe", () => {
    expect(getCloneDirectoryPath("git@github.com:owner/repo.git", false)).toBe("repo");
    expect(getCloneDirectoryPath("git@github.com:owner/repo.git", true)).toBe(
      "github.com/owner/repo",
    );
    expect(getCloneDirectoryPath("ssh://git@gitlab.com:2222/group/sub/repo.git", true)).toBe(
      "gitlab.com/group/sub/repo",
    );
    expect(getCloneDirectoryPath("https://github.com/owner/../../repo", true)).toBe("repo");
    expect(getCloneDirectoryPath("/srv/git/repo.git", true)).toBe("repo");
    expect(
      getCloneDirectoryPath(
        "git@ssh.dev.azure.com:v3/org/Project/My%20Repo",
        false,
        "Project/My Repo",
      ),
    ).toBe("My Repo");
    expect(
      getCloneDirectoryLeafName(
        "git@ssh.dev.azure.com:v3/org/Project/My%20Repo",
        true,
        "Project/My Repo",
      ),
    ).toBe("My%20Repo");
    expect(
      getCloneDestinationPath(
        "C:\\Users\\me\\ghq",
        getCloneDirectoryPath("git@github.com:owner/repo.git", true),
      ),
    ).toBe("C:\\Users\\me\\ghq\\github.com\\owner\\repo");
  });

  it("keeps a numeric repository name that sits on a path", () => {
    expect(getCloneDirectoryName("https://github.com/acme/123.git")).toBe("123");
    expect(getCloneDirectoryName("https://github.com/acme/123")).toBe("123");
    expect(getCloneDirectoryName("git@github.com:acme/123.git")).toBe("123");
  });

  it("resolves a native-picker folder like an in-app clone selection", () => {
    const pick = (pickedPath: string, caseSensitive = true) =>
      getCloneDestinationForPickedFolder({
        pickedPath,
        cloneDirectoryName: "repo",
        caseSensitive,
      });

    expect(pick("/Users/me/code")).toBe("/Users/me/code/repo");
    expect(pick("/Users/me/code/")).toBe("/Users/me/code/repo");
    expect(pick("/Users/me/repo")).toBe("/Users/me/repo/");
    expect(pick("/Users/me/Repo")).toBe("/Users/me/Repo/repo");
    expect(pick("C:\\Projects\\Repo", false)).toBe("C:\\Projects\\Repo\\");
    expect(pick("C:\\Projects", false)).toBe("C:\\Projects\\repo");
    expect(pick("/")).toBe("/repo");
  });

  it("finds existing projects by normalized path in the target environment", () => {
    const env = EnvironmentId.make("env");
    const other = EnvironmentId.make("other");
    const projects: EnvironmentProject[] = [
      {
        environmentId: other,
        id: ProjectId.make("same-path-other-env"),
        title: "Other",
        workspaceRoot: "/repo",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
      },
      {
        environmentId: env,
        id: ProjectId.make("project"),
        title: "Repo",
        workspaceRoot: "/repo/",
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
      },
    ];

    expect(findExistingAddProject({ projects, environmentId: env, path: "/repo" })?.id).toBe(
      "project",
    );
  });
});

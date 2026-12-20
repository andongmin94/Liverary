// oxlint-disable effecttsgo/node-builtin-import -- realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeFS from "node:fs";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { RepositoryIdentity } from "@liverary/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@liverary/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const normalizeResolvedPath = (value: string) => value.replaceAll("\\", "/");
const decodeRepositoryIdentity = Schema.decodeUnknownSync(RepositoryIdentity);
const encodeRepositoryIdentity = Schema.encodeUnknownSync(RepositoryIdentity);

// Standard Windows paths cannot end in spaces or contain CR or LF.
const isWindows = HostProcess.Platform.defaultValue() === "win32";
const lineBreakSuffixes = isWindows ? [] : ["\r", "\n"];
const bareLayouts = [
  "bare clone",
  "dot-bare",
  ...lineBreakSuffixes.map((suffix) => `bare clone${suffix}`),
];

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const processRunner = yield* ProcessRunner.ProcessRunner;
    return yield* processRunner.run({
      command: "git",
      args: ["-C", cwd, ...args],
    });
  }).pipe(Effect.provide(ProcessRunner.layer));

it.layer(NodeServices.layer)("RepositoryIdentityResolverLive", (it) => {
  it.effect("normalizes equivalent GitHub remotes into a stable repository identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:LiveraryTools/liverary.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      // Native realpath matches git's long paths when Windows temp dirs use 8.3 names.
      const resolvedIdentityRoot =
        identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
      const resolvedCwd = NodeFS.realpathSync.native(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(normalizeResolvedPath(resolvedCwd));
      expect(identity?.displayName).toBe("LiveraryTools/liverary");
      expect(identity?.provider).toBe("github");
      expect(identity?.owner).toBe("LiveraryTools");
      expect(identity?.name).toBe("liverary");
      expect(yield* resolver.resolve(path.join(cwd, ".git"))).toBeNull();
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("keys a remote behind an SSH host alias by the host ssh config resolves it to", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const aliasDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-ssh-alias-test-",
      });
      const plainDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-ssh-plain-test-",
      });

      yield* git(aliasDir, ["init"]);
      yield* git(aliasDir, ["remote", "add", "origin", "git@github.com-personal:owner/repo.git"]);
      yield* git(plainDir, ["init"]);
      yield* git(plainDir, ["remote", "add", "origin", "git@github.com:owner/repo.git"]);

      const runner = yield* ProcessRunner.ProcessRunner;
      // Stands in for `Host github.com-personal` / `HostName github.com` in ~/.ssh/config.
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            input.command === "ssh" && input.args.includes("-G")
              ? Effect.succeed({
                  stdout: input.args.some((arg) => arg.includes("github.com-personal"))
                    ? "user git\nhostname github.com\nport 22\n"
                    : `hostname ${input.args.at(-1) ?? ""}\nport 22\n`,
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                })
              : runner.run(input),
        }),
      );

      const aliasIdentity = yield* resolver.resolve(aliasDir);
      const plainIdentity = yield* resolver.resolve(plainDir);

      expect(plainIdentity?.canonicalKey).toBe("github.com/owner/repo");
      expect(aliasIdentity?.canonicalKey).toBe(plainIdentity?.canonicalKey);
      expect(aliasIdentity?.locator.remoteUrl).toBe("git@github.com-personal:owner/repo.git");
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("keys a remote by its configured URL when insteadOf rewrites it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-instead-of-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "https://github.com/LiveraryTools/liverary.git"]);
      yield* git(cwd, ["config", "url.https://proxy.example/.insteadOf", "https://github.com/"]);
      yield* git(cwd, ["config", "remote.origin.gh-resolved", "base"]);
      const remotes = yield* git(cwd, ["remote", "-v"]);
      expect(remotes.stdout).toContain("https://proxy.example/LiveraryTools/liverary.git (fetch)");

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(identity?.provider).toBe("github");
      expect(identity?.displayName).toBe("LiveraryTools/liverary");
      expect(identity?.locator).toEqual({
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/LiveraryTools/liverary.git",
      });

      const shorthandCwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-instead-of-shorthand-test-",
      });
      yield* git(shorthandCwd, ["init"]);
      yield* git(shorthandCwd, ["remote", "add", "origin", "gh:LiveraryTools/liverary.git"]);
      yield* git(shorthandCwd, ["config", "url.https://github.com/.insteadOf", "gh:"]);

      const shorthandIdentity = yield* resolver.resolve(shorthandCwd);

      expect(shorthandIdentity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(shorthandIdentity?.provider).toBe("github");
      expect(shorthandIdentity?.locator.remoteUrl).toBe(
        "https://github.com/LiveraryTools/liverary.git",
      );
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("resolves the fetch remote of a partial clone", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-partial-clone-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:LiveraryTools/liverary.git"]);
      yield* git(cwd, [
        "remote",
        "set-url",
        "--push",
        "origin",
        "git@github.com:LiveraryTools/push.git",
      ]);
      yield* git(cwd, ["config", "remote.origin.promisor", "true"]);
      yield* git(cwd, ["config", "remote.origin.partialclonefilter", "blob:none"]);

      const remotes = yield* git(cwd, ["remote", "-v"]);
      expect(remotes.stdout).toContain("(fetch) [blob:none]");

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(identity?.locator.remoteUrl).toBe("git@github.com:LiveraryTools/liverary.git");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("preserves the git root's trailing whitespace when resolving a nested workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-nested-root-test-",
      });
      // A nonbreaking space is a valid trailing path character on Windows as well as POSIX.
      const repoRoot = path.join(root, "repo\u00a0");
      const siblingRoot = path.join(root, "repo");
      const nestedWorkspace = path.join(repoRoot, "packages", "web");

      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* fileSystem.makeDirectory(siblingRoot);
      yield* git(siblingRoot, ["init"]);
      yield* git(siblingRoot, ["remote", "add", "origin", "git@github.com:other/sibling.git"]);
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, [
        "remote",
        "add",
        "origin",
        "git@github.com:LiveraryTools/liverary.git",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(nestedWorkspace);
      const resolvedIdentityRoot =
        identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
      const resolvedRepoRoot = NodeFS.realpathSync.native(repoRoot);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
        normalizeResolvedPath(resolvedRepoRoot),
      );
      expect(decodeRepositoryIdentity(encodeRepositoryIdentity(identity))).toEqual(identity);
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("resolves a remote whose URL contains a space", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-spaced-url-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "ssh://git@git.example.test/team repos/app.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.locator.remoteUrl).toBe("ssh://git@git.example.test/team repos/app.git");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("keeps a login embedded in a remote URL out of the identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-credentials-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, [
        "remote",
        "add",
        "origin",
        "https://me:origin-secret@github.com/me/liverary.git",
      ]);
      yield* git(cwd, [
        "remote",
        "add",
        "upstream",
        "https://x-access-token:upstream-secret@github.com/LiveraryTools/liverary.git?token=query-secret",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.locator.remoteUrl).toBe("https://github.com/LiveraryTools/liverary.git");
      expect(identity?.origin?.remoteUrl).toBe("https://github.com/me/liverary.git");
      expect(JSON.stringify(identity)).not.toContain("secret");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("follows Git past remote URLs that an empty url value cleared", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-cleared-url-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "https://github.com/old-owner/old-repo.git"]);
      yield* git(cwd, ["config", "--add", "remote.origin.url", ""]);
      yield* git(cwd, [
        "config",
        "--add",
        "remote.origin.url",
        "https://github.com/LiveraryTools/liverary.git",
      ]);
      yield* git(cwd, ["config", "url.https://mirror.example/.insteadOf", "https://github.com/"]);
      // Git 2.46+ treats the empty value as a reset; older Git still fetches from the first URL.
      const fetchUrl = (yield* git(cwd, ["remote", "get-url", "origin"])).stdout;

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);
      expect(identity?.canonicalKey).toBe(
        fetchUrl.includes("/old-owner/")
          ? "github.com/old-owner/old-repo"
          : "github.com/liverarytools/liverary",
      );
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("returns the git top-level root path when resolving from a nested workspace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-nested-root-test-",
      });
      const repoRoot = path.join(tempDir, "repo");
      const nestedWorkspace = path.join(repoRoot, "packages", "web");

      yield* fileSystem.makeDirectory(nestedWorkspace, { recursive: true });
      yield* git(repoRoot, ["init"]);
      yield* git(repoRoot, [
        "remote",
        "add",
        "origin",
        "git@github.com:LiveraryTools/liverary.git",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(nestedWorkspace);
      const resolvedIdentityRoot =
        identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);
      const resolvedRepoRoot = NodeFS.realpathSync.native(repoRoot);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
        normalizeResolvedPath(resolvedRepoRoot),
      );
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect.each(bareLayouts)(
    "resolves a %j to its Git directory and the same identity as a checkout",
    (layout) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "liverary-repository-identity-checkout-",
        });
        const parent = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "liverary-repository-identity-bare-",
        });
        const root = path.join(parent, layout);
        yield* fileSystem.makeDirectory(root);
        const bareGitDir = layout === "dot-bare" ? path.join(root, ".bare\u00a0") : root;

        yield* git(checkout, ["init"]);
        yield* git(checkout, [
          "remote",
          "add",
          "origin",
          "git@github.com:LiveraryTools/liverary.git",
        ]);
        yield* git(root, ["init", "--bare", bareGitDir]);
        if (layout === "dot-bare") {
          yield* fileSystem.writeFileString(path.join(root, ".git"), "gitdir: ./.bare\u00a0\n");
        }
        yield* git(root, [
          "--git-dir",
          bareGitDir,
          "remote",
          "add",
          "origin",
          "https://github.com/LiveraryTools/liverary.git",
        ]);

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const checkoutIdentity = yield* resolver.resolve(checkout);
        expect(checkoutIdentity?.canonicalKey).toBe("github.com/liverarytools/liverary");
        const resolvedBareGitDir = NodeFS.realpathSync.native(bareGitDir);
        const projectRoots = layout === "dot-bare" ? [root, bareGitDir] : [root];

        for (const projectRoot of projectRoots) {
          const identity = yield* resolver.resolve(projectRoot);
          const resolvedIdentityRoot =
            identity?.rootPath === undefined ? "" : NodeFS.realpathSync.native(identity.rootPath);

          expect(identity).not.toBeNull();
          expect(identity?.canonicalKey).toBe(checkoutIdentity?.canonicalKey);
          expect(normalizeResolvedPath(resolvedIdentityRoot)).toBe(
            normalizeResolvedPath(resolvedBareGitDir),
          );
        }

        yield* git(root, ["--git-dir", bareGitDir, "remote", "remove", "origin"]);
        for (const projectRoot of projectRoots) {
          expect(yield* resolver.resolve(projectRoot, { refresh: true })).toBeNull();
        }
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect(
    "returns null for non-git, missing and no-remote folders, probing only what can exist",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nonGitDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "liverary-repository-identity-non-git-",
        });
        const gitDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "liverary-repository-identity-no-remote-",
        });

        yield* git(gitDir, ["init"]);

        const runner = yield* ProcessRunner.ProcessRunner;
        const runs: Array<ReadonlyArray<string>> = [];
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.suspend(() => {
                runs.push(input.args);
                return runner.run(input);
              }),
          }),
        );
        const bareProbes = () =>
          runs.filter((args) => args.some((arg) => arg.startsWith("--git-dir=")));

        expect(yield* resolver.resolve(path.join(nonGitDir, "deleted"))).toBeNull();
        expect(runs).toEqual([]);

        expect(yield* resolver.resolve(nonGitDir)).toBeNull();
        expect(bareProbes()).toEqual([]);

        expect(yield* resolver.resolve(gitDir)).toBeNull();
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("keeps a no-remote miss across sweeps until a config file behind it changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const makeRepository = Effect.fnUntraced(function* (name: string) {
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: `liverary-repository-identity-${name}-`,
        });
        yield* git(dir, ["init"]);
        return dir;
      });
      const localDir = yield* makeRepository("local");
      const worktreeConfigDir = yield* makeRepository("worktree-config");
      yield* git(worktreeConfigDir, ["config", "extensions.worktreeConfig", "true"]);
      const globalDir = yield* makeRepository("global");
      const includedDir = yield* makeRepository("included");
      const includedConfig = path.join(includedDir, "remotes.gitconfig");
      yield* fileSystem.writeFileString(includedConfig, "");
      yield* git(includedDir, ["config", "include.path", includedConfig]);
      // Keeps the developer's own Git config out; the global file starts out missing.
      const globalConfig = path.join(globalDir, "home.gitconfig");

      const runner = yield* ProcessRunner.ProcessRunner;
      const runs: Array<ReadonlyArray<string>> = [];
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.suspend(() => {
              runs.push(input.args);
              return runner.run({
                ...input,
                env: { ...input.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
              });
            }),
        }),
      );
      const repositories = [localDir, worktreeConfigDir, globalDir, includedDir];
      const sweep = Effect.forEach(repositories, (dir) => resolver.resolve(dir));

      expect(yield* sweep).toEqual([null, null, null, null]);

      // The stamp cannot cover an included file, so that repository alone asks Git again, with
      // the same two processes as before.
      runs.length = 0;
      yield* TestClock.adjust("2 minutes");
      expect(yield* sweep).toEqual([null, null, null, null]);
      expect(runs.map((args) => args[2])).toEqual(["remote", "config"]);

      yield* git(localDir, ["remote", "add", "origin", "git@github.com:LiveraryTools/local.git"]);
      yield* git(worktreeConfigDir, [
        "config",
        "--worktree",
        "remote.origin.url",
        "git@github.com:LiveraryTools/worktree.git",
      ]);
      yield* git(globalDir, [
        "config",
        "--file",
        globalConfig,
        `includeIf.gitdir:${path.join(yield* fileSystem.realPath(globalDir), ".git").replaceAll("\\", "/")}.path`,
        includedConfig,
      ]);
      yield* git(includedDir, [
        "config",
        "--file",
        includedConfig,
        "remote.origin.url",
        "git@github.com:LiveraryTools/included.git",
      ]);
      yield* TestClock.adjust("2 minutes");
      expect((yield* sweep).map((identity) => identity?.canonicalKey)).toEqual([
        "github.com/liverarytools/local",
        "github.com/liverarytools/worktree",
        "github.com/liverarytools/included",
        "github.com/liverarytools/included",
      ]);
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect("retries a no-remote miss when Git names a relative global config file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-relative-global-",
      });
      yield* git(cwd, ["init"]);

      // Git reads a relative path from the folder it runs in, not from the server's.
      const env = { GIT_CONFIG_GLOBAL: "custom.gitconfig", GIT_CONFIG_NOSYSTEM: "1" };
      const runner = yield* ProcessRunner.ProcessRunner;
      const resolver = yield* RepositoryIdentityResolver.make().pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) => runner.run({ ...input, env: { ...input.env, ...env } }),
        }),
      );
      expect(yield* resolver.resolve(cwd)).toBeNull();

      yield* runner.run({
        command: "git",
        args: [
          "-C",
          cwd,
          "config",
          "--global",
          "remote.origin.url",
          "git@github.com:LiveraryTools/liverary.git",
        ],
        env: { ...process.env, ...env },
      });
      yield* TestClock.adjust("2 minutes");
      expect((yield* resolver.resolve(cwd))?.canonicalKey).toBe(
        "github.com/liverarytools/liverary",
      );
    }).pipe(Effect.provide(ProcessRunner.layer)),
  );

  it.effect.each(["add", "replace"] as const)(
    "refreshes the primary upstream after %s before cache expiry",
    (change) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "liverary-repository-identity-upstream-test-",
        });

        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/liverary.git"]);
        if (change === "replace") {
          yield* git(cwd, [
            "remote",
            "add",
            "upstream",
            "git@github.com:LiveraryTools/previous.git",
          ]);
        }

        const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
        const initialIdentity = yield* resolver.resolve(cwd);
        expect(initialIdentity?.canonicalKey).toBe(
          change === "add" ? "github.com/julius/liverary" : "github.com/liverarytools/previous",
        );

        yield* git(cwd, [
          "remote",
          change === "add" ? "add" : "set-url",
          "upstream",
          "git@github.com:LiveraryTools/liverary.git",
        ]);
        expect(yield* resolver.resolve(cwd)).toEqual(initialIdentity);
        const identity = yield* resolver.resolve(cwd, { refresh: true });

        expect(identity).not.toBeNull();
        expect(identity?.locator.remoteName).toBe("upstream");
        expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
        expect(identity?.displayName).toBe("LiveraryTools/liverary");
        expect(yield* resolver.resolve(cwd)).toEqual(identity);
      }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("reports a fork's own remote as origin next to the upstream identity", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-fork-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/liverary-fork.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:LiveraryTools/liverary.git"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/liverarytools/liverary");
      expect(identity?.displayName).toBe("LiveraryTools/liverary");
      expect(identity?.origin).toEqual({
        canonicalKey: "github.com/julius/liverary-fork",
        remoteUrl: "git@github.com:julius/liverary-fork.git",
        displayName: "julius/liverary-fork",
      });
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("uses the fork as the identity when gh repo set-default points at it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-gh-default-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, ["remote", "add", "origin", "git@github.com:julius/liverary-fork.git"]);
      yield* git(cwd, ["remote", "add", "upstream", "git@github.com:LiveraryTools/liverary.git"]);
      yield* git(cwd, ["config", "remote.origin.gh-resolved", "base"]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity?.canonicalKey).toBe("github.com/julius/liverary-fork");
      expect(identity?.locator.remoteName).toBe("origin");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  it.effect("uses the last remote path segment as the repository name for nested groups", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "liverary-repository-identity-nested-group-test-",
      });

      yield* git(cwd, ["init"]);
      yield* git(cwd, [
        "remote",
        "add",
        "origin",
        "git@gitlab.com:LiveraryTools/platform/liverary.git",
      ]);

      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const identity = yield* resolver.resolve(cwd);

      expect(identity).not.toBeNull();
      expect(identity?.canonicalKey).toBe("gitlab.com/liverarytools/platform/liverary");
      expect(identity?.displayName).toBe("LiveraryTools/platform/liverary");
      expect(identity?.owner).toBe("LiveraryTools");
      expect(identity?.name).toBe("liverary");
    }).pipe(Effect.provide(RepositoryIdentityResolver.layer)),
  );

  // A stalled filesystem (a FUSE mount, a slow disk) makes Git time out. That says nothing about
  // the repository, so it must not read as a confirmed "no identity" that splits a project group.
  it.effect.each([["rev-parse"], ["remote"]] as const)(
    "does not report a timed-out git %s as a resolved folder without a repository",
    ([stalledCommand]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "liverary-repository-identity-timeout-test-",
        });
        yield* git(cwd, ["init"]);
        yield* git(cwd, ["remote", "add", "origin", "git@github.com:LiveraryTools/liverary.git"]);

        const runner = yield* ProcessRunner.ProcessRunner;
        let stalled = false;
        const resolver = yield* RepositoryIdentityResolver.make().pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              stalled && input.command === "git" && input.args.includes(stalledCommand)
                ? Effect.succeed({
                    stdout: "",
                    stderr: "",
                    code: null,
                    timedOut: true,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : runner.run(input),
          }),
        );

        const resolved = yield* resolver.resolve(cwd);
        expect(resolved?.canonicalKey).toBe("github.com/liverarytools/liverary");

        stalled = true;
        const exit = yield* Effect.exit(resolver.resolve(cwd, { refresh: true }));

        expect(
          Exit.isSuccess(exit) && exit.value === null,
          "a Git timeout should not succeed as a confirmed null identity",
        ).toBe(false);
      }).pipe(Effect.provide(ProcessRunner.layer)),
  );
});

import { type VcsRef } from "@liverary/contracts/git";
import { isOriginRefShadowedByLocal, refSearchMatcher } from "@liverary/shared/git";

const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;

export interface GitRefsSnapshot {
  readonly defaultBranch: string | null;
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
  readonly worktreeStamp: string | null;
}

export type RemoteRefsView = "all" | "mixed" | "remote";

export interface RemoteRefsByPriority {
  readonly defaults: ReadonlyArray<VcsRef>;
  readonly rest: ReadonlyArray<VcsRef>;
}

interface SnapshotRefViews {
  readonly localNames: ReadonlySet<string>;
  readonly remotes: Map<RemoteRefsView, RemoteRefsByPriority>;
}

// Derived from a snapshot's own names only, so each entry is collected with its snapshot.
const refViewsBySnapshot = new WeakMap<GitRefsSnapshot, SnapshotRefViews>();

export function snapshotRefViews(snapshot: GitRefsSnapshot): SnapshotRefViews {
  let views = refViewsBySnapshot.get(snapshot);
  if (views === undefined) {
    views = {
      localNames: new Set(snapshot.localBranches.map((ref) => ref.name)),
      remotes: new Map(),
    };
    refViewsBySnapshot.set(snapshot, views);
  }
  return views;
}

// A mixed list follows checkout's precedence for ambiguous short names and hides exact local
// name collisions; a remote-only list hides just the origin short-name matches.
export function partitionRemoteRefs(
  remoteBranches: ReadonlyArray<VcsRef>,
  view: RemoteRefsView,
  localNames: ReadonlySet<string>,
): RemoteRefsByPriority {
  const defaults: Array<VcsRef> = [];
  const rest: Array<VcsRef> = [];
  for (const ref of remoteBranches) {
    if (
      view !== "all" &&
      ((view === "mixed" && localNames.has(ref.name)) ||
        isOriginRefShadowedByLocal(ref, localNames))
    ) {
      continue;
    }
    (ref.isDefault ? defaults : rest).push(ref);
  }
  return { defaults, rest };
}

// Pages the concatenated segments after the optional query filter, counting every match but
// collecting only the requested window.
export function pageRefSegments(input: {
  segments: ReadonlyArray<ReadonlyArray<VcsRef>>;
  query?: string | undefined;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const end = cursor + (input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT);
  const matches = input.query ? refSearchMatcher(input.query) : null;
  const refs: Array<VcsRef> = [];
  let totalCount = 0;
  for (const segment of input.segments) {
    if (matches === null) {
      if (totalCount + segment.length > cursor && totalCount < end) {
        refs.push(...segment.slice(Math.max(cursor - totalCount, 0), end - totalCount));
      }
      totalCount += segment.length;
      continue;
    }
    for (const ref of segment) {
      if (!matches(ref.name)) continue;
      if (totalCount >= cursor && totalCount < end) refs.push(ref);
      totalCount += 1;
    }
  }
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;
  return { refs, nextCursor, totalCount };
}

export function parseWorktreeBranchPaths(stdout: string) {
  const worktreePaths = new Map<string, string>();
  const detachedPaths: string[] = [];
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentDetached = false;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && !currentPrunable) {
      if (currentBranch !== null) worktreePaths.set(currentBranch, currentPath);
      else if (currentDetached) detachedPaths.push(currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentDetached = false;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "detached") {
      currentDetached = true;
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return { worktreePaths, detachedPaths };
}

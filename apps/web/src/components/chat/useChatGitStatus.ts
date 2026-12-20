import { recallCheckoutIsRepo, rememberCheckoutIsRepo } from "../ChatView.logic";
import { type EnvironmentId } from "@liverary/contracts";
import { deriveWorkspaceMutationId } from "@liverary/client-runtime/state/threads";
import { useAtomValue } from "@effect/atom-react";
import { useEffect } from "react";
import { useWorkspaceRevision } from "../../hooks/useWorkspaceRevision";
import { useEnvironmentQueryRefresh } from "../../state/query";
import { revisionedQuery } from "@liverary/client-runtime/state/revisionedQuery";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "../../state/vcs";

export function useChatGitStatus({
  environmentId,
  cwd: gitStatusCwd,
  threadKey,
  unloaded,
  turnItems,
  checkpointCompletedAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly threadKey: string | null;
  readonly unloaded: boolean;
  readonly turnItems: Parameters<typeof deriveWorkspaceMutationId>[0];
  readonly checkpointCompletedAt: Parameters<typeof deriveWorkspaceMutationId>[1];
}) {
  const workspaceMutationId = deriveWorkspaceMutationId(turnItems, checkpointCompletedAt);
  const gitStatusAtom =
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        });
  const workspaceRevision = useWorkspaceRevision({
    threadKey,
    unloaded,
    mutationId: workspaceMutationId,
  });
  // Keyed by environment and checkout so threads sharing a checkout do not resubscribe status.
  const gitStatusRevision =
    workspaceRevision.revision === null || gitStatusCwd === null
      ? undefined
      : `${environmentId}\u0000${gitStatusCwd}\u0000${workspaceRevision.revision}`;
  const gitStatusQuery = {
    data: useAtomValue(
      gitStatusAtom
        ? chatGitStatusAtom(
            workspaceRevision.pending
              ? revisionedQuery(gitStatusAtom, undefined, { startedUnder: gitStatusRevision })
              : revisionedQuery(
                  gitStatusAtom,
                  workspaceMutationId === null ? undefined : gitStatusRevision,
                ),
          )
        : NO_CHAT_GIT_STATUS_ATOM,
    ),
    refresh: useEnvironmentQueryRefresh(gitStatusAtom).refresh,
  };
  const liveIsGitRepo = gitStatusQuery.data?.isRepo;
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- records live git repo status in the session cache read while the status query is unavailable
  useEffect(() => {
    if (gitStatusCwd !== null && liveIsGitRepo !== undefined) {
      rememberCheckoutIsRepo(environmentId, gitStatusCwd, liveIsGitRepo);
    }
  }, [environmentId, gitStatusCwd, liveIsGitRepo]);
  const knownIsGitRepo = liveIsGitRepo ?? recallCheckoutIsRepo(environmentId, gitStatusCwd);
  const isGitRepo = knownIsGitRepo ?? true;
  return { workspaceMutationId, workspaceRevision, gitStatusQuery, knownIsGitRepo, isGitRepo };
}

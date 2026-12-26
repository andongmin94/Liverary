import { recallCheckoutIsRepo, rememberCheckoutIsRepo } from "../ChatView.logic";
import { type EnvironmentId } from "@liverary/contracts";
import { useEffect } from "react";
import { useWorkspaceVisit, useThreadChatGitStatus } from "../../hooks/useWorkspaceRevision";
import { useEnvironmentQueryRefresh } from "../../state/query";
import { vcsEnvironment } from "../../state/vcs";

export function useChatGitStatus({
  environmentId,
  cwd: gitStatusCwd,
  threadKey,
  unloaded,
  detailRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly threadKey: string | null;
  readonly unloaded: boolean;
  readonly detailRef: Parameters<typeof useWorkspaceVisit>[0]["detailRef"];
}) {
  const visit = useWorkspaceVisit({ threadKey, detailRef, unloaded });
  const gitStatusAtom =
    gitStatusCwd === null
      ? null
      : vcsEnvironment.status({
          environmentId,
          input: { cwd: gitStatusCwd },
        });
  const threadWorkspace = { detailRef, visit };
  const gitStatusQuery = {
    data: useThreadChatGitStatus(environmentId, gitStatusCwd, threadWorkspace),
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
  return { threadWorkspace, gitStatusQuery, knownIsGitRepo, isGitRepo };
}

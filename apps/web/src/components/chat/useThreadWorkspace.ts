import type { EnvironmentThreadShell } from "@liverary/client-runtime/state/shell";
import { resolveWorktreeRepositorySelection } from "@liverary/client-runtime/state/thread-repositories";
import { scopedThreadKey, scopeThreadRef } from "@liverary/client-runtime/environment";
import { useState } from "react";
import {
  composerTargetKey,
  type ComposerThreadTarget,
  type DraftSessionState,
  type DraftThreadEnvMode,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useWorktreeRepositoryChoices } from "../../hooks/useWorktreeRepositoryChoices";
import { resolveNewDraftStartFromOrigin } from "../../lib/chatThreadActions";
import { useRememberedWorktreeRepositories } from "../../worktreeRepositoryChoiceStore";
import {
  offersWorkspaceModes,
  resolveEffectiveEnvMode,
  resolveLocalCheckoutBranchMismatch,
} from "../BranchToolbar.logic";
import { resolveSendEnvMode } from "../ChatView.logic";
import { cancelHeldComposerSend } from "./preparingComposerImages";

interface ThreadWorkspaceInput {
  readonly activeThread:
    | Pick<EnvironmentThreadShell, "environmentId" | "id" | "branch" | "worktreePath">
    | undefined;
  readonly activeProject: Parameters<typeof useWorktreeRepositoryChoices>[0];
  readonly activeProjectIsScratch: boolean;
  readonly draftThread: DraftSessionState | null;
  readonly isServerThread: boolean;
  readonly composerDraftTarget: ComposerThreadTarget;
  readonly isPreparingWorktree: boolean;
  readonly envLocked: boolean;
  readonly isGitRepo: boolean;
  readonly currentGitBranch: string | null;
  readonly newWorktreesStartFromOrigin: boolean;
  readonly multipleModels: boolean;
  readonly scheduleComposerFocus: () => void;
}

interface WorkspaceOverride {
  readonly mode?: DraftThreadEnvMode;
  readonly branch?: string | null;
  readonly startFromOrigin?: boolean;
}

export function useThreadWorkspace({
  activeThread,
  activeProject,
  activeProjectIsScratch,
  draftThread,
  isServerThread,
  composerDraftTarget,
  isPreparingWorktree,
  envLocked,
  isGitRepo,
  currentGitBranch,
  newWorktreesStartFromOrigin,
  multipleModels,
  scheduleComposerFocus,
}: ThreadWorkspaceInput) {
  const isLocalDraftThread = !isServerThread && draftThread !== null;
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const [overrides, setOverrides] = useState<Record<string, WorkspaceOverride>>({});
  const key = activeThread
    ? scopedThreadKey(scopeThreadRef(activeThread.environmentId, activeThread.id))
    : null;
  const activeWorktreePath = activeThread?.worktreePath ?? null;
  const derivedEnvMode: DraftThreadEnvMode = resolveEffectiveEnvMode({
    activeWorktreePath,
    hasServerThread: isServerThread,
    draftThreadEnvMode: isLocalDraftThread ? draftThread?.envMode : undefined,
    preparingWorktree: isPreparingWorktree,
  });
  const canOverrideServerThreadEnvMode =
    isServerThread && activeThread?.worktreePath === null && !envLocked;
  if (!canOverrideServerThreadEnvMode && key !== null && overrides[key] !== undefined) {
    const next = { ...overrides };
    delete next[key];
    setOverrides(next);
  }
  const pending = canOverrideServerThreadEnvMode && key !== null ? overrides[key] : undefined;
  // Checkout can resolve after navigation. Capture the original scoped key and merge
  // with the latest choices for that thread without replacing another thread's branch.
  const updateWorkspace = (change: WorkspaceOverride) => {
    if (key === null || !canOverrideServerThreadEnvMode) return;
    setOverrides((current) => ({ ...current, [key]: { ...current[key], ...change } }));
  };
  const setPendingServerThreadBranch = (branch: string | null) => updateWorkspace({ branch });
  const envMode = canOverrideServerThreadEnvMode
    ? (pending?.mode ?? draftThread?.envMode ?? derivedEnvMode)
    : derivedEnvMode;
  const activeThreadBranch =
    pending?.branch !== undefined ? pending.branch : (activeThread?.branch ?? null);
  const startFromOrigin = isLocalDraftThread
    ? (draftThread?.startFromOrigin ?? false)
    : canOverrideServerThreadEnvMode && (pending?.startFromOrigin ?? newWorktreesStartFromOrigin);
  const worktreeRepositoryChoices = useWorktreeRepositoryChoices(activeProject, {
    revalidateOnReturn: isLocalDraftThread || canOverrideServerThreadEnvMode,
  });
  const workspaceModesOffered = offersWorkspaceModes({
    isScratchProject: activeProjectIsScratch,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  const rememberedWorktreeRepositories = useRememberedWorktreeRepositories(activeProject ?? null);
  const sendEnvMode = resolveSendEnvMode({
    requestedEnvMode: envMode,
    isGitRepo,
    tracksGitRepositories: worktreeRepositoryChoices.tracksGitRepositories,
  });
  // Only a new thread's draft holds a choice; anything else leaves it to the server's default.
  const worktreeRepositories = resolveWorktreeRepositorySelection({
    choices: worktreeRepositoryChoices.choices,
    chosen: isLocalDraftThread
      ? (draftThread?.worktreeRepositories ?? rememberedWorktreeRepositories)
      : undefined,
  }).strategyRepositories;
  const localCheckoutBranchMismatch = isServerThread
    ? resolveLocalCheckoutBranchMismatch({
        effectiveEnvMode: envMode,
        activeWorktreePath,
        activeThreadBranch,
        currentGitBranch,
      })
    : null;
  const onEnvModeChange = (mode: DraftThreadEnvMode) => {
    if (multipleModels) return;
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    if (canOverrideServerThreadEnvMode) {
      updateWorkspace({ mode });
      scheduleComposerFocus();
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        envMode: mode,
        workspaceExplicit: true,
        startFromOrigin: resolveNewDraftStartFromOrigin({
          envMode: mode,
          newWorktreesStartFromOrigin,
        }),
        ...(mode === "worktree" && draftThread?.worktreePath ? { worktreePath: null } : {}),
      });
    }
    scheduleComposerFocus();
  };
  const onEnvModeChangeStable = useStableCallback(onEnvModeChange);

  const onStartFromOriginChange = (nextStartFromOrigin: boolean) => {
    cancelHeldComposerSend(composerTargetKey(composerDraftTarget));
    if (canOverrideServerThreadEnvMode) {
      updateWorkspace({ startFromOrigin: nextStartFromOrigin });
      return;
    }
    if (isLocalDraftThread) {
      setDraftThreadContext(composerDraftTarget, {
        startFromOrigin: nextStartFromOrigin,
        workspaceExplicit: true,
      });
    }
  };
  return {
    envMode,
    sendEnvMode,
    workspaceModesOffered,
    worktreeRepositories,
    activeThreadBranch,
    startFromOrigin,
    localCheckoutBranchMismatch,
    canOverrideServerThreadEnvMode,
    setPendingServerThreadBranch,
    onEnvModeChangeStable,
    onStartFromOriginChange,
  };
}

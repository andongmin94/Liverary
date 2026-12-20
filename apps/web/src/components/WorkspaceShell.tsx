import { type ServerLifecycleWelcomePayload } from "@liverary/contracts";
import { scopedProjectKey, scopeProjectRef } from "@liverary/client-runtime/environment";
import { Outlet, useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppSidebarLayout } from "./AppSidebarLayout";
import { CommandPalette } from "./CommandPalette";
import {
  CustomSnoozeDialogHost,
  ThreadWorkspaceDialogHost,
  ThreadHandoffDialogHost,
} from "./LazyRootDialogs";
import { AddProjectToMachineDialogHost } from "./AddProjectToMachineDialog";
import { ThreadGroupDialogHost } from "./ThreadGroupDialog";
import { ThreadPopoutHost } from "./ThreadPopoutHost";
import { ConfirmDialogHost } from "./ConfirmDialogHost";
import { WorktreeLayoutApprovalDialogHost } from "./WorktreeLayoutApprovalDialogHost";
import { DevReplayHost } from "./DevReplayHost";
import { FirstRunGate } from "./onboarding/FirstRunGate";
import { SshPasswordPromptDialog } from "./desktop/SshPasswordPromptDialog";
import { SnapShotCoordinator } from "./desktop/SnapShotCoordinator";
import { DesktopAppActivationCoordinator } from "./desktop/DesktopAppActivationCoordinator";
import { DesktopWebLinkCoordinator } from "./desktop/DesktopWebLinkCoordinator";
import { RunningThreadKeepAlive } from "./desktop/RunningThreadKeepAlive";
import { ReopenClosedViewShortcut } from "./ReopenClosedViewShortcut";
import { ProjectCloneToastCoordinator } from "./ProjectCloneToastCoordinator";
import { ChatGptWelcomeCoordinator } from "./settings/ChatGptWelcomeCoordinator";
import { ThemeEditorHost } from "./settings/ThemeEditorHost";
import { isElectron } from "../env";
import { useClientSettings } from "../hooks/useSettings";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "@liverary/client-runtime/state/project-grouping";
import { useUiStateStore } from "../uiStateStore";
import { useAtomValue } from "@effect/atom-react";
import { primaryServerConfigAtom, primaryServerWelcomeAtom } from "../state/server";
import { readProject } from "../state/entities";

export function WorkspaceShell({
  primaryEnvironmentAuthenticated,
  isWelcome,
  returningFromWelcome,
}: {
  readonly primaryEnvironmentAuthenticated: boolean;
  readonly isWelcome: boolean;
  readonly returningFromWelcome: boolean;
}) {
  const [localEnvironmentDisabled] = useState(isLocalEnvironmentDisabled);
  // Settings can reopen /welcome mid-session, so it mounts everything the app does except the
  // first-run gate and the event router, whose first navigation would leave the page.
  const appHosts = (
    <>
      <DesktopWebLinkCoordinator />
      {isElectron ? <RunningThreadKeepAlive /> : null}
      <SshPasswordPromptDialog />
      <SnapShotCoordinator />
      <ReopenClosedViewShortcut />
      <ConfirmDialogHost />
      <WorktreeLayoutApprovalDialogHost />
      <CustomSnoozeDialogHost />
      <ThreadGroupDialogHost />
      <ThreadHandoffDialogHost />
      <ThreadWorkspaceDialogHost />
      <ProjectCloneToastCoordinator />
      <AddProjectToMachineDialogHost />
      {import.meta.env.DEV && primaryEnvironmentAuthenticated ? <DevReplayHost /> : null}
    </>
  );
  const appShell = (
    <CommandPalette>
      {/* Setup starts with an empty workspace, so the Welcome page has no thread list. */}
      <AppSidebarLayout showSidebar={!isWelcome}>
        <Outlet />
      </AppSidebarLayout>
      <ThreadPopoutHost />
    </CommandPalette>
  );

  return (
    <>
      <ChatGptWelcomeCoordinator />
      {/* Outside the Welcome/app branch: leaving Welcome remounts that subtree, which would drop
          an activation in flight, such as the one that opens a project from Welcome. */}
      {primaryEnvironmentAuthenticated || localEnvironmentDisabled ? (
        <DesktopAppActivationCoordinator />
      ) : null}
      {isWelcome ? (
        <>
          {appHosts}
          {appShell}
        </>
      ) : (
        <FirstRunGate
          enabled={primaryEnvironmentAuthenticated}
          remoteOnly={!primaryEnvironmentAuthenticated}
        >
          {appHosts}
          {primaryEnvironmentAuthenticated ? (
            <EventRouter skipInitialBootstrapNavigation={returningFromWelcome} />
          ) : null}
          {appShell}
        </FirstRunGate>
      )}
      {/* Above both shells and the router, so drafts survive navigation, including to /welcome. */}
      <ThemeEditorHost />
    </>
  );
}

function EventRouter({
  skipInitialBootstrapNavigation,
}: {
  readonly skipInitialBootstrapNavigation: boolean;
}) {
  const navigate = useNavigate();
  const pathname = useLocation({ select: (loc) => loc.pathname });
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const serverConfig = useAtomValue(primaryServerConfigAtom);
  const serverWelcome = useAtomValue(primaryServerWelcomeAtom);
  const readPathname = useEffectEvent(() => pathname);
  const handledBootstrapThreadIdRef = useRef<string | null>(null);
  const skipInitialBootstrapNavigationRef = useRef(skipInitialBootstrapNavigation);

  const handleWelcome = useEffectEvent((payload: ServerLifecycleWelcomePayload | null) => {
    if (!payload) return;

    void (async () => {
      if (!payload.bootstrapProjectId || !payload.bootstrapThreadId) {
        return;
      }
      const bootstrapProject = readProject(
        scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
      );
      const bootstrapProjectKey =
        (bootstrapProject
          ? deriveLogicalProjectKeyFromSettings(bootstrapProject, projectGroupingSettings)
          : null) ??
        (serverConfig?.cwd
          ? derivePhysicalProjectKeyFromPath(payload.environment.environmentId, serverConfig.cwd)
          : null) ??
        scopedProjectKey(
          scopeProjectRef(payload.environment.environmentId, payload.bootstrapProjectId),
        );
      useUiStateStore.getState().setProjectExpanded(bootstrapProjectKey, true);

      if (readPathname() !== "/") {
        return;
      }
      if (skipInitialBootstrapNavigationRef.current) {
        skipInitialBootstrapNavigationRef.current = false;
        handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
        return;
      }
      if (handledBootstrapThreadIdRef.current === payload.bootstrapThreadId) {
        return;
      }
      await navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: payload.environment.environmentId,
          threadId: payload.bootstrapThreadId,
        },
        replace: true,
      });
      handledBootstrapThreadIdRef.current = payload.bootstrapThreadId;
    })().catch(() => undefined);
  });

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- expands the bootstrap project in the UI store and navigates the router on a server welcome
  useEffect(() => {
    handleWelcome(serverWelcome);
  }, [serverWelcome]);

  return null;
}

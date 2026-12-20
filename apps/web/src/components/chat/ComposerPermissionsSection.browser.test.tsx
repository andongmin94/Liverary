import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  type RuntimeMode,
  type ServerConfig,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { environmentCatalog } from "../../connection/catalog";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { environmentProjects } from "../../state/projects";
import { environmentPresentations } from "../../state/presentation";
import type { Project } from "../../types";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { ComposerContextPermissions } from "../ComposerContextPermissions";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { PortalContainerContext } from "../ui/portal-container";
import {
  focusRequestedPermission,
  markOpenToPermissions,
  useComposerMenuProps,
} from "./composerEventScope";
import { ComposerPermissionsSection } from "./ComposerFooterControls";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";
import { useComposerPermissions } from "./useComposerPermissions";

function permissionsFixture(props: Parameters<typeof ContextPermissions>[0] = {}) {
  const managedPolicy: ManagedPolicySummary = {
    organization: "Example",
    lockedSettings: [],
    limits: { maxRuntimeMode: "approval-required" },
  };
  const project = (id: string, environment = "work"): Project => ({
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make(environment),
    title: id,
    workspaceRoot: "/" + id,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...(id === "scratch" ? { isScratch: true } : {}),
    repositoryIdentity:
      id === "solo" || id === "scratch"
        ? null
        : {
            canonicalKey: "github.com/example/repo",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/example/repo.git",
            },
            provider: SourceControlProviderKind.make("github"),
            owner: "example",
            name: "repo",
            displayName: "repo",
          },
  });
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentCatalog.catalogAtom,
        AsyncResult.success({ isReady: true, entries: new Map() }),
        { skipInitialRun: true },
      ),
      Atom.initialValue(
        environmentPresentations.serverConfigsAtom,
        new Map([[EnvironmentId.make("managed"), { managedPolicy } as ServerConfig]]),
      ),
      Atom.initialValue(environmentProjects.projectsAtom, [
        project("solo"),
        project("scratch"),
        project("second", "other"),
        project("first"),
        project("second"),
      ]),
    ],
  });
  // The settings item first reads the project list when the menu opens.
  const unmount = registry.mount(environmentProjects.projectsAtom);
  return {
    [Symbol.dispose]() {
      unmount();
      registry.dispose();
    },
    element: (
      <RegistryContext.Provider value={registry}>
        <ContextPermissions {...props} />
      </RegistryContext.Provider>
    ),
  };
}

const options = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));

// Mirrors the overflow menu, which holds the Permissions section.
function OverflowMenu() {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  const composerMenuProps = useComposerMenuProps();
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Menu onOpenChangeComplete={(open) => focusRequestedPermission(open, triggerRef.current)}>
        <MenuTrigger ref={triggerRef}>More</MenuTrigger>
        <MenuPopup {...composerMenuProps}>
          <ComposerPermissionsSection
            runtimeMode={mode}
            runtimeModeOptions={options}
            onRuntimeModeChange={setMode}
          />
        </MenuPopup>
      </Menu>
      <p role="status">{mode}</p>
    </>
  );
}

it("reaches Permissions with arrow keys, previews, and picks with Enter", async () => {
  await using screen = await render(<OverflowMenu />);
  const trigger = screen.getByRole("button", { name: "More" });
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const supervised = page.getByRole("menuitemradio", { name: "감독" });
  await expect.element(supervised).toHaveFocus();
  await expect
    .element(supervised)
    .toHaveAccessibleDescription("명령 실행과 파일 변경 전에 확인합니다.");

  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "편집 자동 수락" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio", { name: "감독" })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("auto-accept-edits");
  await expect.element(page.getByRole("menuitemradio", { name: "감독" })).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

function ContextPermissions({
  projectId,
  environmentId = EnvironmentId.make("work"),
}: {
  projectId?: ProjectId | undefined;
  environmentId?: EnvironmentId;
}) {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  const permissions = useComposerPermissions({
    environmentId,
    projectId: projectId ?? null,
    runtimeMode: mode,
    provider: {
      instanceId: ProviderInstanceId.make("codex"),
      supportedRuntimeModes: ["approval-required", "full-access"],
    },
    multipleModelSelections: null,
    providerStatuses: [],
    cwd: null,
  });
  return <ComposerContextPermissions permissions={permissions} onRuntimeModeChange={setMode} />;
}

it("opens permissions directly from the context strip and applies a supported mode", async () => {
  using fixture = permissionsFixture();
  await using screen = await render(fixture.element);
  await userEvent.click(screen.getByRole("button", { name: "권한: 전체 액세스" }));
  await expect
    .element(page.getByRole("menuitemradio", { name: "전체 액세스" }))
    .toHaveAttribute("aria-checked", "true");
  await expect
    .element(page.getByRole("menuitemradio", { name: "자동", exact: true }))
    .not.toBeInTheDocument();
  await userEvent.click(page.getByRole("menuitemradio", { name: "감독" }));
  const trigger = screen.getByRole("button", { name: "권한: 감독" });
  await expect.element(trigger).toBeVisible();
  await expect.element(page.getByRole("menuitemradio", { name: "감독" })).not.toBeInTheDocument();
  await userEvent.click(trigger);
  await expect
    .element(page.getByRole("menuitemradio", { name: "감독" }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.keyboard("{Escape}");
  await expect.element(trigger).toHaveFocus();
});

it("keeps the existing mode visible but disabled when a policy lowers the ceiling", async () => {
  using fixture = permissionsFixture({ environmentId: EnvironmentId.make("managed") });
  await using screen = await render(fixture.element);
  await userEvent.click(screen.getByRole("button", { name: "권한: 전체 액세스" }));
  const full = page.getByRole("menuitemradio", { name: "전체 액세스" });
  await expect.element(full).toHaveAttribute("aria-disabled", "true");
  await expect.element(full).toHaveAttribute("aria-checked", "true");
  await userEvent.click(page.getByRole("menuitemradio", { name: "감독" }));
  await expect.element(screen.getByRole("button", { name: "권한: 감독" })).toBeVisible();
});

it.each([
  [undefined, { machine: "work" }],
  [ProjectId.make("scratch"), { machine: "work" }],
  [ProjectId.make("solo"), { machine: "work", project: "work:/solo" }],
  [
    ProjectId.make("second"),
    { machine: "work", project: "github.com/example/repo", checkout: "work:/second" },
  ],
] as const)("opens access settings for the draft project %s", async (projectId, search) => {
  using fixture = permissionsFixture({ projectId });
  await using screen = await render(fixture.element);
  await userEvent.click(screen.getByRole("button", { name: "권한: 전체 액세스" }));
  await userEvent.click(page.getByRole("menuitem", { name: "브라우저 및 컴퓨터 접근 설정" }));
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/browser"));
  expect(screen.router?.state.location.search).toEqual(search);
});

it("focuses the checked permission and navigates with Left and Right arrows in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <OverflowMenu />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const trigger = popoutWindow.document.querySelector<HTMLButtonElement>("button");
  if (trigger === null) throw new Error("expected pop-out menu trigger");
  markOpenToPermissions(trigger);
  await act(async () => {
    trigger.click();
  });

  await vi.waitFor(() => {
    expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Full access");
  });

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowLeft");
  expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Auto");

  await press("ArrowRight");
  expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Full access");
});

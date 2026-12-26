import type { DesktopUpdateState } from "@liverary/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import { SidebarUpdatePill } from "./SidebarUpdatePill";
import type { UpdateEverythingRow } from "./updateEverything.logic";

const mocks = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    version: 0,
    isElectron: true,
    update: null as DesktopUpdateState | null,
    hasUpdates: false,
    newerRelease: false,
    rows: [] as ReadonlyArray<UpdateEverythingRow>,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    notify: () => {
      mocks.version += 1;
      for (const listener of listeners) listener();
    },
  };
});
vi.mock("../../state/desktopUpdate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/desktopUpdate")>()),
  useDesktopUpdateState: (await import("react")).useSyncExternalStore.bind(
    null,
    mocks.subscribe,
    () => mocks.update,
  ),
}));
vi.mock("../../state/publishedRelease", () => ({
  useHasNewerPublishedVersion: (enabled: boolean) => enabled && mocks.newerRelease,
}));
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  get isElectron() {
    return mocks.isElectron;
  },
}));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePullRequestsSupported: () => true,
  useIssuesSupported: () => true,
}));
vi.mock("./useUpdateEverything", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useUpdateEverything: () => {
      useSyncExternalStore(mocks.subscribe, () => mocks.version);
      return {
        hasUpdates: mocks.hasUpdates,
        summary: "Update everything",
        version: null,
        providerCount: 0,
        rows: mocks.rows,
        machines: [],
        restarts: [],
      };
    },
  };
});

function availableUpdate(releaseNotes: DesktopUpdateState["releaseNotes"]): DesktopUpdateState {
  return {
    enabled: true,
    status: "available",
    currentVersion: "0.0.49",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: "0.0.50",
    downloadedVersion: null,
    releaseNotes,
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  };
}

function setup(
  update: DesktopUpdateState | null,
  {
    isElectron = true,
    hasUpdates = false,
    newerRelease = false,
    rows = [],
  }: {
    isElectron?: boolean;
    hasUpdates?: boolean;
    newerRelease?: boolean;
    rows?: ReadonlyArray<UpdateEverythingRow>;
  } = {},
) {
  mocks.isElectron = isElectron;
  mocks.update = update;
  mocks.hasUpdates = hasUpdates;
  mocks.newerRelease = newerRelease;
  mocks.rows = rows;
}

describe("SidebarUpdatePill app updates", () => {
  it.each([false, true])(
    "checks releases without opening source maintenance (portable: %s)",
    async (portable) => {
      const update: DesktopUpdateState = {
        ...availableUpdate([]),
        enabled: !portable,
        status: portable ? "disabled" : "idle",
        manualDownload: portable,
        availableVersion: null,
      };
      setup(update);
      const checkForUpdate = vi.fn().mockResolvedValue({ checked: true, state: update });
      const openExternal = vi.fn().mockResolvedValue(true);
      using _bridge = stubGlobal("desktopBridge", { checkForUpdate, openExternal });
      await using screen = await render(<SidebarUpdatePill />);
      await screen.getByRole("button").click();
      if (portable) {
        expect(openExternal).toHaveBeenCalledWith(
          "https://github.com/andongmin94/Liverary/releases",
        );
        expect(checkForUpdate).not.toHaveBeenCalled();
      } else {
        expect(checkForUpdate).toHaveBeenCalledOnce();
        expect(openExternal).not.toHaveBeenCalled();
      }
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    },
  );
});

describe("SidebarUpdatePill update everything", () => {
  it("names a newer release the portable app has to download by hand", async () => {
    const portable: DesktopUpdateState = {
      ...availableUpdate([]),
      enabled: false,
      status: "disabled",
      manualDownload: true,
      availableVersion: null,
    };
    const openExternal = vi.fn().mockResolvedValue(true);
    using _bridge = stubGlobal("desktopBridge", { openExternal });
    setup(portable, { newerRelease: true });
    await using screen = await render(<SidebarUpdatePill />);
    await screen
      .getByRole("button", { name: "현재 앱보다 새로운 Liverary를 다운로드할 수 있습니다." })
      .click();
    expect(openExternal).toHaveBeenCalledWith("https://github.com/andongmin94/Liverary/releases");
  });

  it("checks this app too when it has no update on offer", async () => {
    const upToDate: DesktopUpdateState = {
      ...availableUpdate([]),
      status: "up-to-date",
      availableVersion: null,
    };
    const checkForUpdate = vi.fn(async () => ({ checked: true, state: upToDate }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(upToDate, { hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByRole("button", { name: "취소" })).toBeVisible();
    expect(checkForUpdate).toHaveBeenCalledOnce();
  });

  it("avoids an empty 0-machine table and disables Update when only skipped machines remain", async () => {
    setup(null, {
      hasUpdates: true,
      rows: [
        {
          environmentId: null,
          label: "Remote box",
          app: null,
          skipped: "not connected",
          providers: [],
        },
      ],
    });
    await using screen = await render(<SidebarUpdatePill />);
    await userEvent.click(screen.getByRole("button", { name: "Update everything" }));

    await expect.element(page.getByText("업데이트할 항목 없음")).toBeVisible();
    await expect.element(page.getByText("1개 건너뜀")).toBeVisible();
    await expect.element(page.getByText("머신 0대를 업데이트할까요?")).not.toBeInTheDocument();
    await expect.element(page.getByRole("table")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "업데이트", exact: true }))
      .toBeDisabled();
  });

  it("still surfaces the update button for remote or provider updates when desktop updates are disabled", async () => {
    const disabled: DesktopUpdateState = {
      ...availableUpdate([]),
      enabled: false,
      status: "disabled",
      availableVersion: null,
      message: "Automatic updates on Linux require the AppImage or the .deb package.",
    };
    const checkForUpdate = vi.fn(async () => ({ checked: false, state: disabled }));
    using _bridge = stubGlobal("desktopBridge", { checkForUpdate });
    setup(disabled, { isElectron: true, hasUpdates: true });
    await using screen = await render(<SidebarUpdatePill />);

    const button = screen.getByRole("button", { name: "Update everything" });
    await expect.element(button).toBeVisible();
    await userEvent.click(button);

    await expect.element(page.getByRole("button", { name: "취소" })).toBeVisible();
    expect(checkForUpdate).not.toHaveBeenCalled();
  });
});

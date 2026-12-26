import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { AtomCommandResult } from "@liverary/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render, stubGlobal } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { AddEnvironmentPrefill } from "~/state/linkedThreadView";
import { AddEnvironmentDialog } from "./AddEnvironmentDialog";
import * as Option from "effect/Option";
import { SshConnectionProfile, SshConnectionTarget } from "@liverary/client-runtime/connection";
import type { DesktopDiscoveredSshHost } from "@liverary/contracts";
import type { EnvironmentPresentation } from "~/state/environments";

const mocks = vi.hoisted(() => ({
  connectSshEnvironment: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(
    async () => AsyncResult.success(undefined),
  ),
  connectPairing: vi.fn<(input: unknown) => Promise<AtomCommandResult<void, Error>>>(async () =>
    AsyncResult.success(undefined),
  ),
  refresh: () => {},
  hosts: [] as ReadonlyArray<DesktopDiscoveredSshHost>,
  resolveSshHost: vi.fn(async (alias: string) => ({
    alias,
    hostname: "bastion.example.com",
    username: "maria",
    port: 2200,
  })),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectSshEnvironment: mocks.connectSshEnvironment as never,
  connectPairing: mocks.connectPairing as never,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: mocks.hosts,
    isPending: false,
    error: null,
    refresh: mocks.refresh,
  })) as never,
}));
vi.mock(import("~/state/server"), async (original) => ({
  ...(await original()),
  primaryServerKeybindingsAtom: Atom.make([]) as never,
}));

function Owner({
  prefill = null,
  savedEnvironments = [],
}: {
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly savedEnvironments?: ReadonlyArray<EnvironmentPresentation>;
}) {
  const [open, setOpen] = useState(prefill !== null);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        prefill={prefill}
        routeTarget={null}
        error={error}
        savedEnvironments={savedEnvironments}
        onOpenChange={setOpen}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

function setup(hosts: ReadonlyArray<DesktopDiscoveredSshHost> = []) {
  mocks.connectSshEnvironment.mockClear();
  mocks.resolveSshHost.mockClear();
  mocks.connectPairing.mockClear();
  mocks.hosts = hosts;
  return stubGlobal("desktopBridge", { resolveSshHost: mocks.resolveSshHost });
}

const remoteCard = () => page.getByRole("button", { name: /원격 링크/ });
const sshCard = () => page.getByRole("button", { name: /^SSH/ });

async function openDialogOnSsh() {
  await userEvent.click(page.getByRole("button", { name: "환경 추가" }));
  await userEvent.click(sshCard());
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "true");
}

async function expectDefaultModeAfterReopen() {
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: "환경 추가" }));
  await expect.element(remoteCard()).toHaveAttribute("aria-pressed", "true");
  await expect.element(sshCard()).toHaveAttribute("aria-pressed", "false");
  await expect.element(page.getByPlaceholder("backend.example.com")).toBeInTheDocument();
}

describe("AddEnvironmentDialog", () => {
  it.each([
    {
      name: "the configured SSH port",
      selected: /devbox/,
      alias: "devbox",
      port: 2200,
      savedPort: null,
    },
    {
      name: "the selected port among two known endpoints",
      selected: /bastion\.example\.com:2223/,
      alias: "bastion.example.com",
      port: 2223,
      savedPort: null,
    },
    {
      name: "another known port on an already saved host",
      selected: /bastion\.example\.com:2223/,
      alias: "bastion.example.com",
      port: 2223,
      savedPort: 2222,
    },
    {
      name: "an IPv6 endpoint distinct from an address ending with the port digits",
      selected: /2001:db8::1\s*\[2001:db8::1\]:2222/,
      alias: "2001:db8::1",
      port: 2222,
      savedPort: null,
    },
  ])("connects a suggestion using $name", async ({ selected, alias, port, savedPort }) => {
    using _bridge = setup([
      {
        alias: "2001:db8::1:2222",
        hostname: "2001:db8::1:2222",
        username: null,
        port: null,
        source: "known-hosts",
      },
      {
        alias: "2001:db8::1",
        hostname: "2001:db8::1",
        username: null,
        port: 2222,
        source: "known-hosts",
      },
      {
        alias: "devbox",
        hostname: "bastion.example.com",
        username: null,
        port: null,
        source: "ssh-config",
      },
      ...[2222, 2223].map((port): DesktopDiscoveredSshHost => ({
        alias: "bastion.example.com",
        hostname: "bastion.example.com",
        username: null,
        port,
        source: "known-hosts",
      })),
    ]);
    const environmentId = EnvironmentId.make("saved-bastion");
    const connection = { environmentId, connectionId: "ssh-bastion", label: "Bastion" };
    const savedEnvironments: ReadonlyArray<EnvironmentPresentation> =
      savedPort === null
        ? []
        : [
            {
              environmentId,
              label: "Bastion",
              displayUrl: null,
              pinned: false,
              entry: {
                target: new SshConnectionTarget(connection),
                profile: Option.some(
                  new SshConnectionProfile({
                    ...connection,
                    target: {
                      alias: "bastion.example.com",
                      hostname: "bastion.example.com",
                      username: "maria",
                      port: savedPort,
                    },
                  }),
                ),
                enabled: true,
              },
              connection: { phase: "connected", error: null, traceId: null },
              serverConfig: null,
              refusedRouteIds: [],
            },
          ];
    await using _screen = await render(<Owner savedEnvironments={savedEnvironments} />);

    await openDialogOnSsh();
    await userEvent.click(page.getByPlaceholder("호스트 검색 또는 devbox 입력"));
    if (savedPort !== null) {
      await expect
        .element(page.getByRole("option", { name: /bastion\.example\.com:2222/ }))
        .not.toBeInTheDocument();
    }
    await userEvent.click(page.getByRole("option", { name: selected }));
    await vi.waitFor(() => {
      expect(mocks.connectSshEnvironment).toHaveBeenCalledExactlyOnceWith({
        label: "",
        target: { alias, hostname: "bastion.example.com", username: "maria", port },
      });
    });
  });

  it("pairs with a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.fill(page.getByPlaceholder("PAIRCODE"), "PAIRCODE");
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "환경 추가" }));

    await vi.waitFor(() => expect(mocks.connectPairing).toHaveBeenCalledOnce());
    expect(mocks.connectPairing.mock.calls[0]![0]).toMatchObject({ expectedEnvironmentId: vm });
  });

  it("connects over SSH to a machine chosen elsewhere only if it answers as that machine", async () => {
    using _bridge = setup();
    const vm = EnvironmentId.make("vm");
    await using _screen = await render(
      <Owner prefill={{ environmentId: vm, label: "vm", host: "vm.example.ts.net" }} />,
    );

    await userEvent.click(sshCard());
    await userEvent.fill(page.getByPlaceholder("호스트 검색 또는 devbox 입력"), "devbox");
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "환경 추가" }));

    await vi.waitFor(() => expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce());
    expect(mocks.connectSshEnvironment.mock.calls[0]![0]).toMatchObject({
      expectedEnvironmentId: vm,
    });
  });

  it("reopens on Remote link after adding an SSH environment", async () => {
    using _bridge = setup();
    await using _screen = await render(<Owner />);

    await openDialogOnSsh();
    await userEvent.fill(page.getByPlaceholder("호스트 검색 또는 devbox 입력"), "devbox");
    await userEvent.click(page.getByRole("dialog").getByRole("button", { name: "환경 추가" }));
    expect(mocks.connectSshEnvironment).toHaveBeenCalledOnce();

    await expectDefaultModeAfterReopen();
  });
});

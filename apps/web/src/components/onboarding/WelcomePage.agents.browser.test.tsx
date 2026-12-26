import { RegistryContext } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  type AuthSessionState,
} from "@liverary/contracts/auth";
import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@liverary/contracts/providerInstance";
import type { ProviderAuthState, ProviderInstallState } from "@liverary/contracts/providerSetup";
import type { ServerProvider } from "@liverary/contracts/server";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { userEvent } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { act, render } from "../../../test/render";

type SessionResult = AsyncResult.AsyncResult<AuthSessionState, Error>;
type Live<A> = Atom.Writable<AsyncResult.AsyncResult<A | null, never>>;
const state = vi.hoisted(() => ({
  session: null as unknown,
  providers: null as unknown,
  config: null as unknown,
  installs: new Map<string, unknown>(),
  auths: new Map<string, unknown>(),
  refreshProviders: vi.fn(),
  mutateProviderInstance: vi.fn(),
  startProviderInstall: vi.fn(),
  cancelProviderInstall: vi.fn(),
  startProviderAuth: vi.fn(),
  respondProviderAuth: vi.fn(),
  completeProviderAuth: vi.fn(),
  cancelProviderAuth: vi.fn(),
  openTerminal: vi.fn(),
  writeTerminal: vi.fn(),
  closeTerminal: vi.fn(),
  openExternal: vi.fn(),
}));

vi.mock(import("@liverary/client-runtime/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    createEnvironmentSessionAtoms: ((runtime: never) => ({
      ...actual.createEnvironmentSessionAtoms(runtime),
      sessionStateAtom: () => state.session,
    })) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentIdentities: (() => [{ environmentId: "primary", label: "primary" }]) as never,
  usePrimaryEnvironmentId: (() => "primary") as never,
}));
vi.mock(import("../../localApi"), async (original) => ({
  ...(await original()),
  ensureLocalApi: (() => ({ shell: { openExternal: state.openExternal } })) as never,
}));
// Each instance's install and sign-in stream, which a test drives by setting its atom.
function liveAtom(map: Map<string, unknown>, instanceId: string) {
  let atom = map.get(instanceId);
  if (atom === undefined) {
    atom = Atom.make(AsyncResult.success(null)).pipe(Atom.keepAlive);
    map.set(instanceId, atom);
  }
  return atom;
}
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  type Target = { input: { instanceId: string } };
  return {
    ...actual,
    environmentProvidersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => state.providers) as never,
      configValueAtom: (() => state.config) as never,
      providerInstallState: ((target: Target) =>
        liveAtom(state.installs, target.input.instanceId)) as never,
      providerAuthState: ((target: Target) =>
        liveAtom(state.auths, target.input.instanceId)) as never,
      refreshProviders: "refreshProviders" as never,
      mutateProviderInstance: "mutateProviderInstance" as never,
      startProviderInstall: "startProviderInstall" as never,
      cancelProviderInstall: "cancelProviderInstall" as never,
      startProviderAuth: "startProviderAuth" as never,
      respondProviderAuth: "respondProviderAuth" as never,
      completeProviderAuth: "completeProviderAuth" as never,
      cancelProviderAuth: "cancelProviderAuth" as never,
    },
  };
});
vi.mock(import("../../state/terminal"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    terminalEnvironment: {
      ...actual.terminalEnvironment,
      open: "openTerminal",
      write: "writeTerminal",
      close: "closeTerminal",
    } as never,
  };
});
vi.mock(import("../ThreadTerminalDrawer"), async (original) => ({
  ...(await original()),
  TerminalViewport: () => <div />,
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: string) =>
    typeof command === "string"
      ? state[command as keyof typeof state]
      : vi.fn().mockResolvedValue(AsyncResult.success(undefined))) as never,
}));

import { createLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { WelcomePage } from "./WelcomePage";

const primaryId = EnvironmentId.make("primary");
const CAN_SET_UP = { canInstall: true, canAuthenticate: true } as const;
const NO_CHATGPT_CONNECTION = /ChatGPT로 로그인|ChatGPT로 계속|ChatGPT 계정/;

function agent(
  id: "claudeAgent" | "codex" | "antigravity",
  displayName: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(id),
    displayName,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    setup: CAN_SET_UP,
    ...overrides,
  };
}
const notInstalled = { installed: false, status: "error", auth: { status: "unknown" } } as const;
const signedOut = { status: "error", auth: { status: "unauthenticated" } } as const;

function install(overrides: Partial<ProviderInstallState>): ProviderInstallState {
  return {
    driver: ProviderDriverKind.make("codex"),
    operationId: "install",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    canRemove: false,
    message: null,
    ...overrides,
  };
}

function signIn(instanceId: string, overrides: Partial<ProviderAuthState>): ProviderAuthState {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    phase: "waiting",
    flowId: `${instanceId}-flow`,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    methods: [],
    ...overrides,
  };
}

const setProviders = (providers: ReadonlyArray<ServerProvider>) =>
  appAtomRegistry.set(state.providers as Atom.Writable<ReadonlyArray<ServerProvider>>, providers);
const setInstall = (instanceId: string, value: ProviderInstallState) =>
  appAtomRegistry.set(
    liveAtom(state.installs, instanceId) as Live<ProviderInstallState>,
    AsyncResult.success(value),
  );
const setAuth = (instanceId: string, value: ProviderAuthState) =>
  appAtomRegistry.set(
    liveAtom(state.auths, instanceId) as Live<ProviderAuthState>,
    AsyncResult.success(value),
  );

function pageText() {
  return document.body.textContent ?? "";
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

function screenInput(label: string) {
  const found = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!found) throw new Error(`Missing input: ${label}`);
  return found;
}

async function click(label: string) {
  const target = button(label);
  expect(target.disabled).toBe(false);
  await act(async () => target.click());
}

// The mocked modules read `state`, so every test starts by replacing all of it.
// Antigravity is off until turned on; these computers have it on unless a test says otherwise.
const ANTIGRAVITY_ON = {
  [ProviderInstanceId.make("antigravity")]: {
    driver: ProviderDriverKind.make("antigravity"),
    enabled: true,
  },
};

function setup(
  providers: ReadonlyArray<ServerProvider>,
  providerInstances: object = ANTIGRAVITY_ON,
) {
  const session: AuthSessionState = {
    authenticated: true,
    scopes: [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthProvidersManageScope,
      AuthTerminalOperateScope,
    ],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "liverary_session",
    },
  };
  state.session = Atom.make<SessionResult>(AsyncResult.success(session)).pipe(Atom.keepAlive);
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>(providers).pipe(Atom.keepAlive);
  state.config = Atom.make({
    cwd: "/Users/dev",
    environment: { platform: { os: "darwin" } },
    keybindings: [],
    settings: { providerInstances, projectSettingsOverrides: {} },
  }).pipe(Atom.keepAlive);
  state.installs.clear();
  state.auths.clear();
  const ok = AsyncResult.success(undefined);
  for (const command of [
    state.refreshProviders,
    state.mutateProviderInstance,
    state.cancelProviderInstall,
    state.respondProviderAuth,
    state.completeProviderAuth,
    state.cancelProviderAuth,
    state.openTerminal,
    state.writeTerminal,
    state.closeTerminal,
  ]) {
    command.mockReset().mockResolvedValue(ok);
  }
  state.startProviderInstall
    .mockReset()
    .mockImplementation(async ({ input }: { input: { instanceId: string } }) => {
      const started = install({ operationId: `${input.instanceId}-install` });
      setInstall(input.instanceId, started);
      return AsyncResult.success(started);
    });
  state.startProviderAuth.mockReset();
  state.openExternal.mockReset().mockResolvedValue(undefined);
}

// Each sign-in starts with the interaction the test gives that agent.
function signInsStartWith(interactions: Record<string, Partial<ProviderAuthState>>) {
  state.startProviderAuth.mockImplementation(
    async ({ input }: { input: { instanceId: string } }) => {
      const started = signIn(input.instanceId, interactions[input.instanceId] ?? {});
      setAuth(input.instanceId, started);
      return AsyncResult.success(started);
    },
  );
}

async function mountWelcome() {
  return render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <WelcomePage environmentId={primaryId} onDone={() => {}} />
    </RegistryContext.Provider>,
  );
}

const claudeBrowser = (acceptsCallback: boolean): Partial<ProviderAuthState> => ({
  methods: [
    { id: "claudeai", name: "Claude subscription", description: null, type: "agent" },
    { id: "console", name: "Anthropic Console", description: null, type: "agent" },
    { id: "sso", name: "Single sign-on", description: null, type: "agent" },
  ],
  interaction: {
    type: "browser",
    id: "browser",
    url: "https://claude.ai/oauth/authorize?code=true",
    requiresConsent: false,
    acceptsCallback,
  },
});
const codexDeviceCode: Partial<ProviderAuthState> = {
  interaction: {
    type: "deviceCode",
    id: "device",
    url: "https://auth.openai.com/codex/device",
    userCode: "K7QF-2MXD",
  },
};

it("starts with three closed rows, then installs every agent at once and opens the first", async () => {
  setup([
    agent("antigravity", "Antigravity", notInstalled),
    agent("codex", "Codex", notInstalled),
    agent("claudeAgent", "Claude Code", notInstalled),
  ]);
  await using _screen = await mountWelcome();

  expect(pageText()).toContain(
    "에이전트를 설정하세요. 설치하고, 로그인하고, 코드를 붙여 넣으세요.",
  );
  const names = [...document.querySelectorAll("span.font-medium")].map((node) => node.textContent);
  expect(names.slice(0, 3)).toEqual(["Claude Code", "Codex", "Antigravity"]);
  expect(state.startProviderInstall).not.toHaveBeenCalled();

  await click("모두 설정");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledTimes(3));
  expect(pageText()).toContain("Claude Code 설치");
  expect(pageText()).toContain("1/2단계");
  await act(async () => {
    setInstall(
      "codex",
      install({ operationId: "codex-install", downloadedBytes: 96e6, totalBytes: 160e6 }),
    );
  });
  // Codex waits its turn, and its row still shows its install.
  expect(pageText()).toContain("설치 중 · 160MB 중 96MB");
  await click("명령 보기");
  expect(pageText()).toContain("curl -fsSL https://claude.ai/install.sh | bash");
  expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
});

it("signs in to Claude Code with a pasted code, opening claude.ai only when asked", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", notInstalled),
    agent("antigravity", "Antigravity", notInstalled),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  expect(state.startProviderAuth.mock.calls[0]![0].input).toEqual({
    instanceId: "claudeAgent",
    callbackMode: "client",
  });
  await vi.waitFor(() => expect(pageText()).toContain("2/3단계"));
  expect(pageText()).toContain("설치됨 · 1.0.0");
  expect(pageText()).toContain("새 탭에서 claude.ai을(를) 엽니다.");
  expect(state.openExternal).not.toHaveBeenCalled();
  expect(state.startProviderInstall).not.toHaveBeenCalled();

  await click("claude.ai 열기");
  expect(state.openExternal).toHaveBeenCalledWith("https://claude.ai/oauth/authorize?code=true");
  expect(pageText()).toContain("claude.ai 열림");
  expect(pageText()).toContain("3/3단계");
  await userEvent.type(screenInput("claude.ai의 코드"), "pasted-code#state");
  await click("완료");
  expect(state.completeProviderAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: {
      instanceId: "claudeAgent",
      flowId: "claudeAgent-flow",
      callbackUrl: "pasted-code#state",
    },
  });

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setProviders([
      agent("claudeAgent", "Claude Code", { auth: { status: "authenticated", label: "Max plan" } }),
      agent("codex", "Codex", notInstalled),
      agent("antigravity", "Antigravity", notInstalled),
    ]);
  });
  expect(pageText()).toContain("준비되었습니다. 에이전트 1개 준비됨.");
  expect(pageText()).toContain("Max plan");
  expect(state.openExternal).toHaveBeenCalledOnce();
});

it("offers a copyable sign-in link when the browser blocks the pop-up", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  state.openExternal.mockImplementation(createLocalApi().shell.openExternal);
  await using _screen = await mountWelcome();
  using _blockedPopup = vi.spyOn(window, "open").mockReturnValue(null);
  using writeText = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Denied."));
  using _execCommand = vi.spyOn(document, "execCommand").mockReturnValue(false);
  using copyFailed = vi.spyOn(console, "error").mockImplementation(() => {});

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(pageText()).toContain("새 탭에서 claude.ai을(를) 엽니다."));
  await click("claude.ai 열기");
  await vi.waitFor(() => expect(pageText()).toContain("로그인 페이지를 열 수 없습니다."));
  await click("링크 복사");
  await vi.waitFor(() => expect(copyFailed).toHaveBeenCalled());
  expect(document.querySelector('input[aria-label="claude.ai의 코드"]')).toBeNull();

  writeText.mockResolvedValue(undefined);
  await click("링크 복사");
  await vi.waitFor(() => screenInput("claude.ai의 코드"));
  expect(writeText).toHaveBeenLastCalledWith("https://claude.ai/oauth/authorize?code=true");
  // The row still says what to do with the copied link.
  expect(pageText()).toContain("링크를 복사해 브라우저에서 여세요.");
  expect(pageText()).not.toContain("claude.ai 열림");
});

it("opens the next agent once one is ready: a device code for Codex", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", signedOut),
    agent("antigravity", "Antigravity"),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true), codex: codexDeviceCode });
  await using _screen = await mountWelcome();

  await click("모두 설정");
  await vi.waitFor(() => expect(pageText()).toContain("claude.ai에서 로그인"));
  expect(pageText()).toContain("설치됨 · 다음 차례");
  expect(state.startProviderAuth).toHaveBeenCalledOnce();

  await act(async () => {
    setAuth("claudeAgent", signIn("claudeAgent", { phase: "succeeded" }));
    setProviders([
      agent("claudeAgent", "Claude Code"),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]);
  });
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(pageText()).toContain("K7QF-2MXD"));
  expect(pageText()).toContain("코드 복사");
  await click("코드 복사");
  expect(pageText()).toContain("auth.openai.com에서 입력");
  expect(pageText()).toContain("처음이신가요? ChatGPT 보안 설정에서 기기 코드 로그인을 켜세요.");
  expect(state.openExternal).not.toHaveBeenCalled();
  await click("auth.openai.com 열기");
  expect(state.openExternal).toHaveBeenCalledWith("https://auth.openai.com/codex/device");
  expect(pageText()).toContain("완료되면 이 페이지가 업데이트됩니다.");
  expect(pageText()).not.toMatch(NO_CHATGPT_CONNECTION);
});

it("has two steps when the sign-in page finishes the sign-in on this machine", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(false) });
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(pageText()).toContain("2/2단계"));
  expect(pageText()).not.toContain("코드 붙여 넣기");
  await click("claude.ai 열기");
  expect(pageText()).toContain("claude.ai에서 로그인을 마치세요.");
});

it("shows why an install failed and tries again on Retry", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledOnce());
  await act(async () =>
    setInstall(
      "claudeAgent",
      install({ operationId: "claudeAgent-install", phase: "failed", message: "No network." }),
    ),
  );
  await vi.waitFor(() => expect(pageText()).toContain("No network."));
  await click("다시 시도");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledTimes(2));
});

it("offers the server's other sign-in methods and a terminal, and restarts with the one picked", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(pageText()).toContain("claude.ai에서 로그인"));
  expect(pageText()).not.toContain("Anthropic Console");
  await click("다른 로그인 방법");
  button("통합 로그인(SSO)");
  button("터미널 사용");
  await click("Anthropic Console");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  expect(state.cancelProviderAuth).toHaveBeenCalledOnce();
  expect(state.startProviderAuth.mock.calls[1]![0].input.methodId).toBe("console");
});

it("stops a sign-in that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startProviderAuth.mockReturnValue(started.promise);
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  await click("설정 취소: Claude Code");
  expect(state.cancelProviderAuth).not.toHaveBeenCalled();
  await act(async () => started.resolve(AsyncResult.success(signIn("claudeAgent", {}))));
  await vi.waitFor(() =>
    expect(state.cancelProviderAuth).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
    }),
  );
});

it("keeps the sign-in a second Set up was given when the cancelled start answers late", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  state.startProviderAuth.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledOnce());
  await click("설정 취소: Claude Code");
  await click("Claude Code 설정");
  await vi.waitFor(() => expect(state.startProviderAuth).toHaveBeenCalledTimes(2));
  // The server gives the running flow to both starts.
  const flow = AsyncResult.success(signIn("claudeAgent", {}));
  await act(async () => first.resolve(flow));
  await act(async () => second.resolve(flow));
  expect(state.cancelProviderAuth).not.toHaveBeenCalled();
});

it("stops an install that was still starting when setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", notInstalled), agent("codex", "Codex")]);
  const started = Promise.withResolvers<unknown>();
  state.startProviderInstall.mockReturnValueOnce(started.promise);
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalledOnce());
  await click("설정 취소: Claude Code");
  expect(state.cancelProviderInstall).not.toHaveBeenCalled();
  await act(async () =>
    started.resolve(AsyncResult.success(install({ operationId: "claudeAgent-install" }))),
  );
  await vi.waitFor(() =>
    expect(state.cancelProviderInstall).toHaveBeenCalledWith({
      environmentId: primaryId,
      input: { instanceId: "claudeAgent", operationId: "claudeAgent-install" },
    }),
  );
});

it("shows why an install could not start, and never treats or stops another instance's install as its own", async () => {
  setup([agent("codex", "Codex", notInstalled), agent("claudeAgent", "Claude Code")]);
  const busy = "Another Codex install is running on this computer. Try again when it finishes.";
  state.startProviderInstall.mockResolvedValueOnce(
    AsyncResult.failure(Cause.fail(new Error(busy))),
  );
  await using _screen = await mountWelcome();

  // The driver's install stream shows an install another Codex instance started.
  await act(async () => setInstall("codex", install({ operationId: "codex-work-install" })));
  expect(pageText()).not.toMatch(/설치 중|설치하는 중/);
  await click("Codex 설정");
  await vi.waitFor(() => expect(pageText()).toContain(busy));
  expect(pageText()).not.toMatch(/설치 중|설치하는 중/);
  button("다시 시도");
  await click("설정 취소: Codex");
  await act(async () => {});
  expect(state.cancelProviderInstall).not.toHaveBeenCalled();
});

it("leaves the install step when Antigravity's install stream goes back to its managed runtime", async () => {
  setup([agent("antigravity", "Antigravity", notInstalled), agent("claudeAgent", "Claude Code")]);
  signInsStartWith({});
  await using _screen = await mountWelcome();

  await click("Antigravity 설정");
  await vi.waitFor(() => expect(state.startProviderInstall).toHaveBeenCalled());
  state.refreshProviders.mockClear();
  // The operation's own end never reaches the page: the stream shows the managed runtime again.
  await act(async () => setInstall("antigravity", install({ operationId: null, phase: "idle" })));
  await vi.waitFor(() => expect(state.refreshProviders).toHaveBeenCalled());
  expect(pageText()).not.toMatch(/설치 중|설치하는 중/);
  expect(state.startProviderAuth).not.toHaveBeenCalled();
  await act(async () =>
    setProviders([
      agent("antigravity", "Antigravity", signedOut),
      agent("claudeAgent", "Claude Code"),
    ]),
  );
  // The sign-in step is current: it starts by itself.
  await vi.waitFor(() =>
    expect(state.startProviderAuth.mock.calls[0]?.[0].input.instanceId).toBe("antigravity"),
  );
});

it("keeps a sign-in handed to a terminal from starting again by itself", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex", signedOut)]);
  // Welcome reopens while a sign-in it started earlier still runs.
  setAuth("claudeAgent", signIn("claudeAgent", claudeBrowser(true)));
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(pageText()).toContain("claude.ai에서 로그인"));
  await click("다른 로그인 방법");
  await click("터미널 사용");
  expect(state.cancelProviderAuth).toHaveBeenCalledWith({
    environmentId: primaryId,
    input: { instanceId: "claudeAgent", flowId: "claudeAgent-flow" },
  });
  await act(async () => setAuth("claudeAgent", signIn("claudeAgent", { phase: "cancelled" })));
  await vi.waitFor(() => expect(pageText()).toContain("로그인이 중지되었습니다."));
  expect(state.startProviderAuth).not.toHaveBeenCalled();
  button("다시 시작");
  // Set up all queues Codex behind it; Claude Code's sign-in still waits for a click.
  await click("모두 설정");
  expect(pageText()).toContain("로그인이 중지되었습니다.");
  expect(state.startProviderAuth).not.toHaveBeenCalled();
});

it("offers Set up again for a finished agent whose status changes, keeping the open one", async () => {
  setup([
    agent("claudeAgent", "Claude Code", signedOut),
    agent("codex", "Codex", signedOut),
    agent("antigravity", "Antigravity"),
  ]);
  signInsStartWith({ claudeAgent: claudeBrowser(true), codex: codexDeviceCode });
  await using _screen = await mountWelcome();

  await click("모두 설정");
  await vi.waitFor(() => expect(pageText()).toContain("claude.ai에서 로그인"));
  await act(async () =>
    setProviders([
      agent("claudeAgent", "Claude Code"),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]),
  );
  await vi.waitFor(() => expect(pageText()).toContain("K7QF-2MXD"));
  await act(async () =>
    setProviders([
      agent("claudeAgent", "Claude Code", signedOut),
      agent("codex", "Codex", signedOut),
      agent("antigravity", "Antigravity"),
    ]),
  );
  expect(pageText()).toContain("K7QF-2MXD");
  button("Claude Code 설정");
});

it("does not restart a sign-in with another method once setup is cancelled", async () => {
  setup([agent("claudeAgent", "Claude Code", signedOut), agent("codex", "Codex")]);
  signInsStartWith({ claudeAgent: claudeBrowser(true) });
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await vi.waitFor(() => expect(pageText()).toContain("claude.ai에서 로그인"));
  const stopped = Promise.withResolvers<unknown>();
  state.cancelProviderAuth.mockReturnValue(stopped.promise);
  await click("다른 로그인 방법");
  await click("Anthropic Console");
  await click("설정 취소: Claude Code");
  await act(async () => stopped.resolve(AsyncResult.success(undefined)));
  expect(state.startProviderAuth).toHaveBeenCalledOnce();
});

it("signs in through the terminal on a server that cannot sign in for the user", async () => {
  setup([
    agent("claudeAgent", "Claude Code", { ...signedOut, setup: undefined }),
    agent("codex", "Codex"),
  ]);
  await using _screen = await mountWelcome();

  await click("Claude Code 설정");
  await click("터미널 열기");
  await vi.waitFor(() => expect(state.writeTerminal).toHaveBeenCalledOnce());
  expect(state.writeTerminal.mock.calls[0]![0].input.data).toBe("claude auth login");
  expect(state.startProviderAuth).not.toHaveBeenCalled();
});

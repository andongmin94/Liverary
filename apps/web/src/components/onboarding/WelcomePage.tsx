import { useEnvironments } from "../../state/environments";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerConfig,
  ServerProvider,
} from "@liverary/contracts";
import { vendorCliInstallCommand } from "@liverary/shared/vendorCliInstall";
import { scopeThreadRef } from "@liverary/client-runtime/environment";
import { resolveProviderInstanceDisplayName as agentName } from "@liverary/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@liverary/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  isManagedDriverAllowed,
  ThreadId,
} from "@liverary/contracts";
import { Link, useBlocker } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { ChevronDownIcon, PlusIcon, TerminalIcon } from "lucide-react";
import { T, useGT, useMessages, Var, plural, part } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../../appearanceFonts";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { completeOnboarding } from "../../onboarding/firstRun";
import { resolveOnboardingProviderLoginCommand } from "../../onboarding/providerReadiness.logic";
import {
  groupWelcomeAgents,
  isBrokenVersion,
  isFirstClassAgentDriver,
  turnedOnInstance,
  welcomeAgentState,
} from "../../onboarding/welcomePage.logic";
import { openSetupAgent, welcomeSetupStep } from "../../onboarding/welcomeSetup.logic";
import { randomUUID } from "../../lib/utils";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentProvidersIgnoringCheckedAtAtom, serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useThreadRunningTerminalIds } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { getProviderMessageDetail, getProviderSummary } from "../settings/providerStatus";
import { useDesktopCliCommand } from "../settings/CliCommandSettingsRow";
import { TerminalViewport } from "../ThreadTerminalDrawer";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  AgentRowLayout,
  ReadyMark,
  RowIcon,
  SetupAgentRow,
  useWelcomeSetup,
} from "./WelcomeAgentSetup";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { cn } from "../../lib/utils";

const AGENT_ONBOARDING_THREAD_ID = ThreadId.make("onboarding-agent-setup");

/**
 * First-run page for one computer: its agents and shared conversations.
 */
export function WelcomePage({
  environmentId,
  onDone,
  onCancel,
  setupInstanceId,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDone: () => void | Promise<void>;
  readonly onCancel?: (() => void) | undefined;
  // An agent to start setting up on arrival, such as from a chat banner's Set up button.
  readonly setupInstanceId?: ProviderInstanceId | undefined;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const label =
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    gt`this computer`;
  const agentReady = useWelcomeAgents(environmentId).readyCount > 0;
  // The CLI on PATH belongs to the primary computer.
  const isPrimary = usePrimaryEnvironmentId() === environmentId;
  const [isStarting, setIsStarting] = useState(false);
  const holdPageRef = useRef(false);
  useBlocker({
    shouldBlockFn: () => {
      if (!holdPageRef.current) return false;
      toastManager.add({
        id: "welcome-finishing",
        type: "info",
        title: gt`Finishing setup`,
        description: gt`One moment.`,
      });
      return true;
    },
    // Electron cancels a quit silently when unload is blocked.
    enableBeforeUnload: false,
  });
  const finishingPromiseRef = useRef<Promise<boolean> | null>(null);
  const completionErrorToastIdRef = useRef<ReturnType<typeof toastManager.add> | null>(null);
  const finish = () => {
    if (finishingPromiseRef.current !== null) return finishingPromiseRef.current;
    if (completionErrorToastIdRef.current !== null) {
      toastManager.close(completionErrorToastIdRef.current);
      completionErrorToastIdRef.current = null;
    }

    setIsStarting(true);
    holdPageRef.current = true;
    const completion = completeOnboarding()
      .then(async () => {
        if (completionErrorToastIdRef.current !== null) {
          toastManager.close(completionErrorToastIdRef.current);
          completionErrorToastIdRef.current = null;
        }
        // Release before onDone so its own navigation is not blocked.
        holdPageRef.current = false;
        await onDone();
        return true;
      })
      .catch(() => {
        holdPageRef.current = false;
        const errorToast = {
          type: "error",
          title: gt`Could not finish setup`,
          description: gt`Your settings could not be saved. Try again.`,
        } as const;
        if (completionErrorToastIdRef.current === null) {
          completionErrorToastIdRef.current = toastManager.add(errorToast);
        } else {
          toastManager.update(completionErrorToastIdRef.current, errorToast);
        }
        return false;
      })
      .finally(() => {
        if (finishingPromiseRef.current === completion) {
          finishingPromiseRef.current = null;
          setIsStarting(false);
        }
      });
    finishingPromiseRef.current = completion;
    return completion;
  };
  const start = () => {
    void finish();
  };
  const cancelable = onCancel !== undefined;
  const cancel = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    if (holdPageRef.current) return;
    onCancel?.();
  });
  // On window so popups and the sign-in terminal, which handle Escape on document, go first.
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- listens for Escape anywhere on the page, including with nothing focused
  useEffect(() => {
    if (!cancelable) return;
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [cancelable]);

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both">
          <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-6 pt-12 pb-8 sm:pt-20">
            <AgentsSection
              environmentId={environmentId}
              label={label}
              isPrimary={isPrimary}
              setupInstanceId={setupInstanceId}
            >
              <WelcomeSection title={gt`Shared conversations`}>
                <p className="py-2 text-sm text-foreground">
                  {gt`Projects and conversations from connected agents appear automatically.`}
                </p>
                <p className="pb-2 text-xs leading-relaxed text-muted-foreground">
                  {gt`Supported conversations can continue in the original app and Liverary. Check each agent’s resume, archive, and delete support in agent settings.`}
                </p>
              </WelcomeSection>
            </AgentsSection>
            <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
              {agentReady ? null : (
                <InlineButton tone="muted" disabled={isStarting} onClick={start}>
                  <T>Start without an agent</T>
                </InlineButton>
              )}
              <Button disabled={!agentReady || isStarting} onClick={start}>
                {isStarting ? gt`Starting…` : gt({ context: "verb, finishes setup" })`Start`}
              </Button>
            </div>
            <TelemetryNotice />
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

/** A bright first sentence and a muted second one. */
function WelcomeHeadline({
  readyCount,
  label,
  action,
}: {
  readonly readyCount: number;
  // Another computer's name; the primary computer needs none.
  readonly label: string | null;
  // Sits at the end of the headline, such as Set up all.
  readonly action: ReactNode;
}) {
  const gt = useGT();
  const [bright, muted] =
    readyCount > 0
      ? [
          gt`You're set.`,
          gt`${plural(
            { count: readyCount },
            {
              one: part`${{ count: readyCount }} agent ready.`,
              other: part`${{ count: readyCount }} agents ready.`,
            },
          )}`,
        ]
      : [
          label === null
            ? gt`Set up your agents.`
            : gt`Set up your agents on ${{ computer: label }}.`,
          gt`Install, sign in, paste a code.`,
        ];
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-2xl font-semibold tracking-tight text-foreground">
        {bright} <span className="text-muted-foreground">{muted}</span>
      </h1>
      {action}
    </div>
  );
}

function TelemetryNotice() {
  const gt = useGT();
  return (
    <p className="mt-auto pt-12 text-2xs leading-relaxed text-muted-foreground/70">
      {gt`Usage analytics are not collected or sent. AI requests go to the selected service. Diagnostic exports run only when you configure them.`}{" "}
      <a
        className="underline decoration-current/40 underline-offset-2 hover:text-muted-foreground"
        href={PRIVACY_POLICY_URL}
        target="_blank"
        rel="noreferrer noopener"
      >
        {gt`privacy policy`}
      </a>
    </p>
  );
}

// Each part of the page is one band: its label on the left, its rows on the right.
function WelcomeSection({
  title,
  children,
}: {
  readonly title: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-x-10 border-b border-border/60 py-4 sm:grid-cols-[6rem_minmax(0,1fr)]">
      <div className="flex items-center justify-between gap-2 sm:flex-col sm:items-start sm:justify-start">
        <h2 className="text-sm leading-10 text-muted-foreground">{title}</h2>
      </div>
      <div className="min-w-0">{children}</div>
    </section>
  );
}

interface AgentTerminalSession {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ServerProvider["instanceId"];
  readonly agent: string;
  readonly cwd: string;
  readonly command: string;
  readonly keybindings: ServerConfig["keybindings"];
}

/**
 * What the setup terminal types for an agent: the vendor's install script, or the CLI's sign-in
 * once installed. Null when the agent has no such command.
 */
type WelcomeServerConfig = Pick<ServerConfig, "environment" | "managedPolicy" | "settings">;

const welcomeServerConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): WelcomeServerConfig | null => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const previous = Option.getOrNull(get.self<WelcomeServerConfig | null>());
    if (
      previous !== null &&
      previous.environment === config.environment &&
      previous.managedPolicy === config.managedPolicy &&
      previous.settings === config.settings
    ) {
      return previous;
    }
    return {
      environment: config.environment,
      settings: config.settings,
      ...(config.managedPolicy !== undefined ? { managedPolicy: config.managedPolicy } : {}),
    };
  }).pipe(Atom.withLabel(`web-welcome-server-config:${environmentId}`)),
);

function terminalCommandFor(provider: ServerProvider, serverConfig: WelcomeServerConfig | null) {
  if (serverConfig === null) return null;
  const os = serverConfig.environment.platform.os;
  if (provider.installed) {
    return resolveOnboardingProviderLoginCommand(provider, serverConfig.settings, os);
  }
  return isFirstClassAgentDriver(provider.driver)
    ? vendorCliInstallCommand(provider.driver, os)
    : null;
}

// Shared by the page (to enable Start) and the agents section, so both agree on what is ready.
function useWelcomeAgents(environmentId: EnvironmentId) {
  const providers = useAtomValue(environmentProvidersIgnoringCheckedAtAtom(environmentId));
  const serverConfig = useAtomValue(welcomeServerConfigAtom(environmentId));
  const managedPolicy = serverConfig?.managedPolicy;
  return {
    serverConfig,
    ...groupWelcomeAgents(providers, serverConfig?.settings, agentName, (provider) =>
      isManagedDriverAllowed(managedPolicy, provider.driver),
    ),
  };
}

/** The headline, with Set up all, and the agents: one first-class agent open at a time. */
function AgentsSection({
  environmentId,
  label,
  isPrimary,
  setupInstanceId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly setupInstanceId: ProviderInstanceId | undefined;
  // The sections after Agents, which share its border.
  readonly children: ReactNode;
}) {
  const { serverConfig, checking, readyCount, firstClass, found, available } =
    useWelcomeAgents(environmentId);
  const gt = useGT();
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const [terminalSession, setTerminalSession] = useState<AgentTerminalSession | null>(null);
  const [moreOpen, setMoreOpen] = useState<boolean | null>(null);

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- asks the environment to refresh its provider list when the environment changes
  useEffect(() => {
    void refreshProviders({ environmentId, input: {} });
  }, [environmentId, refreshProviders]);

  // Opened once the finished checks find nothing, since adding an agent is then the task. A first
  // status can be wrong, so this waits for the checks, and a later check never closes it.
  if (moreOpen === null && !checking && found.length === 0 && firstClass.length === 0) {
    setMoreOpen(true);
  }
  const showMore = moreOpen ?? false;
  const settings = serverConfig?.settings;
  const stateOf = (provider: ServerProvider) => welcomeAgentState(provider, settings);
  const stepOf = (provider: ServerProvider) => {
    const step = welcomeSetupStep(provider, settings);
    // With no sign-in command to type, such as Antigravity on an older server, Settings signs in.
    return step === "terminalSignIn" &&
      serverConfig !== null &&
      terminalCommandFor(provider, serverConfig) === null
      ? "done"
      : step;
  };
  const terminalStepOf = (provider: ServerProvider) => {
    const step = welcomeSetupStep(provider, settings);
    return (step === "terminalInstall" || step === "terminalSignIn") &&
      terminalCommandFor(provider, serverConfig) !== null
      ? step
      : null;
  };
  // Set up reads the computer's latest config, since it can run long after a render.
  const readConfig = () => appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));

  const openTerminal = (provider: ServerProvider) => {
    const config = readConfig();
    const command = terminalCommandFor(provider, config);
    if (
      command === null ||
      config === null ||
      !readEnvironmentScope(environmentId, AuthTerminalOperateScope)
    ) {
      return;
    }
    setTerminalSession({
      environmentId,
      providerInstanceId: provider.instanceId,
      agent: agentName(provider),
      cwd: config.cwd,
      command,
      keybindings: config.keybindings,
    });
  };

  const turnOn = async (provider: ServerProvider) => {
    const config = readConfig();
    if (config === null) return false;
    const instance = config.settings.providerInstances[provider.instanceId] ?? {
      driver: provider.driver,
    };
    const result = await persistProviderInstance({
      operation: "upsert",
      instanceId: provider.instanceId,
      instance: turnedOnInstance(instance),
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const cause = squashAtomCommandFailure(result);
        toastManager.add({
          type: "error",
          title: gt`Could not turn on ${{ agent: agentName(provider) }}`,
          ...(cause instanceof Error ? { description: cause.message } : {}),
        });
      }
      return false;
    }
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });
    return true;
  };

  // Closes the setup terminal only when it belongs to this agent.
  const closeTerminalFor = (instanceId: ProviderInstanceId) => {
    if (terminalSession?.providerInstanceId !== instanceId) return;
    setTerminalSession(null);
    void refreshProviders({ environmentId, input: {} });
  };

  const setup = useWelcomeSetup({
    environmentId,
    turnOn,
    finished: (instanceId) =>
      firstClass.some(
        (provider) => provider.instanceId === instanceId && stepOf(provider) === "done",
      ),
    onCancel: closeTerminalFor,
  });
  const canSetUp = canManageProviders && serverConfig !== null;
  const toSetUp = firstClass.filter((provider) => stepOf(provider) !== "done");
  const needsWork = (instanceId: ProviderInstanceId) =>
    toSetUp.some((provider) => provider.instanceId === instanceId);
  const openId = openSetupAgent(setup.queue, needsWork);

  // A chat banner's Set up opens this page to set up its agent; that waits for the agent's status.
  const bannerSetupStartedRef = useRef(false);
  const bannerAgentListed = firstClass.some((provider) => provider.instanceId === setupInstanceId);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- starts the Set up a chat banner asked for once the agent's status has loaded
  useEffect(() => {
    if (bannerSetupStartedRef.current || setupInstanceId === undefined) return;
    if (!canSetUp || !bannerAgentListed) return;
    bannerSetupStartedRef.current = true;
    setup.start([setupInstanceId]);
  }, [bannerAgentListed, canSetUp, setup, setupInstanceId]);

  const settingsAction = (provider: ServerProvider, actionLabel: string) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: actionLabel }}: ${{ agent: agentName(provider) }}`}
      render={
        <Link
          to="/settings/providers"
          search={{ environmentId, instanceId: provider.instanceId }}
        />
      }
    >
      {actionLabel}
    </Button>
  );

  // One action per agent, the same in the list and in the grid.
  const actionFor = (provider: ServerProvider) => {
    const state = stateOf(provider);
    const name = agentName(provider);
    if (state === "disabled") {
      return (
        <Button
          size="xs"
          variant="outline"
          aria-label={gt`Turn on: ${{ agent: name }}`}
          disabled={!canManageProviders || serverConfig === null}
          onClick={() => void turnOn(provider)}
        >
          <T>Turn on</T>
        </Button>
      );
    }
    // Settings updates a broken CLI the way it was installed, including a custom binary path.
    if (isBrokenVersion(provider))
      return settingsAction(provider, gt({ context: "verb, updates an agent CLI" })`Update`);
    const terminalStep = terminalStepOf(provider);
    if (terminalStep !== null) {
      return (
        <TerminalAction
          name={name}
          signIn={terminalStep === "terminalSignIn"}
          disabled={
            terminalSession?.providerInstanceId === provider.instanceId ||
            serverConfig === null ||
            !canOperateTerminal
          }
          onClick={() => openTerminal(provider)}
        />
      );
    }
    return settingsAction(
      provider,
      state === "signIn" ? gt`Sign in` : state === "attention" ? gt`Details` : gt`Set up`,
    );
  };

  const everyAgent = [...firstClass, ...found, ...available];
  // With rows above it, the fold only adds agents; alone, it is where setup starts.
  const listsAgents = firstClass.length > 0 || found.length > 0;
  const notes = [
    !canOperateTerminal && everyAgent.some((provider) => terminalStepOf(provider) !== null)
      ? gt`This connection cannot control terminals.`
      : null,
    !canManageProviders &&
    (toSetUp.length > 0 || everyAgent.some((provider) => stateOf(provider) === "disabled"))
      ? gt`This connection cannot manage agents.`
      : null,
  ].filter((note) => note !== null);

  return (
    <>
      <WelcomeHeadline
        readyCount={readyCount}
        label={isPrimary ? null : label}
        action={
          toSetUp.length > 1 ? (
            <Button
              size="sm"
              variant="outline"
              disabled={
                !canSetUp || toSetUp.every((provider) => setup.queue.includes(provider.instanceId))
              }
              onClick={() => setup.start(toSetUp.map((provider) => provider.instanceId))}
            >
              <T>Set up all</T>
            </Button>
          ) : null
        }
      />
      <div className="mt-10 border-t border-border/60">
        <WelcomeSection title={gt`Agents`}>
          {firstClass.map((provider) => (
            <SetupAgentRow
              environmentLabel={label}
              key={provider.instanceId}
              environmentId={environmentId}
              provider={provider}
              settings={settings}
              phase={stepOf(provider)}
              open={openId === provider.instanceId}
              waiting={
                openId !== provider.instanceId &&
                setup.queue.includes(provider.instanceId) &&
                needsWork(provider.instanceId)
              }
              primary={toSetUp[0] === provider && openId === null}
              canSetUp={canSetUp}
              terminalAvailable={
                canOperateTerminal && terminalCommandFor(provider, serverConfig) !== null
              }
              platform={serverConfig?.environment.platform.os ?? "unknown"}
              setup={setup}
              onOpenTerminal={() => openTerminal(provider)}
              settingsLink={(actionLabel) => settingsAction(provider, actionLabel)}
            />
          ))}
          {found.map((provider) => (
            <AgentRow
              key={provider.instanceId}
              provider={provider}
              state={stateOf(provider)}
              action={actionFor(provider)}
            />
          ))}
          {checking && firstClass.length === 0 && found.length === 0 ? (
            <p className="text-sm leading-10 text-muted-foreground">
              <T>
                Checking <Var>{label}</Var>…
              </T>
            </p>
          ) : null}
          {notes.map((note) => (
            <p key={note} className="pl-8 text-xs text-muted-foreground">
              {note}
            </p>
          ))}
          <Collapsible open={showMore} onOpenChange={setMoreOpen}>
            <CollapsibleTrigger className="group flex min-h-10 w-full items-center gap-3 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
              <RowIcon>
                <PlusIcon className="size-4" />
              </RowIcon>
              <span
                className={cn(
                  "text-sm group-hover:text-foreground",
                  listsAgents ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {listsAgents ? gt`Add more agents` : gt`Set up an agent`}
              </span>
              {showMore ? null : <AgentLogoStack providers={available} />}
              <ChevronDownIcon className="ml-auto size-4 text-muted-foreground group-data-panel-open:rotate-180" />
            </CollapsibleTrigger>
            <CollapsiblePanel>
              <div className="grid grid-cols-1 gap-x-8 sm:grid-cols-2">
                {available.map((provider) => (
                  <AgentRow
                    key={provider.instanceId}
                    provider={provider}
                    state={stateOf(provider)}
                    compact
                    action={actionFor(provider)}
                  />
                ))}
              </div>
            </CollapsiblePanel>
          </Collapsible>
          {isPrimary ? <CliPathSetup /> : null}
          {terminalSession !== null ? (
            <AgentInstallTerminal
              key={`${terminalSession.environmentId}:${terminalSession.providerInstanceId}:${terminalSession.command}`}
              session={terminalSession}
              onCommandFinished={() =>
                void refreshProviders({
                  environmentId,
                  input: { instanceId: terminalSession.providerInstanceId },
                })
              }
              onClose={() => closeTerminalFor(terminalSession.providerInstanceId)}
            />
          ) : null}
        </WelcomeSection>
        {children}
      </div>
    </>
  );
}

// A quiet preview of what the fold holds; the names are inside it.
function AgentLogoStack({ providers }: { readonly providers: ReadonlyArray<ServerProvider> }) {
  if (providers.length === 0) return null;
  return (
    <span className="flex items-center gap-2 opacity-60 grayscale" aria-hidden>
      {providers.slice(0, 6).map((provider) => (
        <ProviderInstanceIcon
          key={provider.instanceId}
          driverKind={provider.driver}
          displayName={agentName(provider)}
          iconClassName="size-3.5"
        />
      ))}
    </span>
  );
}

function TerminalAction({
  name,
  signIn,
  disabled,
  onClick,
}: {
  readonly name: string;
  readonly signIn: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const label = signIn ? gt`Sign in` : gt`Install`;
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: label }}: ${{ agent: name }}`}
      disabled={disabled}
      onClick={onClick}
    >
      <TerminalIcon className="size-3.5" />
      {label}
    </Button>
  );
}

function AgentRow({
  provider,
  state,
  action,
  compact = false,
}: {
  readonly provider: ServerProvider;
  readonly state: ReturnType<typeof welcomeAgentState>;
  readonly action?: ReactNode;
  // A row in the "Add more agents" grid: the button carries the state, so no detail line.
  readonly compact?: boolean;
}) {
  const messages = useMessages();
  const brokenMessage = isBrokenVersion(provider)
    ? (provider.compatibilityAdvisory?.message ?? null)
    : null;
  const detail =
    compact || state === "ready" || state === "checking"
      ? null
      : state === "attention"
        ? (provider.unavailableReason ??
          brokenMessage ??
          getProviderMessageDetail(provider) ??
          getProviderSummary(provider, messages).headline)
        : (brokenMessage ?? getProviderSummary(provider, messages).headline);
  return (
    <AgentRowLayout
      provider={provider}
      compact={compact}
      detail={detail}
      trailing={
        state === "ready" ? (
          <ReadyMark />
        ) : state === "checking" ? (
          <span className="text-xs text-muted-foreground">
            <T>Checking…</T>
          </span>
        ) : (
          action
        )
      }
    />
  );
}

function AgentInstallTerminal({
  session,
  onCommandFinished,
  onClose,
}: {
  readonly session: AgentTerminalSession;
  readonly onCommandFinished: () => void;
  readonly onClose: () => void;
}) {
  const { agent, command, cwd, environmentId, keybindings, providerInstanceId } = session;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const gt = useGT();
  const [advancedTypography] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const openTerminal = useAtomCommand(terminalEnvironment.open, { reportFailure: false });
  const writeTerminal = useAtomCommand(terminalEnvironment.write, { reportFailure: false });
  const closeTerminal = useAtomCommand(terminalEnvironment.close, { reportFailure: false });
  const setupQueueRef = useRef(Promise.resolve());
  const setupGenerationRef = useRef(0);
  const activeSetupGenerationRef = useRef<number | null>(null);
  const [terminalId] = useState(() => `onboarding-${providerInstanceId}-${randomUUID()}`);
  const threadRef = scopeThreadRef(environmentId, AGENT_ONBOARDING_THREAD_ID);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [setupState, setSetupState] = useState<
    "preparing" | "ready" | "openFailed" | "writeFailed"
  >("preparing");
  const terminalReady = setupState === "ready" || setupState === "writeFailed";
  const commandRunning = useThreadRunningTerminalIds({
    environmentId,
    threadId: AGENT_ONBOARDING_THREAD_ID,
  }).includes(terminalId);
  const commandStartedRef = useRef(false);
  const handleCommandFinished = useEffectEvent(onCommandFinished);

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- the shell stays open after an install or sign-in, so its command exiting is the only signal to check the agent again
  useEffect(() => {
    if (commandRunning) {
      commandStartedRef.current = true;
    } else if (commandStartedRef.current) {
      commandStartedRef.current = false;
      handleCommandFinished();
    }
  }, [commandRunning]);

  // StrictMode can finish a cancelled open after replacement setup; it must not close or pre-type into that
  // session.
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- opens the setup PTY, types the command into it, and closes it on cleanup
  useEffect(() => {
    const generation = setupGenerationRef.current + 1;
    setupGenerationRef.current = generation;
    activeSetupGenerationRef.current = generation;
    // oxlint-disable-next-line react/set-state-in-effect -- A retry or a new command reopens the terminal, which shows as preparing until the open settles.
    setSetupState("preparing");

    setupQueueRef.current = setupQueueRef.current.then(async () => {
      if (activeSetupGenerationRef.current !== generation) return;
      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("openFailed");
        return;
      }
      const opened = await openTerminal({
        environmentId,
        input: {
          threadId: AGENT_ONBOARDING_THREAD_ID,
          terminalId,
          cwd,
          providerInstanceId,
        },
      });
      if (opened._tag !== "Success") {
        if (activeSetupGenerationRef.current === generation) setSetupState("openFailed");
        return;
      }

      if (activeSetupGenerationRef.current !== generation) return;
      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("writeFailed");
        return;
      }

      const wrote = await writeTerminal({
        environmentId,
        input: { threadId: AGENT_ONBOARDING_THREAD_ID, terminalId, data: command },
      });
      if (activeSetupGenerationRef.current !== generation) return;
      setSetupState(wrote._tag === "Success" ? "ready" : "writeFailed");
    });

    // Revocation leaves the PTY running; close only while terminal access remains.
    return () => {
      if (activeSetupGenerationRef.current === generation) {
        activeSetupGenerationRef.current = null;
      }
      setupQueueRef.current = setupQueueRef.current.then(async () => {
        if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) return;
        await closeTerminal({
          environmentId,
          input: { threadId: AGENT_ONBOARDING_THREAD_ID, terminalId, deleteHistory: true },
        });
      });
    };
  }, [
    closeTerminal,
    command,
    cwd,
    environmentId,
    openTerminal,
    providerInstanceId,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry bumps setupAttempt to open the terminal again.
    setupAttempt,
    terminalId,
    writeTerminal,
  ]);

  return (
    <div
      data-thread-terminal-drawer
      className="mt-4 overflow-hidden rounded-lg border border-border/70 bg-background text-foreground"
    >
      <div className="flex items-center justify-between border-b border-border/60 bg-background/60 px-3 py-1.5">
        <span className="text-2xs font-medium text-muted-foreground">
          {!canOperateTerminal ? (
            gt`This connection cannot control terminals.`
          ) : setupState === "writeFailed" ? (
            <T>
              Run{" "}
              <code className="rounded bg-muted px-1 font-mono">
                <Var>{command}</Var>
              </code>{" "}
              in this terminal.
            </T>
          ) : setupState === "ready" ? (
            gt`Review the command, then press Enter to run it.`
          ) : setupState === "openFailed" ? (
            gt`Could not open the setup terminal.`
          ) : (
            gt`Preparing command...`
          )}
        </span>
        <div className="flex items-center gap-1">
          {setupState === "openFailed" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={!canOperateTerminal}
              onClick={() => {
                if (readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
                  setSetupAttempt((value) => value + 1);
                }
              }}
            >
              <T>Retry</T>
            </Button>
          ) : null}
          <Button size="xs" variant="ghost-muted" onClick={onClose}>
            <T>Close</T>
          </Button>
        </div>
      </div>
      <div className="h-64">
        {terminalReady ? (
          <TerminalViewport
            threadRef={threadRef}
            threadId={AGENT_ONBOARDING_THREAD_ID}
            terminalId={terminalId}
            terminalLabel={gt`Set up ${{ agent }}`}
            cwd={cwd}
            providerInstanceId={providerInstanceId}
            advancedTypography={advancedTypography}
            onSessionExited={onClose}
            autoFocus
            visible
            keybindings={keybindings}
          />
        ) : null}
      </div>
    </div>
  );
}

/** The desktop app links `liverary` on a fresh install; this puts its folder on PATH when it is not. */
function CliPathSetup() {
  const { state, busy, run } = useDesktopCliCommand();
  const setup = state?.pathSetup;
  if (!setup) return null;
  return (
    <div className="flex min-h-10 items-center gap-3">
      <RowIcon>
        <TerminalIcon className="size-4" />
      </RowIcon>
      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
        {setup.added ? (
          <T>
            Added to <Var>{setup.file}</Var>. Open a new terminal to use{" "}
            <code className="font-mono">liverary</code>.
          </T>
        ) : (
          <T>
            Use <code className="font-mono">liverary</code> from any terminal. Adds one line to{" "}
            <Var>{setup.file}</Var>.
          </T>
        )}
      </p>
      {setup.added ? null : (
        <Button size="xs" variant="outline" disabled={busy} onClick={() => run("addToPath")}>
          <T>Add to PATH</T>
        </Button>
      )}
    </div>
  );
}

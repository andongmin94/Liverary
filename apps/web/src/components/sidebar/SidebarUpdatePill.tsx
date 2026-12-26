import { thrownErrorMessage } from "@liverary/client-runtime/errors";
import { managedUpdatesDenial } from "@liverary/client-runtime/contract-labels";
import type { DesktopUpdateState } from "@liverary/contracts/ipc";
import { TriangleAlertIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { type ComponentProps, type ReactNode, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { settlePromise, squashAtomCommandFailure } from "@liverary/client-runtime/state/runtime";
import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { useDesktopUpdateState } from "../../state/desktopUpdate";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  canCheckForUpdate,
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDisabledReason,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  isDesktopUpdateButtonDisabled,
  resolveDesktopUpdateButtonAction,
  shouldShowArm64IntelBuildWarning,
} from "../desktopUpdate.logic";
import { openDesktopUpdateReleaseNotes } from "../desktopUpdate.toast";
import { useCheckProviderUpdates } from "../ProviderUpdatesAction";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Popover, PopoverCreateHandle, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SidebarMenuItem } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  DesktopUpdateStatusIcon,
  type DesktopUpdateStatusIconState,
  shouldContinueDesktopUpdateCheckAnimation,
  shouldShowDesktopUpdateCheckIcon,
} from "./DesktopUpdateStatusIcon";
import { SidebarUpdateReleaseNotes } from "./SidebarUpdateReleaseNotes";
import { SidebarUpdateCapsule } from "./SidebarUpdateCapsule";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog";
import type { UpdateEverythingRun, UpdateRunLocalState } from "./updateEverything.logic";
import {
  clearSavedUpdateEverythingResult,
  saveUpdateEverythingResult,
  useUpdateEverythingRun,
} from "./updateEverythingRun";
import { useUpdateEverything } from "./useUpdateEverything";
import { DESKTOP_DOWNLOAD_URL } from "../../branding";
import { m } from "../../i18n/messages";
import { useHasNewerPublishedVersion } from "../../state/publishedRelease";
import { downloadLocalUpdate, installLocalUpdate } from "../desktopUpdate.actions";

type SidebarUpdatePopoverChangeDetails = Parameters<
  NonNullable<ComponentProps<typeof Popover>["onOpenChange"]>
>[1];
type SidebarUpdatePopoverHandle = ReturnType<typeof PopoverCreateHandle>;

function shouldUseSidebarUpdateReleaseNotesPopover(
  showUpdateDetails: boolean,
  state: DesktopUpdateState | null,
): boolean {
  return showUpdateDetails && (state?.releaseNotes.length ?? 0) > 0;
}

function handleSidebarUpdateReleaseNotesPopoverOpenChange(
  _open: boolean,
  details: Pick<SidebarUpdatePopoverChangeDetails, "reason" | "cancel">,
): void {
  if (details.reason === "trigger-press") details.cancel();
}

function openSidebarUpdateReleaseNotesPopoverOnForwardTab(
  event: { readonly key: string; readonly shiftKey: boolean },
  handle: Pick<SidebarUpdatePopoverHandle, "open">,
  triggerId: string,
): void {
  if (event.key !== "Tab" || event.shiftKey) return;
  // Hover-open popovers do not manage focus. Promote this one before native Tab runs.
  flushSync(() => handle.open(triggerId));
}

function resolveSidebarUpdatePresentation({
  action,
  showsEverything,
  run,
  isDownloading,
  showCheckIcon,
}: {
  readonly action: ReturnType<typeof resolveDesktopUpdateButtonAction>;
  readonly showsEverything: boolean;
  readonly run: UpdateEverythingRun | null;
  readonly isDownloading: boolean;
  readonly showCheckIcon: boolean;
}) {
  const showUpdateDetails = action !== "none" || showsEverything || run !== null || isDownloading;
  const iconStatus: DesktopUpdateStatusIconState = showCheckIcon
    ? "checking"
    : isDownloading
      ? "downloading"
      : run !== null
        ? run.localVersion !== null && action === "install"
          ? "downloaded"
          : "everything"
        : showsEverything
          ? "everything"
          : action === "install"
            ? "downloaded"
            : action === "download"
              ? "available"
              : "idle";

  return {
    iconStatus,
    showUpdateDetails,
    showUpdateIconState: showUpdateDetails && !showCheckIcon,
  } as const;
}

export function SidebarUpdateArchitectureWarning() {
  return isElectron ? <SidebarUpdateArchitectureWarningContent /> : null;
}

function SidebarUpdateArchitectureWarningContent() {
  const state = useDesktopUpdateState();
  const messages = useMessages();
  const visible = shouldShowArm64IntelBuildWarning(state);
  const description =
    state && visible ? getArm64IntelBuildWarningDescription(state, messages) : null;

  if (!visible || !description) return null;

  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>Intel build on Apple Silicon</T>
      </AlertTitle>
      <AlertDescription>{description}</AlertDescription>
    </Alert>
  );
}

export function SidebarUpdatePill() {
  return <SidebarUpdateControl />;
}

function SidebarUpdateControl() {
  const state = useDesktopUpdateState();
  const gt = useGT();
  const messages = useMessages();
  // The desktop updates this machine, whose policy the primary environment reports.
  const updatesDenial = managedUpdatesDenial(usePrimaryManagedPolicy(), messages);
  const manualDownload = state?.manualDownload === true && updatesDenial === undefined;
  const hasNewerRelease = useHasNewerPublishedVersion(manualDownload);
  const [isActionPending, setIsActionPending] = useState(false);
  const [providerCheck, setProviderCheck] = useState<"button" | "dialog" | null>(null);
  const isCheckingProviders = providerCheck === "button";
  const [isConfirmingEverything, setIsConfirmingEverything] = useState(false);
  const [checkAnimationKey, setCheckAnimationKey] = useState(0);
  const [releaseNotesPopoverHandle] = useState(() => PopoverCreateHandle());
  const suppressReleaseNotesFocusOpen = useRef(false);
  const releaseNotesPopupRef = useRef<HTMLDivElement>(null);
  const releaseNotesTriggerId = useId();
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const updateStatus = state?.status;
  const [isCheckAnimationLatched, setIsCheckAnimationLatched] = useState(
    () => !prefersReducedMotion && updateStatus === "checking",
  );
  const [latchInputs, setLatchInputs] = useState({ prefersReducedMotion, updateStatus });
  if (
    latchInputs.prefersReducedMotion !== prefersReducedMotion ||
    latchInputs.updateStatus !== updateStatus
  ) {
    setLatchInputs({ prefersReducedMotion, updateStatus });
    if (prefersReducedMotion) {
      setIsCheckAnimationLatched(false);
    } else if (updateStatus === "checking") {
      setIsCheckAnimationLatched(true);
    }
  }

  const action = state ? resolveDesktopUpdateButtonAction(state) : "none";
  const isDownloading = state?.status === "downloading";
  const localUpdateVersion =
    state && action !== "none" ? getDesktopUpdateDownloadedVersion(state) : null;
  const everything = useUpdateEverything(localUpdateVersion);
  const checkProviderUpdates = useCheckProviderUpdates();
  const runsEverything = everything.hasUpdates && !isDownloading;
  // A local update alone still confirms through the dialog when it would leave servers behind.
  const confirmsEverything =
    runsEverything ||
    (localUpdateVersion !== null &&
      !isDownloading &&
      everything.rows.some((row) => row.skipped !== null));
  const run = useUpdateEverythingRun();
  const isRunningEverything = run !== null;
  const showCheckIcon = shouldShowDesktopUpdateCheckIcon({
    isAnimationLatched: isCheckAnimationLatched,
    isChecking: state?.status === "checking" || isCheckingProviders,
    prefersReducedMotion,
  });
  const presentation = resolveSidebarUpdatePresentation({
    action,
    showsEverything: runsEverything,
    run,
    isDownloading,
    showCheckIcon,
  });
  const { showUpdateDetails } = presentation;
  const offersNewerRelease = hasNewerRelease && !showUpdateDetails && !showCheckIcon;
  const iconStatus = offersNewerRelease ? "available" : presentation.iconStatus;
  const showUpdateIconState = offersNewerRelease || presentation.showUpdateIconState;
  const idleTooltip =
    !showUpdateDetails && !showCheckIcon && !offersNewerRelease
      ? getDesktopUpdateIdleTooltip(state, updatesDenial, messages)
      : null;
  const tooltip = runsEverything
    ? everything.summary
    : showUpdateDetails
      ? state
        ? getDesktopUpdateButtonTooltip(state, messages)
        : gt`Update available`
      : showCheckIcon
        ? gt`Checking for updates…`
        : offersNewerRelease
          ? gt`A newer Liverary is available to download.`
          : (idleTooltip?.title ?? gt`Check for updates`);
  const disabled = showCheckIcon
    ? true
    : runsEverything
      ? false
      : showUpdateDetails
        ? isDesktopUpdateButtonDisabled(state)
        : !manualDownload && !canCheckForUpdate(state);
  const isInteractionDisabled = disabled || isActionPending || isRunningEverything;
  const showReleaseNotesPopover =
    !isRunningEverything && shouldUseSidebarUpdateReleaseNotesPopover(showUpdateDetails, state);

  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseNotesTriggerFocusVisible, setReleaseNotesTriggerFocusVisible] = useState(false);
  // Release notes close when they stop applying, and open when they start
  // applying while the trigger already holds keyboard focus.
  const [releaseNotesShownBefore, setReleaseNotesShownBefore] = useState(showReleaseNotesPopover);
  if (releaseNotesShownBefore !== showReleaseNotesPopover) {
    setReleaseNotesShownBefore(showReleaseNotesPopover);
    setReleaseNotesOpen(showReleaseNotesPopover && releaseNotesTriggerFocusVisible);
  }

  const handleAction = async () => {
    const bridge = window.desktopBridge;
    if (isInteractionDisabled) return;

    if (confirmsEverything) {
      // A screen reader's press can move focus to the dialog without Base UI closing the popover.
      setReleaseNotesOpen(false);
      setIsConfirmingEverything(true);
      // Machines that still cache an older latest version add their rows while the dialog is open.
      setProviderCheck("dialog");
      // With no app update on offer, a newer build found now adds this app's row too.
      const appCheck =
        bridge && action === "none" && canCheckForUpdate(state)
          ? bridge.checkForUpdate()
          : undefined;
      void Promise.allSettled([appCheck, checkProviderUpdates({ quiet: true })]).then(() =>
        setProviderCheck(null),
      );
      return;
    }

    if (!bridge || !state) return;
    setIsActionPending(true);

    if (action === "download") {
      void downloadLocalUpdate(bridge, { notifyDownloaded: true }).finally(() =>
        setIsActionPending(false),
      );
      return;
    }

    if (action === "install") {
      setReleaseNotesOpen(false);
      const expectedVersion = state.downloadedVersion;
      if (expectedVersion === null) {
        setIsActionPending(false);
        return;
      }
      let confirmed = false;
      try {
        confirmed = await ensureLocalApi().dialogs.confirm(
          getDesktopUpdateInstallConfirmationMessage(state),
          { initialFocus: "confirm" },
        );
      } catch (error) {
        setIsActionPending(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not confirm update`,
            description: thrownErrorMessage(error, m) ?? gt`Update confirmation failed.`,
          }),
        );
        return;
      }
      if (!confirmed) {
        setIsActionPending(false);
        return;
      }
      void installLocalUpdate(bridge, expectedVersion).finally(() => setIsActionPending(false));
      return;
    }

    if (!prefersReducedMotion) {
      setIsCheckAnimationLatched(true);
      setCheckAnimationKey((key) => key + 1);
    }
    const appCheck = manualDownload
      ? openDesktopUpdateReleaseNotes(bridge, DESKTOP_DOWNLOAD_URL)
      : bridge
          .checkForUpdate()
          .then((result) => {
            if (result.checked) return;
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Could not check for updates`,
                description:
                  updatesDenial ??
                  result.state.message ??
                  gt`Automatic updates are not available in this build.`,
              }),
            );
          })
          .catch((error) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt`Could not check for updates`,
                description: thrownErrorMessage(error, m) ?? gt`Update check failed.`,
              }),
            );
          });
    setProviderCheck("button");
    const providersChecked = checkProviderUpdates().finally(() => setProviderCheck(null));
    void Promise.allSettled([appCheck, providersChecked]).then(() => setIsActionPending(false));
  };

  const runEverything = async () => {
    if (!everything.hasUpdates && localUpdateVersion === null) return;
    const bridge = window.desktopBridge;
    setIsConfirmingEverything(false);
    setIsActionPending(true);
    const result = await settlePromise(() =>
      everything.run({
        ...(bridge && action === "download"
          ? {
              downloadLocal: (reportError) =>
                downloadLocalUpdate(bridge, { notifyDownloaded: false, reportError }),
            }
          : {}),
        ...(bridge && action !== "none" && localUpdateVersion !== null
          ? {
              installLocal: (reportError, version) =>
                installLocalUpdate(bridge, version, reportError),
            }
          : {}),
      }),
    );
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update everything`,
          description: thrownErrorMessage(error, m) ?? gt`An unexpected error occurred.`,
        }),
      );
    }
    setIsActionPending(false);
  };

  const handleCheckAnimationIteration = () => {
    setIsCheckAnimationLatched(
      shouldContinueDesktopUpdateCheckAnimation({
        isChecking: state?.status === "checking" || isCheckingProviders,
        prefersReducedMotion,
      }),
    );
  };

  const confirmDialog = (
    <UpdateEverythingDialog
      open={isConfirmingEverything}
      onOpenChange={setIsConfirmingEverything}
      version={everything.version}
      serversOnly={localUpdateVersion === null}
      providerCount={everything.providerCount}
      rows={everything.rows}
      releaseNotes={
        localUpdateVersion !== null && state && state.releaseNotes.length > 0 ? (
          <SidebarUpdateReleaseNotes embedded shell={window.desktopBridge} state={state} />
        ) : null
      }
      restarts={everything.restarts}
      checking={providerCheck === "dialog"}
      onConfirm={() => void runEverything()}
    />
  );

  const canShowIdleDesktopUpdate =
    isElectron &&
    state !== null &&
    (manualDownload || getDesktopUpdateDisabledReason(state, updatesDenial, messages) === null);
  let control: ReactNode = null;
  const statusIcon = (
    <DesktopUpdateStatusIcon
      key={showCheckIcon ? checkAnimationKey : iconStatus}
      downloadPercent={state?.downloadPercent ?? null}
      isCheckAnimating={showCheckIcon && !prefersReducedMotion}
      onCheckAnimationIteration={handleCheckAnimationIteration}
      status={iconStatus}
    />
  );

  if (run !== null) {
    const local: UpdateRunLocalState =
      run.localVersion === null
        ? null
        : state?.status === "downloading"
          ? { status: "downloading", percent: state.downloadPercent }
          : { status: "waiting" };
    control = (
      <SidebarMenuItem className="@container/sidebar-update ml-auto flex min-w-8 flex-1">
        <SidebarUpdateCapsule
          run={run}
          current={everything.machines}
          local={local}
          icon={statusIcon}
          {...(run.localVersion === null &&
          action === "install" &&
          localUpdateVersion !== null &&
          window.desktopBridge
            ? {
                onRestart: async () => {
                  saveUpdateEverythingResult({
                    localVersion: localUpdateVersion,
                    updatedServers: 0,
                    updatedProviders: 0,
                    failures: [],
                    restarting: [],
                  });
                  if (!(await installLocalUpdate(window.desktopBridge!, localUpdateVersion))) {
                    clearSavedUpdateEverythingResult();
                  }
                },
              }
            : {})}
        />
      </SidebarMenuItem>
    );
  } else if (canShowIdleDesktopUpdate || showUpdateDetails || showCheckIcon) {
    const updateButton = (
      <button
        type="button"
        aria-label={
          idleTooltip?.detail ? gt`${{ tooltip }}: ${{ detail: idleTooltip.detail }}` : tooltip
        }
        aria-disabled={isInteractionDisabled || undefined}
        className={cn(
          "inline-flex size-8 items-center justify-center rounded-full outline-hidden ring-ring transition-colors focus-visible:ring-2 focus-visible:ring-inset",
          isInteractionDisabled ? "cursor-not-allowed" : "cursor-pointer",
          showUpdateIconState
            ? cn(
                "bg-sidebar-control-surface text-sidebar-foreground",
                !isInteractionDisabled && "hover:bg-sidebar-row-hover",
              )
            : cn(
                "text-(--sidebar-icon-color)",
                !isInteractionDisabled &&
                  "hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
              ),
          disabled && !showUpdateIconState && "opacity-60",
        )}
        onClick={handleAction}
        onBlur={() => {
          suppressReleaseNotesFocusOpen.current = false;
          setReleaseNotesTriggerFocusVisible(false);
        }}
        onFocus={(event) => {
          const focusVisible = event.currentTarget.matches(":focus-visible");
          setReleaseNotesTriggerFocusVisible(focusVisible);
          if (!showReleaseNotesPopover || !focusVisible) return;
          if (suppressReleaseNotesFocusOpen.current) {
            suppressReleaseNotesFocusOpen.current = false;
            return;
          }
          flushSync(() => releaseNotesPopoverHandle.open(releaseNotesTriggerId));
        }}
        onKeyDown={(event) => {
          if (!showReleaseNotesPopover) return;
          openSidebarUpdateReleaseNotesPopoverOnForwardTab(
            event,
            releaseNotesPopoverHandle,
            releaseNotesTriggerId,
          );
        }}
      >
        {statusIcon}
      </button>
    );

    control = (
      <SidebarMenuItem className="ml-auto shrink-0">
        <Popover
          handle={releaseNotesPopoverHandle}
          open={releaseNotesOpen && showReleaseNotesPopover}
          triggerId={releaseNotesTriggerId}
          onOpenChange={(open, details) => {
            if (open && !showReleaseNotesPopover) {
              details.cancel();
              return;
            }
            handleSidebarUpdateReleaseNotesPopoverOpenChange(open, details);
            if (!details.isCanceled) setReleaseNotesOpen(open);
          }}
        >
          <Tooltip disabled={showReleaseNotesPopover}>
            <TooltipTrigger
              id={releaseNotesTriggerId}
              render={
                <PopoverTrigger
                  {...(!showReleaseNotesPopover
                    ? {
                        "aria-controls": undefined,
                        "aria-expanded": undefined,
                        "aria-haspopup": undefined,
                      }
                    : {})}
                  closeDelay={150}
                  handle={releaseNotesPopoverHandle}
                  id={releaseNotesTriggerId}
                  openOnHover={showReleaseNotesPopover}
                  render={updateButton}
                />
              }
            />
            {!showReleaseNotesPopover ? (
              <TooltipPopup
                align="center"
                side="top"
                variant={showUpdateDetails ? "glass" : "default"}
              >
                {idleTooltip?.detail ? (
                  <div className="text-left">
                    <div className="font-medium">{idleTooltip.title}</div>
                    <div className="text-muted-foreground">{idleTooltip.detail}</div>
                  </div>
                ) : (
                  <span className="whitespace-pre-line">{tooltip}</span>
                )}
              </TooltipPopup>
            ) : null}
          </Tooltip>
          {showReleaseNotesPopover && state ? (
            <PopoverPopup
              align="center"
              aria-label={gt`Update release notes`}
              initialFocus={false}
              onKeyDownCapture={(event) => {
                if (
                  event.key === "Escape" &&
                  releaseNotesPopupRef.current?.contains(document.activeElement)
                ) {
                  suppressReleaseNotesFocusOpen.current = true;
                }
              }}
              ref={releaseNotesPopupRef}
              side="top"
              tooltipStyle
            >
              <SidebarUpdateReleaseNotes shell={window.desktopBridge} state={state} />
            </PopoverPopup>
          ) : null}
        </Popover>
      </SidebarMenuItem>
    );
  }

  return (
    <>
      {control}
      {confirmDialog}
    </>
  );
}

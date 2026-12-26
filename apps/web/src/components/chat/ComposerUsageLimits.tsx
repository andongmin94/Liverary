import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { UsageLimitsReport } from "@liverary/contracts/providerUsageLimits";
import type { TimestampFormat } from "@liverary/contracts/settings";
import { limitsNotice } from "@liverary/shared/usageLimitsCopy";
import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { GaugeIcon } from "lucide-react";
import type { MessageResolver } from "../../i18n/messages";
import { ensureLocalApi } from "../../localApi";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { providerClients } from "../settings/providerDriverMeta";
import { RedactedSensitiveText } from "../settings/RedactedSensitiveText";
import { LimitWindows, ResetCredits } from "../usage/UsageLimits";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { ModelSelection, ProviderInstanceId, ServerProvider } from "@liverary/contracts";
import type { resolveNewThreadModelSelection } from "@liverary/shared/usageLimits";
import * as Schema from "effect/Schema";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { m as koreanMessages } from "~/i18n/messages";

function accountLabel(account: UsageLimitsReport["accounts"][number]): string {
  if (!account.instanceId) return account.label;
  const driver = providerClients.get(account.driver)?.label ?? String(account.driver);
  const instance =
    account.displayName?.trim() ||
    (String(account.instanceId) !== String(account.driver) ? account.instanceId : "");
  return instance && instance.toLowerCase() !== driver.toLowerCase()
    ? `${driver} · ${instance}`
    : driver;
}

function AccountSummary({ account }: { readonly account: UsageLimitsReport["accounts"][number] }) {
  const gt = useGT();
  const label = accountLabel(account);
  return (
    <>
      {label.includes("@") ? (
        <RedactedSensitiveText
          key={label}
          value={label}
          ariaLabel={gt`Toggle account label visibility`}
          revealTooltip={gt`Click to reveal account`}
          hideTooltip={gt`Click to hide account`}
          className="max-w-full truncate align-bottom font-sans text-xs leading-normal"
        />
      ) : (
        label
      )}
      {account.plan ? ` · ${account.plan}` : null}
    </>
  );
}

export function usageLimitsBannerItem(
  id: string,
  report: UsageLimitsReport,
  environmentId: EnvironmentId,
  onDismiss: () => void,
  resolve: MessageResolver = koreanMessages,
): ComposerBannerStackItem {
  const [first] = report.accounts;
  const single = report.accounts.length === 1 && first ? first : null;
  const summary = single ? (
    <AccountSummary account={single} />
  ) : (
    resolve(
      msg`${plural(
        { count: report.accounts.length },
        {
          one: part`${{ count: report.accounts.length }} account`,
          other: part`${{ count: report.accounts.length }} accounts`,
        },
      )}`,
    )
  );
  return {
    id,
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg("Usage limits")),
    description: summary,
    dismissLabel: resolve(msg("Dismiss usage limits")),
    onDismiss,
    children: <UsageLimitsBannerBody report={report} environmentId={environmentId} />,
  };
}

const DismissedFallbackWindowSchema = Schema.NullOr(Schema.String);

export function useModelFallbackBannerItem({
  environmentId,
  resolution,
  selectedModel,
  defaultSelection,
  providers,
  timestampFormat,
  now,
  onProviderModelSelect,
}: {
  readonly environmentId: EnvironmentId;
  readonly resolution: ReturnType<typeof resolveNewThreadModelSelection> | null;
  readonly selectedModel: ModelSelection | null;
  readonly defaultSelection: ModelSelection | null;
  readonly providers: readonly ServerProvider[];
  readonly timestampFormat: TimestampFormat;
  readonly now: number;
  readonly onProviderModelSelect: (instanceId: ProviderInstanceId, model: string) => void;
}): ComposerBannerStackItem | null {
  const resolve = useMessages();
  const [dismissedFallbackWindow, setDismissedFallbackWindow] = useLocalStorage(
    `liverary:fallback-notice-dismissed:${environmentId}`,
    null,
    DismissedFallbackWindowSchema,
  );
  if (!resolution?.fallback || !defaultSelection) return null;
  const {
    selection,
    fallback: { provider, resetsAt },
  } = resolution;
  if (
    !selection ||
    (selectedModel &&
      (selectedModel.instanceId !== selection.instanceId ||
        selectedModel.model !== selection.model))
  )
    return null;
  const fallbackWindow = `${provider.instanceId}:${resetsAt ?? ""}`;
  if (fallbackWindow === dismissedFallbackWindow) return null;

  const fallbackModelName =
    providers
      .find((entry) => entry.instanceId === selection.instanceId)
      ?.models.find((model) => model.slug === selection.model)?.name ?? selection.model;
  const defaultModelName =
    provider.models.find((model) => model.slug === defaultSelection.model)?.name ??
    defaultSelection.model;
  const defaultProviderName = provider.displayName ?? provider.driver;
  return {
    id: "fallback-model",
    variant: "info",
    icon: <GaugeIcon />,
    title: resolve(msg`Using ${{ model: fallbackModelName }}`),
    description: resetsAt
      ? resolve(
          msg`${{ provider: defaultProviderName }} is out of usage · resets ${{
            time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, resolve),
          }}`,
        )
      : resolve(msg`${{ provider: defaultProviderName }} is out of usage`),
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onClick={() => onProviderModelSelect(defaultSelection.instanceId, defaultSelection.model)}
      >
        {resolve(msg`Use ${{ model: defaultModelName }}`)}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss fallback model notice")),
    onDismiss: () => setDismissedFallbackWindow(fallbackWindow),
  };
}

function UsageLimitsBannerBody({
  report,
  environmentId,
}: {
  readonly report: UsageLimitsReport;
  readonly environmentId: EnvironmentId;
}) {
  const messages = useMessages();
  const now = Date.parse(report.createdAt);
  return (
    <ComposerBanner.Scroll>
      <ComposerBanner.Body className="flex flex-col gap-2 pt-1 pb-1.5 pe-2">
        {report.accounts.map((account) => {
          const resetCreditInput =
            account.resetCreditInput ??
            (account.instanceId ? { instanceId: account.instanceId } : undefined);
          const notice = limitsNotice(account.limits, messages);
          const externalUsage = account.limits.externalUsage;
          return (
            <div key={account.id} className="flex min-w-0 flex-col gap-1">
              {report.accounts.length > 1 ? (
                <span className="truncate text-xs text-muted-foreground">
                  <AccountSummary account={account} />
                </span>
              ) : null}
              {notice ? (
                <span className="text-xs text-muted-foreground">{notice}</span>
              ) : (
                <LimitWindows
                  compact
                  driver={account.driver}
                  accentColor={account.accentColor}
                  windows={account.limits.windows}
                  now={now}
                />
              )}
              {externalUsage ? (
                <Button
                  size="sm"
                  variant="link"
                  className="self-start"
                  onClick={() => void ensureLocalApi().shell.openExternal(externalUsage.url)}
                >
                  <T>Manage usage</T>
                </Button>
              ) : null}
              {resetCreditInput && account.limits.resetCredits ? (
                <ResetCredits
                  environmentId={environmentId}
                  input={resetCreditInput}
                  credits={account.limits.resetCredits}
                  now={now}
                />
              ) : null}
            </div>
          );
        })}
        {report.notices.map((notice) => (
          <span key={notice} className="text-xs text-muted-foreground">
            {notice}
          </span>
        ))}
      </ComposerBanner.Body>
    </ComposerBanner.Scroll>
  );
}

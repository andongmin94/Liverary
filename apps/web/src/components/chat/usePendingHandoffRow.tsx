import { useAtomValue } from "@effect/atom-react";
import { resolvePendingHandoff } from "@liverary/client-runtime/handoff";
import { resolveProvidersForCwd } from "@liverary/client-runtime/providerSkills";
import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import type { ServerProvider } from "@liverary/contracts/server";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import type { selectPendingHandoffSource } from "./threadSelections";
import { HandoffRow } from "./V2LifecycleRow";

const EMPTY_PROVIDERS: ServerProvider[] = [];

// Keep a standalone handoff footer stable when provider checks only change timestamps.
export function usePendingHandoffRow(
  environmentId: EnvironmentId,
  providerEnvironmentId: EnvironmentId | undefined,
  cwd: string | null,
  projection: ReturnType<typeof selectPendingHandoffSource>,
  selection: ModelSelection | null | undefined,
  entries: readonly ProviderInstanceEntry[],
  freshSession: boolean,
) {
  const providers = useAtomValue(
    providersIgnoringCheckedAtAtom(providerEnvironmentId ?? environmentId),
  );
  const available = providerEnvironmentId === undefined ? EMPTY_PROVIDERS : providers;
  const usable = entries.some(
    (entry) => entry.instanceId === selection?.instanceId && entry.enabled && entry.isAvailable,
  );
  const endpoints = resolvePendingHandoff(
    projection,
    usable ? selection : null,
    available,
    freshSession,
  );
  if (endpoints === null) return null;
  return (
    <div className="chat-content-lane">
      <HandoffRow
        environmentId={environmentId}
        endpoints={endpoints}
        providers={resolveProvidersForCwd(available, cwd)}
        pending
      />
    </div>
  );
}

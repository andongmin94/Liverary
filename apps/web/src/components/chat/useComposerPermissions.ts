import {
  clampManagedRuntimeMode,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ServerProvider,
} from "@liverary/contracts";
import { useMessages } from "gt-react";

import { useManagedPolicy } from "../../state/managedPolicy";
import {
  runtimeModeLimitsTarget,
  useProviderRuntimeModeLimits,
} from "../../state/runtimeModeLimits";
import {
  draftRuntimeModeLimitsInstance,
  draftSupportedRuntimeModes,
  resolveCompatibleRuntimeMode,
  resolveRuntimeModeOptions,
  runtimeModeDenial,
} from "./runtimeModeConfig";

export type ComposerPermissions = ReturnType<typeof useComposerPermissions>;

/** Both pickers and the send checks must use the same provider, folder and policy. */
export function useComposerPermissions(input: {
  environmentId: EnvironmentId | null;
  projectId: ProjectId | null;
  runtimeMode: RuntimeMode;
  provider: Pick<ServerProvider, "instanceId" | "supportedRuntimeModes"> | undefined;
  multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  providerStatuses: ReadonlyArray<ServerProvider>;
  cwd: string | null;
}) {
  const {
    environmentId,
    projectId,
    runtimeMode,
    provider,
    multipleModelSelections,
    providerStatuses,
    cwd,
  } = input;
  const messages = useMessages();
  const policy = useManagedPolicy(environmentId);
  const limitsFor = runtimeModeLimitsTarget(
    environmentId,
    draftRuntimeModeLimitsInstance(provider?.instanceId, multipleModelSelections),
    cwd,
  );
  const limits = useProviderRuntimeModeLimits(limitsFor);
  const { modes, mode } = resolveCompatibleRuntimeMode(
    runtimeMode,
    draftSupportedRuntimeModes(
      provider?.supportedRuntimeModes,
      multipleModelSelections,
      providerStatuses,
    ),
  );
  // A policy ceiling blocks sending. Folder limits disable individual choices and local file paths.
  const ceilingDenial = runtimeModeDenial(policy, mode, messages);
  return {
    policyAllowsProviders: policy?.limits?.providers?.allowedDrivers?.length !== 0,
    scope: { environmentId, projectId, limitsFor },
    mode,
    options: resolveRuntimeModeOptions(modes, policy, messages, limits),
    limits,
    ceilingDenial,
    ceilingFallback:
      ceilingDenial === undefined ? undefined : clampManagedRuntimeMode(policy, mode, modes),
  };
}

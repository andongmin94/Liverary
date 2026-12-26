import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { ProviderInstanceId } from "@liverary/contracts/providerInstance";
import type { ProviderRuntimeModeLimit } from "@liverary/contracts/server";
import { createContext } from "react";
import { useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import type { ProjectId } from "@liverary/contracts";

export interface RuntimeModeLimitsTarget {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}

const NO_LIMITS: ReadonlyArray<ProviderRuntimeModeLimit> = [];

// A multi-provider draft still has a settings scope without a single target for limits.
export const ComposerPermissionsContext = createContext<{
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly limitsFor: RuntimeModeLimitsTarget | null;
}>({ environmentId: null, projectId: null, limitsFor: null });

export function runtimeModeLimitsTarget(
  environmentId: EnvironmentId | null,
  instanceId: ProviderInstanceId | undefined,
  cwd: string | null,
): RuntimeModeLimitsTarget | null {
  return environmentId && instanceId && cwd ? { environmentId, instanceId, cwd } : null;
}

/**
 * Modes the provider offers that cannot run in `target`'s folder. Empty until the server
 * answers and when it cannot, so a mode is only ever marked on a known reason. `mountScope`
 * gives a second reader its own mount, which asks again when the answer is a few seconds old.
 */
export function useProviderRuntimeModeLimits(
  target: RuntimeModeLimitsTarget | null,
  mountScope?: "picker",
): ReadonlyArray<ProviderRuntimeModeLimit> {
  const { data } = useEnvironmentQuery(
    target === null
      ? null
      : serverEnvironment.providerRuntimeModeLimits(
          {
            environmentId: target.environmentId,
            input: { instanceId: target.instanceId, cwd: target.cwd },
          },
          mountScope,
        ),
  );
  return data?.limits ?? NO_LIMITS;
}

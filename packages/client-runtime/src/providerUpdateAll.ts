import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@liverary/contracts/model";
import {
  type ProviderDriverKind,
  type ProviderInstanceId,
} from "@liverary/contracts/providerInstance";
import type { ServerProvider } from "@liverary/contracts/server";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import { thrownErrorMessage } from "./errors/translatable.ts";
import { getProviderRestartNotice } from "./providerUpdate.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "./state/runtime.ts";

export type ProviderUpdateCandidate = ServerProvider & {
  readonly versionAdvisory: NonNullable<ServerProvider["versionAdvisory"]> & {
    readonly status: "behind_latest";
    readonly latestVersion: string;
  };
};

function getProviderUpdatedDescription(providerCount: number, resolve: M): string {
  return providerCount === 1
    ? resolve(msg("New sessions will use the updated provider."))
    : resolve(msg("New sessions will use the updated providers."));
}

export interface ProviderUpdateRun {
  readonly environmentId: EnvironmentId;
  readonly machineLabel: string;
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly result: AtomCommandResult<
    { readonly providers: ReadonlyArray<ServerProvider> },
    unknown
  >;
}

export type ProviderUpdateRunOutcome =
  | { readonly status: "interrupted" }
  | {
      readonly status: "updated";
      readonly driver: ProviderDriverKind;
      readonly message: string | null;
    }
  | { readonly status: "failed"; readonly line: string };

export function getProviderUpdateRunOutcome(
  run: ProviderUpdateRun,
  resolve: M = mSource,
): ProviderUpdateRunOutcome {
  if (isAtomCommandInterrupted(run.result)) return { status: "interrupted" };
  const label = `${run.machineLabel} · ${PROVIDER_DISPLAY_NAMES[run.driver] ?? run.driver}`;
  if (run.result._tag === "Failure") {
    const error = squashAtomCommandFailure(run.result);
    return {
      status: "failed",
      line: `${label}: ${thrownErrorMessage(error, resolve) ?? resolve(msg("Provider update failed."))}`,
    };
  }
  const provider = run.result.value.providers.find(
    (candidate) => candidate.instanceId === run.instanceId,
  );
  const updateState = provider?.updateState;
  const restartNotice = provider ? getProviderRestartNotice(provider) : null;
  return updateState?.status === "succeeded"
    ? {
        status: "updated",
        driver: run.driver,
        message: restartNotice ? `${label}: ${restartNotice}` : null,
      }
    : {
        status: "failed",
        line: `${label}: ${updateState?.message ?? resolve(msg("Provider update did not finish."))}`,
      };
}

export function countUpdatedProviders(outcomes: ReadonlyArray<ProviderUpdateRunOutcome>) {
  return new Set(
    outcomes.flatMap((outcome) => (outcome.status === "updated" ? [outcome.driver] : [])),
  ).size;
}

export function getProviderUpdateRunToastView(
  runs: ReadonlyArray<ProviderUpdateRun>,
  resolve: M = mSource,
): {
  readonly type: "success" | "error";
  readonly title: string;
  readonly description: string;
} | null {
  const settled = runs
    .map((run) => getProviderUpdateRunOutcome(run, resolve))
    .filter((outcome) => outcome.status !== "interrupted");
  if (settled.length === 0) {
    return null;
  }
  const failureLines = settled.flatMap((outcome) =>
    outcome.status === "failed" ? [outcome.line] : [],
  );
  const successMessages = [
    ...new Set(
      settled.flatMap((outcome) =>
        outcome.status === "updated" && outcome.message ? [outcome.message] : [],
      ),
    ),
  ];
  if (failureLines.length === 0) {
    const count = countUpdatedProviders(settled);
    return {
      type: "success",
      title:
        count === 1
          ? resolve(msg("Provider updated"))
          : resolve(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} providers updated`,
                  other: part`${{ count }} providers updated`,
                },
              )}`,
            ),
      description: successMessages.join("\n") || getProviderUpdatedDescription(count, resolve),
    };
  }
  return {
    type: "error",
    title:
      failureLines.length < settled.length
        ? resolve(
            msg`${plural(
              { total: settled.length },
              {
                one: part`${{ failed: failureLines.length }} of ${{ total: settled.length }} provider updates failed`,
                other: part`${{ failed: failureLines.length }} of ${{ total: settled.length }} provider updates failed`,
              },
            )}`,
          )
        : settled.length === 1
          ? resolve(msg("Provider update failed"))
          : resolve(msg("Provider updates failed")),
    description: [...failureLines, ...successMessages].join("\n"),
  };
}

export interface ProviderUpdateMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly candidates: ReadonlyArray<Pick<ServerProvider, "driver" | "instanceId">>;
}

/** Updates every machine's providers at once. */
export async function updateProvidersOn(
  machines: ReadonlyArray<ProviderUpdateMachine>,
  updateProvider: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly provider: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
    };
  }) => Promise<ProviderUpdateRun["result"]>,
  onMachineFinished?: (
    environmentId: EnvironmentId,
    runs: ReadonlyArray<ProviderUpdateRun>,
  ) => void,
): Promise<ReadonlyArray<ProviderUpdateRun>> {
  const batches = await Promise.all(
    machines.map(async ({ environmentId, label, candidates }) => {
      const runs = await Promise.all(
        candidates.map(async ({ driver, instanceId }): Promise<ProviderUpdateRun> => ({
          environmentId,
          machineLabel: label,
          driver,
          instanceId,
          result: await updateProvider({
            environmentId,
            input: { provider: driver, instanceId },
          }),
        })),
      );
      onMachineFinished?.(environmentId, runs);
      return runs;
    }),
  );
  return batches.flat();
}

import { ProviderDriverKind, TextGenerationError, type ServerProvider } from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriverCreateInput,
} from "@t3tools/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { SCENARIOS } from "../../../scripts/dev-replay/scenarios.ts";

const driverKind = ProviderDriverKind.make("devReplay");
const configSchema = Schema.Struct({});
const textUnavailable = () =>
  Effect.fail(
    new TextGenerationError({
      operation: "devReplay",
      detail: "Replay only supplies recorded conversation turns.",
    }),
  );

export function makeDevReplayDriver(command: string, agentPath: string) {
  return {
    driverKind,
    metadata: {
      displayName: "Replay (dev)",
      supportsMultipleInstances: false,
      hasDefaultInstance: false,
    },
    configSchema,
    defaultConfig: () => ({}),
    create: Effect.fn("DevReplayDriver.create")(function* ({
      instanceId,
      displayName,
      accentColor,
      enabled,
    }: ProviderDriverCreateInput<typeof configSchema.Type>) {
      const value: ServerProvider = {
        instanceId,
        driver: driverKind,
        displayName: displayName ?? "Replay (dev)",
        ...(accentColor && { accentColor }),
        enabled,
        installed: true,
        version: null,
        status: enabled ? "ready" : "disabled",
        auth: { status: "unknown" },
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        models: SCENARIOS.map(({ id, name }) => ({
          slug: id,
          name,
          isCustom: false,
          capabilities: null,
          isDefault: id === "showcase",
        })),
        slashCommands: [],
        skills: [],
        supportsTextGeneration: false,
      };
      const snapshot = Effect.succeed(value);
      const orchestrationAdapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: driverKind,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (input) =>
            AcpSessionRuntime.make({
              ...input,
              spawn: { command, args: [agentPath], cwd: input.cwd },
            }),
        },
      });
      return {
        instanceId,
        driverKind,
        displayName,
        accentColor,
        enabled,
        continuationIdentity: defaultProviderContinuationIdentity({ driverKind, instanceId }),
        orchestrationAdapter,
        snapshot: {
          getSnapshot: snapshot,
          refresh: snapshot,
          streamChanges: Stream.empty,
          applyUsageLimits: () => Effect.void,
          resolveMaintenance: () =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({
                provider: driverKind,
                packageName: null,
              }),
            ),
        },
        textGeneration: {
          generateTranscriptionPostProcessing: textUnavailable,
          generateCommitMessage: textUnavailable,
          generatePrContent: textUnavailable,
          generateBranchName: textUnavailable,
          generateThreadTitle: textUnavailable,
          generateReviewGuide: textUnavailable,
        },
      };
    }),
  };
}

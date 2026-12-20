import { ProviderDriverKind, ProviderInstanceId } from "@liverary/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { CodexProviderCapabilities } from "../Adapters/CodexAdapterSupport.ts";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@liverary/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

const instanceId = ProviderInstanceId.make("codex");
export const driver = ProviderDriverKind.make("codex");
export const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated task records"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** Every parent wake the orchestrator offers, for the tests to read. */
export class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("liverary-server/orchestration-v2/testkit/DelegatedTaskHarness/Offers") {}
const layerOffers = Layer.effect(
  Offers,
  Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
);
const layerDatabase = SqlitePersistence.layerMemory;
export const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Offers.pipe(
          Effect.map((offers) => ({
            offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
              Ref.update(offers, (seen) => [...seen, request]),
            take: Effect.never,
          })),
        ),
      ).pipe(Layer.provide(layerOffers)),
    },
  ),
  // The same memoized offers the queue above records into.
  layerOffers,
);

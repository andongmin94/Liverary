import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@liverary/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for guest shares"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
  EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "guest-share" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:guest-share");
const guestMessageId = GuestMessageId.make("guest-message:one");

it.effect.each(["thread.create", "message.dispatch"] as const)(
  "drops guest attribution that a client sends on its own message via %s",
  (source) =>
    Effect.gen(function* () {
      const message = {
        messageId: MessageId.make("owner-message"),
        text: "Mine",
        context: { version: 1, records: [], guest: { guestMessageId, name: "Sam", text: "Mine" } },
        attachments: [],
      } as const;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-guest-share"),
        threadId,
        projectId: ProjectId.make("project:guest-share"),
        title: "Review me",
        modelSelection: { instanceId, model: "gpt-5.1-codex" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
        ...(source === "thread.create" ? { initialMessage: message } : {}),
      });
      if (source === "message.dispatch") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("owner-message"),
          threadId,
          ...message,
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const projection = yield* projections.getThreadProjection(threadId);
      const sent = projection.messages.find(
        (message) => message.id === MessageId.make("owner-message"),
      );
      assert.isDefined(sent);
      assert.isUndefined(sent.context?.guest);
    }).pipe(Effect.provide(layerTest)),
);

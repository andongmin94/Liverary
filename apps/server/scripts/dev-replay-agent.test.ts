import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { parseReplayTurns, SCENARIOS } from "./dev-replay-agent.ts";
import { ProviderSessionId, ThreadId } from "@liverary/contracts/baseSchemas";
import { ProviderInstanceId } from "@liverary/contracts/providerInstance";
import * as AdapterHarness from "@liverary/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@liverary/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as DocumentText from "../src/provider/DocumentText.ts";
import { ProviderDriverKind } from "@liverary/contracts";
import { AcpProviderCapabilities, makeAcpAdapter } from "@liverary/provider-acp/server/adapter";
import { extractAcpSubagentSessionEvent } from "@liverary/provider-acp/server/subagentSessions";
import * as AcpSessionRuntime from "@liverary/provider-acp/server/AcpSessionRuntime";

// The v2 scenarios exist to show subagents and background work in a dev server, which only
// the real adapter decides; this runs the agent process through it.
const layer = DocumentText.layer.pipe(Layer.provideMerge(AdapterHarness.testLayer()));

const openReplayV2 = Effect.fn("openReplayV2")(function* (scenario: string) {
  const path = yield* Path.Path;
  const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
    prefix: "liverary-dev-replay-",
  });
  const instanceId = ProviderInstanceId.make("devReplayV2");
  const agentPath = yield* path.fromFileUrl(new URL("./dev-replay-agent.ts", import.meta.url));
  const adapter = yield* makeAcpAdapter({
    instanceId,
    continuationRequests: { offer: () => Effect.void },
    selfInvocation: yield* resolveSelfInvocation(),
    flavor: {
      followAgentWorkState: true,
      extractSubagentSessionEvent: extractAcpSubagentSessionEvent,
      driver: ProviderDriverKind.make("devReplay"),
      capabilities: AcpProviderCapabilities,
      makeRuntime: (input) =>
        AcpSessionRuntime.make({
          ...input,
          spawn: {
            command: process.execPath,
            args: [agentPath, "--acp-v2"],
            cwd: input.cwd,
            env: { LIVERARY_DEV_REPLAY_MAX_DELAY_MS: "20" },
          },
        }),
    },
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: ThreadId.make(`thread-dev-replay-${scenario}`),
    providerSessionId: ProviderSessionId.make(`session-dev-replay-${scenario}`),
    modelSelection: { instanceId, model: scenario },
    runtimeMode: "full-access",
    cwd,
  });
  return { harness, thread: yield* harness.ensureThread() };
});

it.effect.each(SCENARIOS)("can replay the advertised $id scenario", ({ file, id }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const source = yield* path.fromFileUrl(new URL(file, import.meta.url));
    const turns = parseReplayTurns(yield* (yield* FileSystem.FileSystem).readFileString(source));
    assert.isAtLeast(turns.length, id === "multi-turn" ? 2 : 1);
    for (const turn of turns) assert.isNotEmpty(turn.frames);
  }).pipe(Effect.provide(NodeServices.layer)),
);

describe("dev-replay-agent --acp-v2", () => {
  it.live("shows subagents, one of them outliving the turn", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("subagents");
      assert.equal((yield* thread.turn("Split the review")).terminal.status, "completed");
      const statuses = harness.subagents().map((subagent) => subagent.status);
      assert.lengthOf(statuses, 5);
      assert.isTrue(statuses.includes("running"));
      yield* harness.awaitEventOf("subagent.updated", () =>
        harness.subagents().every((subagent) => subagent.status === "completed"),
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("leaves a background shell pending after the turn until it exits", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openReplayV2("background-shell");
      assert.equal((yield* thread.turn("Start the dev server")).terminal.status, "completed");
      const pending = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0,
      );
      assert.equal(
        pending.providerThread.pendingBackgroundTasks?.[0]?.description,
        "pnpm dev --port 4173",
      );
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 0,
      );
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});

import { assert, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@liverary/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { makeNode, makeTurnItem } from "../../../testkit/PersistenceFixtures.ts";
import { makeCodexRuntimeRequests } from "./CodexRuntimeRequests.ts";

it.effect("drops an approval interrupted while publishing, before the reply wait begins", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:test");
    const requestId = RuntimeRequestId.make("request:test");
    const node = makeNode(threadId, NodeId.make("node:test"), now, { runtimeRequestId: requestId });
    const publishing = yield* Deferred.make<void>();
    const requests = makeCodexRuntimeRequests((event) =>
      event.type === "runtime_request.updated"
        ? Deferred.succeed(publishing, undefined).pipe(Effect.andThen(Effect.never))
        : Effect.void,
    );
    const fiber = yield* requests
      .approve({
        node,
        turnItem: makeTurnItem(threadId, TurnItemId.make("item:test"), now, {
          type: "approval_request",
          requestId,
          requestKind: "command",
        }),
        request: {
          id: requestId,
          nodeId: node.id,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("session:test"),
          },
          createdAt: now,
          resolvedAt: null,
        },
      })
      .pipe(Effect.forkChild);
    yield* Deferred.await(publishing);
    yield* Fiber.interrupt(fiber);
    const late = yield* requests.respond({ requestId, decision: "accept" }).pipe(Effect.flip);
    assert.equal(late.requestId, requestId);
  }),
);

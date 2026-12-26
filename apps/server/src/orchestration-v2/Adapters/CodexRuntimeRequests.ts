import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import type {
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
} from "@liverary/contracts/providerPolicy";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { CODEX_DRIVER_KIND } from "./CodexAdapterSupport.ts";

interface RequestArtifacts {
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
  readonly request: OrchestrationV2RuntimeRequest;
}

type Pending =
  | {
      readonly type: "approval";
      readonly kind: OrchestrationV2RuntimeRequest["kind"];
      readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
    }
  | { readonly type: "user_input"; readonly answers: Deferred.Deferred<ProviderUserInputAnswers> };

export function makeCodexRuntimeRequests(
  emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>,
) {
  const pending = new Map<OrchestrationV2RuntimeRequest["id"], Pending>();

  const publish = Effect.fn("CodexAdapter.publishRuntimeRequest")(function* (
    artifacts: RequestArtifacts,
  ) {
    yield* emit({
      type: "node.updated",
      driver: CODEX_DRIVER_KIND,
      node: artifacts.node,
    });
    yield* emit({
      type: "turn_item.updated",
      driver: CODEX_DRIVER_KIND,
      turnItem: artifacts.turnItem,
    });
    yield* emit({
      type: "runtime_request.updated",
      driver: CODEX_DRIVER_KIND,
      threadId: artifacts.node.threadId,
      runtimeRequest: artifacts.request,
    });
  });

  const waitForReply = <A>(
    artifacts: RequestArtifacts,
    entry: Pending,
    reply: Deferred.Deferred<A>,
  ) =>
    Effect.acquireUseRelease(
      Effect.sync(() => pending.set(artifacts.request.id, entry)),
      () => publish(artifacts).pipe(Effect.andThen(Deferred.await(reply))),
      () =>
        Effect.sync(() => {
          if (pending.get(artifacts.request.id) === entry) pending.delete(artifacts.request.id);
        }),
    );

  const approve = Effect.fn("CodexAdapter.awaitApproval")(function* (artifacts: RequestArtifacts) {
    const decision = yield* Deferred.make<ProviderApprovalDecision>();
    return yield* waitForReply(
      artifacts,
      { type: "approval", kind: artifacts.request.kind, decision },
      decision,
    );
  });

  const ask = Effect.fn("CodexAdapter.awaitUserInput")(function* (artifacts: RequestArtifacts) {
    const answers = yield* Deferred.make<ProviderUserInputAnswers>();
    return yield* waitForReply(artifacts, { type: "user_input", answers }, answers);
  });

  const respond = Effect.fn("CodexAdapter.respondToRuntimeRequest")(function* ({
    requestId,
    answers,
    decision,
  }: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput) {
    const invalid = (detail: string) =>
      new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
        driver: CODEX_DRIVER_KIND,
        requestId,
        cause: new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CODEX_DRIVER_KIND,
          detail,
        }),
      });
    const entry = pending.get(requestId);
    if (!entry) return yield* invalid(`No pending Codex runtime request ${requestId}.`);
    if (entry.type === "user_input") {
      if (answers === undefined)
        return yield* invalid(`Codex user input request ${requestId} requires answers.`);
      yield* Deferred.succeed(entry.answers, answers);
      return;
    }
    if (decision === undefined)
      return yield* invalid(
        `Codex ${entry.kind} request ${requestId} requires an approval decision.`,
      );
    yield* Deferred.succeed(entry.decision, decision);
  });

  return { publish, approve, ask, respond };
}

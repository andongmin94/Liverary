import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalDecision,
  ProviderUserInputAnswers,
  RuntimeRequestId,
} from "@liverary/contracts";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { CLAUDE_PROVIDER } from "./ClaudeAdapterSupport.ts";

interface RequestSource<Context> {
  readonly subagent?:
    | {
        readonly task: Pick<OrchestrationV2ExecutionNode, "id">;
        readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
      }
    | undefined;
  readonly context: Context;
  readonly nativeRequestId: string;
  readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
}

type Approval = Pick<
  Extract<OrchestrationV2TurnItem, { readonly type: "approval_request" }>,
  "requestKind" | "prompt" | "appName" | "pushHooks" | "options" | "reason" | "fullAccessOverride"
>;

interface UserInput {
  readonly requestKind: "user_input";
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

type ClaudeApprovalResponse = {
  readonly decision: ProviderApprovalDecision;
  readonly feedback?: string;
};

type ResponseInput = ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput;

export function makeClaudeRuntimeRequests<
  Context extends {
    readonly input: ProviderAdapter.ProviderAdapterTurnInput;
    readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  },
>(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  emitProviderEvent: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>,
  resolveItemOrdinal: (context: Context, nativeItemId: string) => Effect.Effect<number>,
) {
  const pending = new Map<
    RuntimeRequestId,
    (response: ResponseInput) => Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>
  >();

  // Creation and publication are covered by the SDK callback's approval or input span.
  const build = Effect.fnUntraced(function* (
    source: RequestSource<Context>,
    card: Approval | UserInput,
  ) {
    const createdAt = yield* DateTime.now;
    const requestId = yield* idAllocator.allocate.runtimeRequest({
      driver: CLAUDE_PROVIDER,
      providerTurnId: source.context.providerTurnId,
      nativeRequestId: source.nativeRequestId,
    });
    const runId = source.subagent === undefined ? source.context.input.runId : null;
    const providerTurnId = source.subagent === undefined ? source.context.providerTurnId : null;
    const nodeId = idAllocator.derive.approvalNode({ requestId });
    const providerSessionId = source.context.input.providerThread.providerSessionId;
    if (providerSessionId === null) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: `Provider thread ${source.context.input.providerThread.id} is missing a provider session id.`,
      });
    }
    const ordinal = yield* resolveItemOrdinal(
      source.context,
      `${source.nativeRequestId}:approval:${source.nativeRequestId}`,
    );
    const nativeItemRef = {
      driver: CLAUDE_PROVIDER,
      nativeId: source.nativeRequestId,
      strength: "strong" as const,
    };
    const node: OrchestrationV2ExecutionNode = {
      id: nodeId,
      threadId: source.context.input.threadId,
      runId,
      parentNodeId:
        source.parentNodeId ??
        source.subagent?.task.id ??
        idAllocator.derive.nodeFromProviderItem({
          driver: CLAUDE_PROVIDER,
          nativeItemId: source.nativeRequestId,
        }),
      rootNodeId: source.subagent?.rootNodeId ?? source.context.input.rootNodeId,
      kind: card.requestKind !== "user_input" ? "approval_request" : "user_input_request",
      status: "waiting",
      countsForRun: false,
      providerThreadId: source.context.input.providerThread.id,
      providerTurnId,
      nativeItemRef,
      runtimeRequestId: requestId,
      checkpointScopeId: null,
      startedAt: createdAt,
      completedAt: null,
    };
    const request: OrchestrationV2RuntimeRequest = {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: nativeItemRef,
      kind: card.requestKind,
      status: "pending",
      responseCapability: {
        type: "live",
        providerSessionId,
        ...(card.requestKind !== "user_input" && card.requestKind !== "mcp-elicitation"
          ? { supportsFeedback: true }
          : {}),
      },
      createdAt,
      resolvedAt: null,
    };
    const turnItem: OrchestrationV2TurnItem = {
      id: idAllocator.derive.approvalTurnItem({ requestId }),
      threadId: source.context.input.threadId,
      runId,
      nodeId,
      providerThreadId: source.context.input.providerThread.id,
      providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal,
      status: "waiting",
      title: null,
      startedAt: createdAt,
      completedAt: null,
      updatedAt: createdAt,
      ...(card.requestKind === "user_input"
        ? { type: "user_input_request" as const, requestId, questions: [...card.questions] }
        : { type: "approval_request" as const, requestId, ...card }),
    };
    return { node, request, turnItem };
  });

  // SDK hooks can withdraw a card before anyone answers. Finish all three records.
  const withdraw = Effect.fn("ClaudeAdapter.withdrawRequest")(function* ({
    node,
    request,
    turnItem,
  }: Effect.Success<ReturnType<typeof build>>) {
    const now = yield* DateTime.now;
    const closeRequest = emitProviderEvent({
      type: "runtime_request.updated",
      driver: CLAUDE_PROVIDER,
      ...(request.providerTurnId === null ? { threadId: node.threadId } : {}),
      runtimeRequest: { ...request, status: "cancelled", resolvedAt: now },
    });
    if (request.kind !== "mcp-elicitation") yield* closeRequest;
    yield* emitProviderEvent({
      type: "node.updated",
      driver: CLAUDE_PROVIDER,
      node: { ...node, status: "cancelled", completedAt: now },
    });
    yield* emitProviderEvent({
      type: "turn_item.updated",
      driver: CLAUDE_PROVIDER,
      turnItem: { ...turnItem, status: "cancelled", completedAt: now, updatedAt: now },
    });
    if (request.kind === "mcp-elicitation") yield* closeRequest;
  });

  // The two wait spans below cover registration, publication and the SDK abort signal.
  const ask = Effect.fnUntraced(function* <A>(
    source: RequestSource<Context>,
    card: Approval | UserInput,
    signal: AbortSignal,
    cancelled: A,
    decode: (
      input: ResponseInput,
    ) => Effect.Effect<A, ProviderAdapter.ProviderAdapterProtocolError>,
  ) {
    const artifacts = yield* build(source, card);
    const { node, request, turnItem } = artifacts;
    const answer = yield* Deferred.make<A>();
    const abort = Effect.callback<A>((resume) => {
      const cancel = () => resume(Effect.succeed(cancelled));
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      return Effect.sync(() => signal.removeEventListener("abort", cancel));
    });
    const value = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        pending.set(request.id, (input) =>
          decode(input).pipe(
            Effect.flatMap((reply) => Deferred.succeed(answer, reply)),
            Effect.asVoid,
          ),
        );
      }),
      () =>
        Effect.gen(function* () {
          yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver: CLAUDE_PROVIDER,
            ...(request.providerTurnId === null ? { threadId: node.threadId } : {}),
            runtimeRequest: request,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem,
          });
          return yield* Effect.raceFirst(Deferred.await(answer), abort);
        }),
      () => Effect.sync(() => pending.delete(request.id)),
    );
    return { value, artifacts, answered: yield* Deferred.isDone(answer) };
  });

  const approve = Effect.fn("awaitClaudeApprovalDecision")(function* (
    source: RequestSource<Context>,
    card: Approval,
    signal: AbortSignal,
  ) {
    const { value, artifacts, answered } = yield* ask<ClaudeApprovalResponse>(
      source,
      card,
      signal,
      { decision: "cancel" },
      (input) =>
        input.decision === undefined
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude ${card.requestKind} request ${input.requestId} requires an approval decision.`,
              }),
            )
          : Effect.succeed({
              decision: input.decision,
              ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
            }),
    );
    if (
      card.requestKind === "mcp-elicitation"
        ? value.decision === "cancel" && signal.aborted
        : !answered
    )
      yield* withdraw(artifacts);
    return value;
  });

  const askUser = Effect.fn("awaitClaudeUserInputAnswers")(function* (
    source: RequestSource<Context>,
    questions: UserInput["questions"],
    signal: AbortSignal,
  ) {
    const { value, artifacts, answered } = yield* ask<ProviderUserInputAnswers>(
      source,
      { requestKind: "user_input", questions },
      signal,
      {},
      (input) => Effect.succeed(input.answers ?? {}),
    );
    if (!answered) yield* withdraw(artifacts);
    return value;
  });

  const respondToRuntimeRequest = Effect.fn("ClaudeAdapter.respondToRuntimeRequest")(
    function* (input: ResponseInput) {
      const respond = pending.get(input.requestId);
      if (respond === undefined) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `No pending Claude runtime request ${input.requestId}.`,
        });
      }
      yield* respond(input);
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
              driver: CLAUDE_PROVIDER,
              requestId: input.requestId,
              cause,
            }),
        ),
      ),
  );
  return { askUser, approve, respondToRuntimeRequest };
}

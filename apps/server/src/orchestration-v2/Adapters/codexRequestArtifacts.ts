import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
} from "@liverary/contracts/providerPolicy";
import { trimText, nonEmptyText } from "./codexToolProjection.ts";
import {
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import type { ThreadId, ProviderTurnId } from "@liverary/contracts/baseSchemas";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import {
  CODEX_DRIVER_KIND as CODEX_PROVIDER,
  codexNativeItemRef,
  toProtocolError,
} from "./CodexAdapterSupport.ts";

export interface CodexRequestContext {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly projectionThreadId: ThreadId;
  readonly projectionRunId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly providerTurnId: ProviderTurnId;
  readonly itemParentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
}
export function makeCodexRequestArtifacts<Turn extends CodexRequestContext>(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  rootCodexTurn: (context: Turn) => {
    readonly owner: Turn;
    readonly subagent: { readonly subagentNodeId: OrchestrationV2ExecutionNode["id"] } | null;
  },
  resolveItemOrdinal: (context: Turn, nativeItemId: string) => Effect.Effect<number>,
) {
  const buildApprovalRequestArtifacts = Effect.fn("CodexAdapter.buildApprovalRequestArtifacts")(
    function* (input: {
      readonly context: Turn;
      readonly nativeItemId: string;
      readonly nativeRequestId: string;
      readonly requestKind: ProviderRequestKind;
      readonly prompt?: string | null;
      readonly reason?: string | null | undefined;
      readonly appName?: string;
      readonly pushHooks?: ProviderApprovalPushHooks | undefined;
      readonly options?: ReadonlyArray<ProviderApprovalOption>;
    }) {
      const createdAt = yield* DateTime.now;
      const reason = trimText(input.reason);
      const { owner, subagent } = rootCodexTurn(input.context);
      const parentNodeId =
        subagent?.subagentNodeId ??
        idAllocator.derive.nodeFromProviderItem({
          driver: CODEX_PROVIDER,
          nativeItemId: input.nativeItemId,
        });
      const ordinal = yield* resolveItemOrdinal(
        owner,
        `${input.nativeItemId}:approval:${input.nativeRequestId}`,
      );
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver: CODEX_PROVIDER,
        providerTurnId: owner.providerTurnId,
        nativeRequestId: input.nativeRequestId,
      });
      const nodeId = idAllocator.derive.approvalNode({ requestId });
      const providerSessionId = owner.input.providerThread.providerSessionId;
      if (providerSessionId === null) {
        return yield* toProtocolError(
          `Provider thread ${owner.providerThread.id} is missing a provider session id.`,
        );
      }
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: owner.projectionThreadId,
        runId: owner.projectionRunId,
        parentNodeId,
        rootNodeId: owner.rootNodeId,
        kind: "approval_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: owner.providerThread.id,
        providerTurnId: owner.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: owner.providerTurnId,
        nativeRequestRef: {
          driver: CODEX_PROVIDER,
          nativeId: input.nativeRequestId,
          strength: "strong",
        },
        kind: input.requestKind,
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId,
        },
        createdAt,
        resolvedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: idAllocator.derive.approvalTurnItem({ requestId }),
        threadId: owner.projectionThreadId,
        runId: owner.projectionRunId,
        nodeId,
        providerThreadId: owner.providerThread.id,
        providerTurnId: owner.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        type: "approval_request",
        requestId,
        requestKind: input.requestKind,
        ...(input.prompt === null || input.prompt === undefined ? {} : { prompt: input.prompt }),
        ...(reason === undefined ? {} : { reason }),
        ...(input.appName === undefined ? {} : { appName: input.appName }),
        ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
        ...(input.options === undefined ? {} : { options: input.options }),
      };
      return { node, request, turnItem };
    },
  );

  const buildUserInputRequestArtifacts = Effect.fn("CodexAdapter.buildUserInputRequestArtifacts")(
    function* (input: {
      readonly context: Turn;
      readonly nativeItemId: string;
      readonly nativeRequestId: string;
      readonly questions: ReadonlyArray<CodexSchema.ToolRequestUserInputQuestion>;
      readonly responseMode?: "message";
    }) {
      const createdAt = yield* DateTime.now;
      const requestId = yield* idAllocator.allocate.runtimeRequest({
        driver: CODEX_PROVIDER,
        providerTurnId: input.context.providerTurnId,
        nativeRequestId: input.nativeRequestId,
      });
      const providerSessionId = input.context.input.providerThread.providerSessionId;
      if (providerSessionId === null) {
        return yield* toProtocolError(
          `Provider thread ${input.context.providerThread.id} is missing a provider session id.`,
        );
      }
      const nativeQuestionIds = new Map(
        input.questions.map((question, index) => [
          nonEmptyText(question.id, `question-${index + 1}`),
          question.id,
        ]),
      );
      const questions = input.questions.map((question, index) => ({
        id: nonEmptyText(question.id, `question-${index + 1}`),
        header: nonEmptyText(question.header, "Question"),
        question: nonEmptyText(question.question, "Choose an answer."),
        options:
          question.options?.map((option, optionIndex) => ({
            label: nonEmptyText(option.label, `Option ${optionIndex + 1}`),
            description: nonEmptyText(option.description, option.label),
          })) ?? [],
      }));
      const nodeId = idAllocator.derive.nodeFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const turnItemId = idAllocator.derive.turnItemFromProviderItem({
        driver: CODEX_PROVIDER,
        nativeItemId: input.nativeItemId,
      });
      const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
      const node: OrchestrationV2ExecutionNode = {
        id: nodeId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        parentNodeId: input.context.itemParentNodeId,
        rootNodeId: input.context.rootNodeId,
        kind: "user_input_request",
        status: "waiting",
        countsForRun: false,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        runtimeRequestId: requestId,
        checkpointScopeId: null,
        startedAt: createdAt,
        completedAt: null,
      };
      const request: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId,
        providerTurnId: input.context.providerTurnId,
        nativeRequestRef: {
          driver: CODEX_PROVIDER,
          nativeId: input.nativeRequestId,
          strength: "strong",
        },
        kind: "user_input",
        status: "pending",
        responseCapability:
          input.responseMode === "message"
            ? { type: "message" }
            : { type: "live", providerSessionId },
        createdAt,
        resolvedAt: null,
      };
      const turnItem: OrchestrationV2TurnItem = {
        id: turnItemId,
        threadId: input.context.projectionThreadId,
        runId: input.context.projectionRunId,
        nodeId,
        providerThreadId: input.context.providerThread.id,
        providerTurnId: input.context.providerTurnId,
        nativeItemRef: codexNativeItemRef(input.nativeItemId),
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        type: "user_input_request",
        requestId,
        questions,
        ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
      };
      return { node, request, turnItem, nativeQuestionIds };
    },
  );
  return { buildApprovalRequestArtifacts, buildUserInputRequestArtifacts };
}

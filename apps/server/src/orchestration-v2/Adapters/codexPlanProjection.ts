import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2PlanStep,
  OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { CODEX_DRIVER_KIND as CODEX_PROVIDER, codexNativeItemRef } from "./CodexAdapterSupport.ts";
import type { CodexRequestContext } from "./codexRequestArtifacts.ts";
import { nonEmptyText } from "./codexToolProjection.ts";

function codexPlanStepStatus(
  status: CodexSchema.V2TurnPlanStepStatus,
): OrchestrationV2PlanStep["status"] {
  switch (status) {
    case "completed":
      return "completed";
    case "inProgress":
      return "running";
    case "pending":
      return "pending";
  }
}

export interface CodexItemPosition {
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  planId?: OrchestrationV2PlanArtifact["id"];
}

type PlanUpdate =
  | { readonly markdown: string; readonly completed: boolean; readonly interrupted: boolean }
  | { readonly steps: OrchestrationV2PlanStep[]; readonly explanation?: string };

export function makeCodexPlanProjection<Turn extends CodexRequestContext>(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  resolveItemPosition: (context: Turn, nativeItemId: string) => Effect.Effect<CodexItemPosition>,
  emit: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>,
) {
  // Proposals stream on every coalesced delta. Only a complete checklist gets its own span.
  const project = Effect.fnUntraced(function* (
    context: Turn,
    nativeItemId: string,
    update: PlanUpdate,
  ) {
    const updatedAt = yield* DateTime.now;
    const threadId = context.projectionThreadId;
    const runId = context.projectionRunId;
    // The turn owns the item position, including late deltas while that turn settles.
    // Reusing an item name in another turn must allocate a fresh plan.
    const item = yield* resolveItemPosition(context, nativeItemId);
    if (item.planId === undefined) {
      item.planId = yield* idAllocator.allocate.plan({
        threadId,
        ...(runId === null ? {} : { runId }),
        driver: CODEX_PROVIDER,
      });
    }
    const { ordinal, startedAt, planId } = item;
    const identity = {
      driver: CODEX_PROVIDER,
      providerTurnId: context.providerTurnId,
      nativeItemId,
    };
    const nodeId = idAllocator.derive.nodeFromProviderItem(identity);
    const turnItemId = idAllocator.derive.turnItemFromProviderItem(identity);
    // Checklists arrive as complete snapshots. Finished proposals stay active until implemented.
    const status =
      "steps" in update
        ? "completed"
        : update.interrupted
          ? "interrupted"
          : update.completed
            ? "completed"
            : "running";
    const position = {
      threadId,
      runId,
      providerThreadId: context.providerThread.id,
      providerTurnId: context.providerTurnId,
      nativeItemRef: codexNativeItemRef(nativeItemId),
      startedAt,
      completedAt: status === "running" ? null : updatedAt,
    };
    const node: OrchestrationV2ExecutionNode = {
      ...position,
      id: nodeId,
      parentNodeId: context.itemParentNodeId,
      rootNodeId: context.rootNodeId,
      kind: "steps" in update ? "todo_list" : "plan",
      status,
      countsForRun: false,
      runtimeRequestId: null,
      checkpointScopeId: null,
    };
    const plan: OrchestrationV2PlanArtifact = {
      id: planId,
      threadId,
      runId,
      nodeId,
      status: "active",
      ...("steps" in update
        ? { kind: "todo_list" as const, ...update }
        : { kind: "proposed_plan" as const, markdown: update.markdown }),
    };
    const turnItem: OrchestrationV2TurnItem = {
      ...position,
      id: turnItemId,
      nodeId,
      parentItemId: null,
      ordinal,
      status,
      title: null,
      updatedAt,
      planId,
      ...("steps" in update
        ? { type: "todo_list" as const, ...update }
        : {
            type: "proposed_plan" as const,
            markdown: update.markdown,
            streaming: status === "running",
          }),
    };
    yield* emit({ type: "node.updated", driver: CODEX_PROVIDER, node });
    yield* emit({ type: "plan.updated", driver: CODEX_PROVIDER, plan });
    yield* emit({ type: "turn_item.updated", driver: CODEX_PROVIDER, turnItem });
  });

  const todo = Effect.fn("CodexAdapter.buildTodoListArtifacts")(function* (
    context: Turn,
    turnId: string,
    plan: readonly { readonly step: string; readonly status: CodexSchema.V2TurnPlanStepStatus }[],
    explanation: string | undefined,
  ) {
    const steps = plan.map((step, index) => ({
      id: `step-${index + 1}`,
      text: nonEmptyText(step.step, `Step ${index + 1}`),
      status: codexPlanStepStatus(step.status),
    }));
    yield* project(context, `turn-plan:${turnId}`, {
      ...(explanation === undefined ? {} : { explanation }),
      steps,
    });
  });
  return { project, todo };
}

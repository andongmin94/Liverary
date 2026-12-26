import {
  type ModelSelection,
  type NodeId,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2Command,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ProviderInstanceId,
  type ProviderThreadId,
  type RunId,
  type ThreadId,
  type TurnItemId,
  latestProviderTurnForAttempt,
  orchestrationV2RunWorkStartedAt,
} from "@liverary/contracts";
import type { IdAllocatorV2 } from "@liverary/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import type * as Effect from "effect/Effect";
import type * as Ref from "effect/Ref";
import type { PendingOrchestrationEffectV2, UnsettledEffectCancellation } from "./EffectOutbox.ts";
import type { OrchestratorV2Error } from "./OrchestratorErrors.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";

export type MessageCommand = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

export type DispatchMessage = (
  command: MessageCommand,
  events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
  effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
  options?: {
    readonly preserveQueueHold: boolean;
    readonly askingProviderThreadId?: ProviderThreadId | undefined;
  },
) => Effect.Effect<UnsettledEffectCancellation | undefined, OrchestratorV2Error>;

export function pendingProviderThread(
  derive: IdAllocatorV2["Service"]["derive"],
  input: {
    readonly driver: OrchestrationV2ProviderThread["driver"];
    readonly nativeThreadId: string;
    readonly threadId: ThreadId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly now: DateTime.Utc;
    readonly providerSessionId?: OrchestrationV2ProviderThread["providerSessionId"];
    readonly ordinal?: number;
  },
): OrchestrationV2ProviderThread {
  const {
    driver,
    nativeThreadId,
    threadId,
    providerInstanceId,
    now,
    providerSessionId = null,
    ordinal = null,
  } = input;
  return {
    id: derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: null,
    nativeConversationHeadRef: null,
    status: "not_loaded",
    firstRunOrdinal: ordinal,
    lastRunOrdinal: ordinal,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
}

export function handoffTurnItem(
  derive: IdAllocatorV2["Service"]["derive"],
  handoff: OrchestrationV2ContextHandoff,
  input: {
    readonly nodeId: NodeId;
    readonly ordinal: number;
    readonly title: string;
    readonly coveredRuns: ReadonlyArray<OrchestrationV2Run>;
    readonly modelSelection: ModelSelection;
  },
): OrchestrationV2TurnItem {
  const { threadId, targetRunId: runId, createdAt: now, toProviderThreadId } = handoff;
  const { nodeId, ordinal, title, coveredRuns, modelSelection } = input;
  const providers = new Set<ProviderInstanceId>();
  const selections = new Map<string, ModelSelection>();
  for (const run of coveredRuns) {
    providers.add(run.providerInstanceId);
    const key = `${run.modelSelection.instanceId}\0${run.modelSelection.model}`;
    selections.delete(key);
    selections.set(key, run.modelSelection);
  }
  return {
    id: derive.runSignalTurnItem({ runId, signal: `context-handoff:${handoff.id}` }),
    type: "handoff",
    threadId,
    runId,
    nodeId,
    providerThreadId: toProviderThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    contextHandoffId: handoff.id,
    fromProviderThreadIds: handoff.fromProviderThreadIds,
    toProviderThreadId,
    fromProviderInstanceIds: Array.from(providers),
    toProviderInstanceId: modelSelection.instanceId,
    fromModelSelections: Array.from(selections.values()),
    toModel: modelSelection.model,
    strategy: handoff.strategy,
    summary: handoff.summaryText,
  };
}

export function providerTurnForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts">,
  run: OrchestrationV2Run,
): OrchestrationV2ProviderTurn | undefined {
  if (run.activeAttemptId === null) {
    return undefined;
  }
  const latest = latestProviderTurnForAttempt(projection.providerTurns, run.activeAttemptId);
  if (latest !== undefined) {
    return latest;
  }
  const namedTurnId = projection.attempts.find(
    (candidate) => candidate.id === run.activeAttemptId,
  )?.providerTurnId;
  return namedTurnId === undefined || namedTurnId === null
    ? undefined
    : projection.providerTurns.find((turn) => turn.id === namedTurnId);
}

/**
 * Stamp at wake start; queued prompts lack start times and delegated results jump the queue.
 * Auto-drained agent messages continue active work; explicit queue starts reset it.
 */
export function wakeWorkStartedAt(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents">,
  trigger: Pick<
    OrchestrationV2ConversationMessage,
    "createdBy" | "creationSource" | "senderThreadId"
  > & {
    readonly notification?: unknown;
    readonly delegatedCompletion?: unknown;
    readonly restartContinuationOfRunId?: RunId | undefined;
  },
  delivery: "immediate" | "automatic-queue" | "explicit-queue" = "immediate",
): Pick<OrchestrationV2Run, "workStartedAt"> {
  if (
    trigger.notification === undefined &&
    trigger.delegatedCompletion === undefined &&
    trigger.restartContinuationOfRunId === undefined &&
    !(
      trigger.createdBy === "agent" &&
      trigger.creationSource === "mcp" &&
      trigger.senderThreadId !== undefined &&
      (delivery === "automatic-queue" ||
        (delivery === "immediate" &&
          projection.subagents.some(
            (subagent) =>
              subagent.origin === "app_owned" && subagent.childThreadId === trigger.senderThreadId,
          )))
    )
  ) {
    return {};
  }
  let previous: OrchestrationV2Run | undefined;
  for (const run of projection.runs) {
    if (run.startedAt === null) continue;
    const order =
      previous?.startedAt == null ? 1 : DateTime.Order(run.startedAt, previous.startedAt);
    if (order > 0 || (order === 0 && previous && run.ordinal > previous.ordinal)) previous = run;
  }
  return previous === undefined ? {} : { workStartedAt: orchestrationV2RunWorkStartedAt(previous) };
}

// Keep the author and scheduling metadata identical on the message and its timeline item.
function userMessageFields(source: MessageCommand | OrchestrationV2ConversationMessage) {
  return {
    createdBy: source.createdBy,
    creationSource: source.creationSource,
    ...(source.scheduledTaskId === undefined ? {} : { scheduledTaskId: source.scheduledTaskId }),
    ...(source.senderThreadId === undefined ? {} : { senderThreadId: source.senderThreadId }),
    ...(source.linkedSender === undefined ? {} : { linkedSender: source.linkedSender }),
    ...(source.idleCompaction === undefined ? {} : { idleCompaction: source.idleCompaction }),
    ...(source.context ? { context: source.context } : {}),
    attachments: source.attachments,
  };
}

export type MessageDispatch = {
  readonly command: MessageCommand;
  readonly askingProviderThreadId?: ProviderThreadId | undefined;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly continuedTaskId: OrchestrationV2Run["delegatedTaskId"];
  readonly outputSchema: OrchestrationV2Run["outputSchema"];
  readonly notification: OrchestrationV2ConversationMessage["notification"];
  readonly delegatedCompletion: OrchestrationV2ConversationMessage["delegatedCompletion"];
  readonly followsThreadSelection: boolean;
  readonly sourcePlan: Extract<
    OrchestrationV2ThreadProjection["plans"][number],
    { readonly kind: "proposed_plan" }
  > | null;
};

// Build the same user message for a new run, a live steer, or a queued message promoted to steer.
// Dispatch may have rewritten the text or resolved a background delivery before this point.
export function userMessageContent(
  delivery:
    | Pick<
        MessageDispatch,
        "command" | "askingProviderThreadId" | "text" | "notification" | "delegatedCompletion"
      >
    | OrchestrationV2ConversationMessage,
) {
  const { text, notification, delegatedCompletion } = delivery;
  const source = "command" in delivery ? delivery.command : delivery;
  return {
    ...userMessageFields(source),
    ...(delivery.askingProviderThreadId === undefined
      ? {}
      : { askingProviderThreadId: delivery.askingProviderThreadId }),
    id: "command" in delivery ? delivery.command.messageId : delivery.id,
    threadId: source.threadId,
    role: "user" as const,
    text,
    streaming: false,
    ...(delegatedCompletion === undefined ? {} : { delegatedCompletion }),
    ...(notification === undefined ? {} : { notification }),
  };
}

// The attempt, its root node and its checkpoint all describe the same start, including a restart.
export function pendingRunAttempt(
  run: OrchestrationV2Run & {
    readonly activeAttemptId: OrchestrationV2RunAttempt["id"];
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
  },
  input: {
    readonly reason: "initial" | "steering_restart";
    readonly attemptOrdinal: number;
    readonly checkpointScope: OrchestrationV2CheckpointScope | null;
    readonly now: DateTime.Utc;
  },
) {
  const {
    id: runId,
    threadId,
    activeAttemptId: attemptId,
    providerThreadId,
    providerInstanceId,
    rootNodeId,
  } = run;
  const { reason, attemptOrdinal, checkpointScope, now } = input;
  const attempt: OrchestrationV2RunAttempt = {
    id: attemptId,
    runId,
    attemptOrdinal,
    rootNodeId,
    providerInstanceId,
    providerThreadId,
    providerTurnId: null,
    reason,
    status: "pending",
    startedAt: null,
    completedAt: null,
  };
  const rootNode: OrchestrationV2ExecutionNode = {
    id: rootNodeId,
    threadId,
    runId,
    parentNodeId: null,
    rootNodeId,
    kind: "root_turn",
    status: "pending",
    countsForRun: true,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: checkpointScope?.id ?? null,
    startedAt: null,
    completedAt: null,
  };
  const context = { threadId, runId, nodeId: rootNodeId, providerInstanceId, occurredAt: now };
  const events: UnallocatedDomainEvent[] = [
    { ...context, type: "run-attempt.created", payload: attempt },
    { ...context, type: "node.updated", payload: rootNode },
  ];
  if (checkpointScope !== null) {
    events.push({ ...context, type: "checkpoint-scope.created", payload: checkpointScope });
  }
  return { context, events };
}

export function initialMessageRecords(
  input: MessageDispatch & {
    readonly runId: RunId;
    readonly attemptId: OrchestrationV2RunAttempt["id"];
    readonly rootNodeId: NodeId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointScope: OrchestrationV2CheckpointScope | null;
    readonly ordinal: number;
    readonly now: DateTime.Utc;
    readonly start: Pick<
      OrchestrationV2Run,
      | "status"
      | "queuePosition"
      | "queueHeld"
      | "explicitQueue"
      | "steerWhenReadyRunId"
      | "contextHandoffId"
      | "freshContext"
      | "workStartedAt"
      | "workspacePreparation"
    >;
  },
) {
  const {
    command,
    runId,
    attemptId,
    rootNodeId,
    ordinal,
    providerThreadId,
    modelSelection,
    now,
    continuedTaskId,
    outputSchema,
  } = input;
  const run = {
    id: runId,
    threadId: command.threadId,
    originCommandId: command.commandId,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId,
    userMessageId: command.messageId,
    rootNodeId,
    activeAttemptId: attemptId,
    requestedAt: now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    ...(command.sourcePlanRef === undefined ? {} : { sourcePlanRef: command.sourcePlanRef }),
    ...(command.restartContinuationOfRunId === undefined
      ? {}
      : { restartContinuationOfRunId: command.restartContinuationOfRunId }),
    ...(command.manualContinuationOfRunId === undefined
      ? {}
      : { manualContinuationOfRunId: command.manualContinuationOfRunId }),
    ...(command.usageLimitContinuationOfRunId === undefined
      ? {}
      : { usageLimitContinuationOfRunId: command.usageLimitContinuationOfRunId }),
    ...(continuedTaskId === undefined ? {} : { delegatedTaskId: continuedTaskId }),
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...input.start,
  } satisfies OrchestrationV2Run;
  const start = pendingRunAttempt(run, {
    reason: "initial",
    attemptOrdinal: 1,
    checkpointScope: input.checkpointScope,
    now,
  });
  const message: OrchestrationV2ConversationMessage = {
    ...userMessageContent(input),
    ...(input.followsThreadSelection ? { followsThreadSelection: true } : {}),
    runId,
    nodeId: rootNodeId,
    createdAt: now,
    updatedAt: now,
  };
  const plan = input.sourcePlan;
  const completedPlan: UnallocatedDomainEvent | null =
    plan === null
      ? null
      : {
          type: "plan.updated",
          threadId: plan.threadId,
          ...(plan.runId === null ? {} : { runId: plan.runId }),
          nodeId: plan.nodeId,
          occurredAt: now,
          payload: { ...plan, status: "completed" },
        };
  return { run, start, message, completedPlan };
}

// Queued and immediate runs share this order. When a thread changes providers the handoff
// must precede the first user message, even when a checkpoint is also recorded.
export function initialMessageEvents(
  { start, message }: ReturnType<typeof initialMessageRecords>,
  handoff: OrchestrationV2TurnItem | null = null,
): ReadonlyArray<UnallocatedDomainEvent> {
  const { context } = start;
  const events = [...start.events];
  if (handoff !== null) {
    events.push({ ...context, type: "turn-item.updated", payload: handoff });
  }
  events.push({ ...context, type: "message.updated", payload: message });
  return events;
}

export function userTurnItemFields(
  message: OrchestrationV2ConversationMessage,
  id: TurnItemId,
  runId: RunId,
  nodeId: NodeId,
  ordinal: number,
) {
  return {
    ...userMessageFields(message),
    id,
    threadId: message.threadId,
    runId,
    nodeId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    title: null,
    type: "user_message" as const,
    messageId: message.id,
    text: message.text,
  };
}

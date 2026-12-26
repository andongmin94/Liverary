import {
  type CommandId,
  type ThreadId,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ProviderTurn,
  type ProviderSessionId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadReference,
  type OrchestrationV2TurnItem,
  RUN_STOPPED_BY_PROVIDER_REASON,
  RUN_STOPPED_BY_USER_REASON,
} from "@liverary/contracts";
import type * as DateTime from "effect/DateTime";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";

import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { findPreparationItem } from "./preparedRun.ts";

export function makeInterruptRequestTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly nodeId: OrchestrationV2ExecutionNode["id"];
  readonly providerThreadId: OrchestrationV2ProviderThread["id"];
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
  readonly ordinal: number;
  readonly reason: string | undefined;
  readonly stoppedBy?: OrchestrationV2ThreadReference | undefined;
  readonly now: DateTime.Utc;
}): Extract<OrchestrationV2TurnItem, { type: "run_interrupt_request" }> {
  const { run, now } = input;
  return {
    id: input.idAllocator.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-request" }),
    threadId: run.threadId,
    runId: run.id,
    nodeId: input.nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed",
    title: "Interrupt requested",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "run_interrupt_request",
    message: input.reason ?? RUN_STOPPED_BY_USER_REASON,
    ...(input.stoppedBy === undefined ? {} : { stoppedBy: input.stoppedBy }),
  };
}

export function makeInterruptResultTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly reason: string | undefined;
  readonly completedAt: DateTime.Utc;
  readonly beforeStartRequest?: Extract<OrchestrationV2TurnItem, { type: "run_interrupt_request" }>;
}): OrchestrationV2TurnItem {
  return {
    id: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-result",
    }),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.rootNode.id,
    providerThreadId: input.providerThread.id,
    providerTurnId: input.beforeStartRequest ? null : input.rootNode.providerTurnId,
    nativeItemRef: null,
    parentItemId:
      input.beforeStartRequest?.id ??
      input.idAllocator.derive.runSignalTurnItem({
        runId: input.run.id,
        signal: "interrupt-request",
      }),
    ordinal: input.beforeStartRequest
      ? input.beforeStartRequest.ordinal + 1
      : input.run.ordinal * 100 + 98,
    status: "interrupted",
    title: "Interrupted",
    startedAt: input.completedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    type: "run_interrupt_result",
    message: input.reason ?? RUN_STOPPED_BY_PROVIDER_REASON,
  };
}

export function interruptBeforeStartEvents(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly request: Extract<OrchestrationV2TurnItem, { type: "run_interrupt_request" }>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly reason: string | undefined;
  readonly now: DateTime.Utc;
}): ReadonlyArray<UnallocatedDomainEvent> {
  const { run, attempt, rootNode, providerThread, request, now } = input;
  const scope = {
    threadId: run.threadId,
    runId: run.id,
    nodeId: rootNode.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  const result = makeInterruptResultTurnItem({
    run,
    rootNode,
    providerThread,
    idAllocator: input.idAllocator,
    beforeStartRequest: request,
    completedAt: now,
    reason: "Run interrupted before provider start",
  });
  const events: Array<UnallocatedDomainEvent> = [
    { ...scope, type: "turn-item.updated", payload: request },
    { ...scope, type: "turn-item.updated", payload: result },
  ];
  const preparation = findPreparationItem(input.turnItems, run.id, "running");
  if (preparation) {
    events.push({
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...preparation,
        status: "interrupted",
        title: "Workspace preparation interrupted",
        output: input.reason ?? "Interrupted before provider start",
        completedAt: now,
        updatedAt: now,
      },
    });
  }
  events.push(
    {
      ...scope,
      type: "run-attempt.updated",
      payload: { ...attempt, status: "interrupted", completedAt: now },
    },
    {
      ...scope,
      type: "node.updated",
      payload: { ...rootNode, status: "interrupted", completedAt: now },
    },
    { ...scope, type: "run.updated", payload: { ...run, status: "interrupted", completedAt: now } },
  );
  return events;
}

// Native subagent items name the child thread but the parent turn. Stop the latest
// pending turn of each owner, leaving the active provider to its own interrupt.
export function backgroundTurnsToInterrupt(
  runs: ReadonlyArray<OrchestrationV2Run>,
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId" | "providerTurnId">>,
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  activeThreadId: OrchestrationV2ProviderThread["id"],
) {
  const ordinals = new Map(runs.map((run) => [run.id, run.ordinal]));
  const byId = new Map(turns.map((turn) => [turn.id, turn]));
  const latest = new Map<
    OrchestrationV2ProviderThread["id"],
    { turn: OrchestrationV2ProviderTurn; ordinal: number }
  >();
  for (const item of items) {
    if (item.providerTurnId === null) continue;
    const turn = byId.get(item.providerTurnId);
    if (!turn || turn.providerThreadId === activeThreadId) continue;
    const ordinal = item.runId === null ? -1 : (ordinals.get(item.runId) ?? -1);
    const current = latest.get(turn.providerThreadId);
    if (!current || ordinal > current.ordinal) latest.set(turn.providerThreadId, { turn, ordinal });
  }
  return latest.values();
}

export function providerInterruptEffect(
  command: {
    readonly commandId: CommandId;
    readonly threadId: ThreadId;
    readonly holdQueue?: boolean | undefined;
    readonly allowAlreadySettled?: boolean | undefined;
  },
  providerSessionId: ProviderSessionId,
  providerThreadId: OrchestrationV2ProviderThread["id"],
  providerTurnId: OrchestrationV2ProviderTurn["id"],
): PendingOrchestrationEffectV2 {
  return {
    id: `effect:${command.commandId}:provider-turn.interrupt:${providerTurnId}`,
    commandId: command.commandId,
    threadId: command.threadId,
    request: {
      type: "provider-turn.interrupt",
      ...(command.holdQueue !== true && command.allowAlreadySettled !== true
        ? { keepDelegatedTasks: true as const }
        : {}),
      providerSessionId,
      providerThreadId,
      providerTurnId,
    },
  };
}

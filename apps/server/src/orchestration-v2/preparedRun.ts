import {
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
  ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
  type TurnItemId,
} from "@liverary/contracts";
import { latestExecutedRun } from "@liverary/shared/orchestrationV2ThreadError";
import type * as DateTime from "effect/DateTime";
import { isActiveRun } from "./CommandPolicy.ts";
import type { UnallocatedDomainEvent as Event } from "./EventSink.ts";

export function preparationItem(
  input: Pick<
    Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>,
    "id" | "threadId" | "runId" | "nodeId" | "providerThreadId" | "ordinal"
  > & {
    readonly now: DateTime.Utc;
  },
): OrchestrationV2TurnItem {
  const { now, ...item } = input;
  return {
    ...item,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    status: "running",
    title: ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    type: "command_execution",
    input: ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT,
  };
}

export type Command = Extract<
  OrchestrationV2Command,
  {
    readonly type:
      | "prepared-run.release"
      | "prepared-run.progress"
      | "prepared-run.fail"
      | "prepared-run.retry";
  }
>;

type Projection = Pick<
  OrchestrationV2ThreadProjection,
  "thread" | "runs" | "attempts" | "nodes" | "providerThreads" | "turnItems"
>;
type PreparationItem = Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }>;

export function findPreparationItem(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: RunId,
  status?: PreparationItem["status"],
) {
  return items.find(
    (item): item is PreparationItem =>
      item.runId === runId &&
      item.type === "command_execution" &&
      item.input === ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT &&
      (status === undefined || item.status === status),
  );
}

/** Resolve the records for one transition, or the reason the command is stale. */
export function resolve(command: Command, projection: Projection) {
  const { runId } = command;
  const retry = command.type === "prepared-run.retry";
  const run = projection.runs.find((candidate) => candidate.id === runId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run?.activeAttemptId);
  const rootNode = projection.nodes.find((candidate) => candidate.id === run?.rootNodeId);
  const providerThread = projection.providerThreads.find(
    (candidate) => candidate.id === run?.providerThreadId,
  );
  const preparationItem = findPreparationItem(projection.turnItems, runId);
  if (
    run === undefined ||
    (retry
      ? run.status !== "failed" && run.status !== "interrupted"
      : run.status !== "preparing") ||
    attempt === undefined ||
    rootNode === undefined ||
    providerThread === undefined ||
    preparationItem === undefined
  ) {
    return retry
      ? `Run ${runId} has no workspace preparation to retry.`
      : `Run ${runId} is not awaiting workspace preparation.`;
  }
  const failureItem = retry
    ? projection.turnItems.find(
        (item) =>
          item.runId === runId &&
          item.type === "error" &&
          item.status === "failed" &&
          item.failure.code === ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
      )
    : undefined;
  if (retry) {
    if (
      run.workspacePreparation === undefined ||
      (run.status === "interrupted"
        ? run.workspacePreparation.type !== "worktree" ||
          run.startedAt !== null ||
          preparationItem.status !== "interrupted"
        : failureItem === undefined) ||
      projection.thread.archivedAt !== null ||
      projection.thread.deletedAt !== null
    ) {
      return `Run ${runId} has no workspace preparation to retry.`;
    }
    if (projection.runs.some((other) => other.id !== runId && isActiveRun(other))) {
      return "Another run is active on this thread.";
    }
  }
  return { run, attempt, rootNode, providerThread, preparationItem, failureItem };
}

type State = Exclude<ReturnType<typeof resolve>, string>;

function eventScope({ run, rootNode }: State, occurredAt: DateTime.Utc) {
  return {
    threadId: run.threadId,
    runId: run.id,
    nodeId: rootNode.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt,
  };
}

export function progressEvent(
  state: State,
  command: Extract<Command, { readonly type: "prepared-run.progress" }>,
  now: DateTime.Utc,
): Event {
  return {
    ...eventScope(state, now),
    type: "turn-item.updated",
    payload: {
      ...state.preparationItem,
      title: command.phase === "worktree" ? "Preparing worktree" : "Starting setup script",
      updatedAt: now,
    },
  };
}

export function releaseEvents(
  state: State,
  checkpointScope: OrchestrationV2CheckpointScope,
  now: DateTime.Utc,
): ReadonlyArray<Event> {
  const scope = eventScope(state, now);
  return [
    { ...scope, type: "checkpoint-scope.created", payload: checkpointScope },
    {
      ...scope,
      type: "node.updated",
      payload: { ...state.rootNode, checkpointScopeId: checkpointScope.id },
    },
    {
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...state.preparationItem,
        status: "completed",
        title: "Workspace ready",
        output: "Workspace preparation completed.",
        exitCode: 0,
        completedAt: now,
        updatedAt: now,
      },
    },
    { ...scope, type: "run.updated", payload: { ...state.run, status: "starting" } },
  ];
}

export function failureEvents(
  state: State,
  command: Extract<Command, { readonly type: "prepared-run.fail" }>,
  now: DateTime.Utc,
  errorId: TurnItemId,
  ordinal: number,
): ReadonlyArray<Event> {
  const scope = eventScope(state, now);
  return [
    {
      ...scope,
      type: "run-attempt.updated",
      payload: { ...state.attempt, status: "failed", completedAt: now },
    },
    {
      ...scope,
      type: "node.updated",
      payload: { ...state.rootNode, status: "failed", completedAt: now },
    },
    {
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...state.preparationItem,
        status: "failed",
        title: "Workspace preparation failed",
        output: command.failure.message,
        exitCode: 1,
        completedAt: now,
        updatedAt: now,
      },
    },
    {
      ...scope,
      type: "turn-item.updated",
      payload: {
        id: errorId,
        threadId: scope.threadId,
        runId: scope.runId,
        nodeId: scope.nodeId,
        providerThreadId: state.providerThread.id,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "failed",
        title: "Workspace preparation failed",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error",
        failure: {
          ...command.failure,
          code: ORCHESTRATION_V2_WORKSPACE_PREPARATION_FAILURE_CODE,
        },
      },
    },
    {
      ...scope,
      type: "run.updated",
      payload: { ...state.run, status: "failed", completedAt: now },
    },
  ];
}

export function retryEvents(
  state: State,
  projection: Projection,
  now: DateTime.Utc,
): ReadonlyArray<Event> {
  const scope = eventScope(state, now);
  const events: Array<Event> = [];
  // Retry reuses the run, so an earlier Stop must stop applying to it.
  for (const item of projection.turnItems) {
    if (item.runId !== state.run.id) continue;
    if (
      item !== state.failureItem &&
      (state.run.status !== "interrupted" ||
        (item.type !== "run_interrupt_request" && item.type !== "run_interrupt_result"))
    )
      continue;
    events.push({
      ...scope,
      type: "turn-item.updated",
      payload: { ...item, status: "cancelled", updatedAt: now },
    });
  }
  const {
    output: _output,
    exitCode: _exitCode,
    outputIndicatesFailure: _failure,
    ...preparation
  } = state.preparationItem;
  events.push(
    {
      ...scope,
      type: "turn-item.updated",
      payload: {
        ...preparation,
        status: "running",
        title: ORCHESTRATION_V2_WORKSPACE_PREPARATION_INPUT,
        completedAt: null,
        updatedAt: now,
      },
    },
    {
      ...scope,
      type: "run-attempt.updated",
      payload: { ...state.attempt, status: "pending", completedAt: null },
    },
    {
      ...scope,
      type: "node.updated",
      payload: { ...state.rootNode, status: "pending", completedAt: null },
    },
    {
      ...scope,
      type: "run.updated",
      payload: { ...state.run, status: "preparing", completedAt: null },
    },
  );
  // Messages held by this preparation follow the run again. A later run's hold stays in place.
  if (latestExecutedRun(projection.runs)?.id === state.run.id) {
    for (const run of projection.runs) {
      if (run.status !== "queued" || run.queueHeld !== true) continue;
      events.push({
        type: "run.updated",
        threadId: scope.threadId,
        runId: run.id,
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queueHeld: false },
      });
    }
  }
  return events;
}

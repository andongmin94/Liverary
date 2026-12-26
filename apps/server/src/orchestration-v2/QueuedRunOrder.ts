import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@liverary/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import type { ModelSelection, OrchestrationV2Command, RunId } from "@liverary/contracts";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitBlockedRun,
} from "@liverary/shared/orchestrationV2ThreadError";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { pullRequestWatchWakeAwaitsRead } from "./pullRequestWatchDelivery.ts";

// Stored queue positions only order runs within one of these lanes; nothing keeps them comparable
// across lanes, so each lane is ordered by itself.
const LANES = ["completions", "notifications", "messages"] as const;

function queueLane(
  message: Pick<OrchestrationV2ConversationMessage, "delegatedCompletion" | "notification">,
): (typeof LANES)[number] {
  if (message.delegatedCompletion !== undefined) return "completions";
  return message.notification === undefined ? "messages" : "notifications";
}

type QueueProjection = Pick<OrchestrationV2ThreadProjection, "runs" | "messages">;

export function queuedMessagePosition(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  command: Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>,
) {
  const after = command.steerFollowUpAfterRunOrdinal;
  const item = projection.turnItems.find(
    (candidate) => candidate.type === "user_message" && candidate.messageId === command.messageId,
  );
  // Earlier declined steers get newer runs but keep their original timeline order.
  const earlierSteers =
    after === undefined
      ? undefined
      : new Set(
          projection.turnItems.flatMap((candidate) =>
            candidate.type === "user_message" && candidate.ordinal < (item?.ordinal ?? -1)
              ? [candidate.messageId]
              : [],
          ),
        );
  let position = 1;
  for (const run of projection.runs) {
    if (run.status !== "queued") continue;
    if (after !== undefined && run.ordinal > after && !earlierSteers?.has(run.userMessageId))
      continue;
    position = Math.max(position, (run.queuePosition ?? run.ordinal) + 1);
  }
  return { position, existingItem: item?.type === "user_message" ? item : undefined };
}

export function findQueuedRun(projection: QueueProjection, runId: OrchestrationV2Run["id"]) {
  const queuedRun = projection.runs.find((run) => run.id === runId);
  if (queuedRun?.status !== "queued") return undefined;
  const queuedMessage = projection.messages.find(
    (message) => message.id === queuedRun.userMessageId,
  );
  return { queuedRun, queuedMessage };
}

export function queuedRunGroups(projection: QueueProjection) {
  const groups: Record<(typeof LANES)[number], OrchestrationV2Run[]> = {
    completions: [],
    notifications: [],
    messages: [],
  };
  const laneByMessageId = new Map(
    projection.messages.map((message) => [message.id, queueLane(message)]),
  );
  for (const run of projection.runs) {
    if (run.status === "queued")
      groups[laneByMessageId.get(run.userMessageId) ?? "messages"].push(run);
  }
  for (const lane of LANES) {
    groups[lane].sort(
      (a, b) =>
        (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal) || a.ordinal - b.ordinal,
    );
  }
  return groups;
}

// A pending checkpoint can delay an explicit start. Preserve that choice when the queue resumes.
export function selectedMessagePositions(
  projection: QueueProjection,
  selected: OrchestrationV2Run,
) {
  const positions = new Map([[selected.id, 1]]);
  for (const run of queuedRunGroups(projection).messages) {
    if (run.id !== selected.id) positions.set(run.id, positions.size + 1);
  }
  return positions;
}

export function queuedRunsInDeliveryOrder(
  projection: QueueProjection,
): ReadonlyArray<OrchestrationV2Run> {
  const groups = queuedRunGroups(projection);
  const lanes = LANES.map((lane) => ({ runs: groups[lane], index: 0 }));
  // Each lane keeps its queue order and the lanes interleave by request time, so no kind can
  // hold another back while more of it keeps arriving.
  const ordered: Array<OrchestrationV2Run> = [];
  for (;;) {
    let next:
      | { readonly lane: (typeof lanes)[number]; readonly run: OrchestrationV2Run }
      | undefined;
    for (const lane of lanes) {
      const run = lane.runs[lane.index];
      if (
        run !== undefined &&
        (next === undefined ||
          DateTime.toEpochMillis(run.requestedAt) < DateTime.toEpochMillis(next.run.requestedAt))
      ) {
        next = { lane, run };
      }
    }
    if (next === undefined) return ordered;
    ordered.push(next.run);
    next.lane.index += 1;
  }
}

export function reorderQueuedRuns(
  projection: QueueProjection,
  command: Pick<
    Extract<OrchestrationV2Command, { type: "queued-run.reorder" }>,
    "runId" | "beforeRunId"
  >,
) {
  const { completions, notifications, messages } = queuedRunGroups(projection);
  const automatic = [...completions, ...notifications];
  const moving = messages.find((run) => run.id === command.runId);
  if (!moving && !automatic.some((run) => run.id === command.runId))
    return `Run ${command.runId} is not queued.`;
  if (!moving) {
    return "Automatic completion deliveries cannot be reordered.";
  }
  if (automatic.some((run) => run.id === command.beforeRunId)) {
    return "Queued messages cannot be reordered ahead of automatic completion delivery.";
  }
  const rest = messages.filter((run) => run.id !== moving.id);
  const beforeIndex =
    command.beforeRunId === null
      ? rest.length
      : rest.findIndex((run) => run.id === command.beforeRunId);
  if (beforeIndex === -1) return `Queue target ${command.beforeRunId} is not queued.`;
  rest.splice(beforeIndex, 0, moving);
  return rest;
}

export function queuePositionEvents(
  runs: ReadonlyArray<OrchestrationV2Run>,
  firstPosition: number,
  now: DateTime.Utc,
): ReadonlyArray<UnallocatedDomainEvent> {
  return runs.flatMap((run, index) => {
    const queuePosition = firstPosition + index;
    if (run.queuePosition === queuePosition) return [];
    return [
      {
        type: "run.updated" as const,
        threadId: run.threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: { ...run, queuePosition },
      },
    ];
  });
}

export interface QueueStartOptions {
  readonly failedRunId?: RunId;
  readonly endedRunId?: RunId;
  readonly queuedRunId?: RunId;
  /** Treat the latest executed run as the one that just ended, as its run-end handler would. */
  readonly latestRunEnded?: boolean;
  readonly userStarted?: boolean;
}

/**
 * The provider's latest run stopped on its usage limit and nothing ran after it.
 * With `now` (automatic starts), a run on another provider since does not lift
 * a reported reset still in the future; an unknown reset is lifted, as transient 429s are.
 */
export function usageLimitHoldsQueue(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "providerSessions">,
  providerInstanceId: ModelSelection["instanceId"],
  now?: DateTime.Utc,
): boolean {
  let latestSession: OrchestrationV2ThreadProjection["providerSessions"][number] | undefined;
  for (const session of projection.providerSessions) {
    if (
      session.providerInstanceId === providerInstanceId &&
      (latestSession === undefined ||
        DateTime.isGreaterThan(session.updatedAt, latestSession.updatedAt))
    ) {
      latestSession = session;
    }
  }
  const limited = usageLimitBlockedRun(
    projection.runs.filter((run) => run.providerInstanceId === providerInstanceId),
    projection.turnItems,
    latestSession?.lastError ?? null,
  );
  if (limited === null) return false;
  if (latestExecutedRun(projection.runs)?.id === limited.id) return true;
  if (now === undefined) return false;
  const resetAt = latestRootProviderFailure(limited, projection.turnItems)?.resetAt;
  return resetAt != null && Date.parse(resetAt) > DateTime.toEpochMillis(now);
}

export function queueStartPolicy(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems" | "thread">,
  queuedRun: OrchestrationV2Run,
  instanceDisabled: boolean,
  options: QueueStartOptions | undefined,
) {
  // Failed worktree creation would run queued work in the project checkout; wait for the user.
  const failedRun = latestExecutedRun(projection.runs);
  const endedRunId = options?.latestRunEnded === true ? failedRun?.id : options?.endedRunId;
  const failedRunId =
    options?.latestRunEnded === true && failedRun?.status === "failed"
      ? failedRun.id
      : options?.failedRunId;
  const failureClass =
    failedRun && failedRunId !== undefined && failedRun.id === failedRunId
      ? latestRootProviderFailure(failedRun, projection.turnItems)?.class
      : undefined;
  const worktreeMissing =
    endedRunId !== undefined &&
    failedRun?.id === endedRunId &&
    failedRun.startedAt === null &&
    failedRun.workspacePreparation?.type === "worktree" &&
    projection.thread.worktreePath === null;
  const providerFailed =
    failureClass !== undefined &&
    failureClass !== "validation_error" &&
    failedRun?.providerInstanceId === queuedRun.providerInstanceId;
  // Buffered notifications replay existing output without prompting the failed provider.
  const hold = worktreeMissing || instanceDisabled ? "all" : providerFailed ? "prompts" : null;
  return { endedRunId, hold } as const;
}

export function nextQueuedRun(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): OrchestrationV2Run | undefined {
  return queuedRunsInDeliveryOrder(projection).find(
    (run) => run.queueHeld !== true && !pullRequestWatchWakeAwaitsRead(projection, run),
  );
}

// Delegated completions, monitor notifications and queued messages that name no model never choose a
// model, so a queued one runs on the thread's current pick rather than the one frozen at queue time.
export function followsCurrentConversation(
  message:
    | Pick<
        OrchestrationV2ConversationMessage,
        | "createdBy"
        | "creationSource"
        | "notification"
        | "delegatedCompletion"
        | "followsThreadSelection"
      >
    | undefined,
): boolean {
  return (
    message?.delegatedCompletion !== undefined ||
    message?.followsThreadSelection === true ||
    (message?.notification?.source.kind === "monitor" && !isBufferedProviderNotification(message))
  );
}

export function queuedRunModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "messages">,
  run: OrchestrationV2Run,
): ModelSelection {
  const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
  return followsCurrentConversation(message)
    ? projection.thread.modelSelection
    : run.modelSelection;
}

/** The selection the thread will be on once every queued run has started. */
export function queueTailModelSelection(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
): ModelSelection {
  const messages = new Map(projection.messages.map((message) => [message.id, message]));
  return (
    queuedRunsInDeliveryOrder(projection).findLast(
      (run) => !followsCurrentConversation(messages.get(run.userMessageId)),
    )?.modelSelection ?? projection.thread.modelSelection
  );
}

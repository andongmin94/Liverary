import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@liverary/contracts";
import type * as DateTime from "effect/DateTime";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { withoutGuestAttribution } from "./guestMessages.ts";
import { isBufferedProviderNotification } from "./NotificationMailbox.ts";

export function holdQueuedRuns(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "runs">,
  now: DateTime.Utc,
  hold: "all" | "prompts",
) {
  const buffered =
    hold === "prompts"
      ? new Set(
          projection.messages.filter(isBufferedProviderNotification).map((message) => message.id),
        )
      : undefined;
  const events: UnallocatedDomainEvent[] = [];
  let wakeLeftUnheld = false;
  for (const run of projection.runs) {
    if (run.status !== "queued") continue;
    if (run.queueHeld !== true && buffered?.has(run.userMessageId)) {
      wakeLeftUnheld = true;
      continue;
    }
    events.push({
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, queueHeld: true },
    });
  }
  return { events, wakeLeftUnheld };
}

export function shiftQueueForSteer(
  runs: ReadonlyArray<OrchestrationV2Run>,
  position: number,
  released: ReadonlyArray<OrchestrationV2Run>,
  now: DateTime.Utc,
): ReadonlyArray<UnallocatedDomainEvent> {
  const events: UnallocatedDomainEvent[] = [];
  for (const run of runs) {
    const previous = run.queuePosition ?? run.ordinal;
    if (run.status !== "queued" || previous < position) continue;
    events.push({
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...run,
        ...(released.includes(run) ? { queueHeld: false } : {}),
        queuePosition: previous + 1,
      },
    });
  }
  return events;
}

export function queuedRunCancellationEvents(
  projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "attempts">,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): ReadonlyArray<UnallocatedDomainEvent> {
  const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
  const attempt = projection.attempts.find((candidate) => candidate.id === run.activeAttemptId);
  const events: Array<UnallocatedDomainEvent> = [
    {
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...run, status: "cancelled", queuePosition: null, completedAt: now },
    },
  ];
  if (attempt !== undefined && rootNode !== undefined) {
    events.push({
      type: "run-attempt.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...attempt, status: "cancelled", completedAt: now },
    });
  }
  if (rootNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: run.threadId,
      runId: run.id,
      nodeId: rootNode.id,
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: { ...rootNode, status: "cancelled", completedAt: now },
    });
  }
  return events;
}

export function queuedRunEditEvents(input: {
  readonly command: Extract<OrchestrationV2Command, { readonly type: "queued-run.edit" }>;
  readonly run: OrchestrationV2Run;
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly clearParkedSteer: boolean;
  readonly now: DateTime.Utc;
}) {
  const { command, run, message, now } = input;
  const events: Array<UnallocatedDomainEvent> = [];
  const context = {
    threadId: command.threadId,
    runId: run.id,
    ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  if (command.modelSelection !== undefined || input.clearParkedSteer) {
    const { steerWhenReadyRunId: _steer, ...unparked } = run;
    const selection = command.modelSelection;
    const updated = input.clearParkedSteer ? unparked : run;
    events.push({
      ...context,
      type: "run.updated",
      providerInstanceId: selection?.instanceId ?? run.providerInstanceId,
      payload:
        selection === undefined
          ? updated
          : { ...updated, modelSelection: selection, providerInstanceId: selection.instanceId },
    });
  }
  const edit = {
    text: command.text,
    ...(command.attachments === undefined ? {} : { attachments: command.attachments }),
    ...(command.context ? { context: command.context } : {}),
    updatedAt: now,
  };
  const { followsThreadSelection: _follows, ...pinned } = message;
  events.push({
    ...context,
    type: "message.updated",
    payload: withoutGuestAttribution({
      ...(command.modelSelection === undefined ? message : pinned),
      ...edit,
    }),
  });
  // A declined steer keeps its existing timeline item. Ordinary queued messages have none.
  const item = input.turnItems.find(
    (candidate) => candidate.type === "user_message" && candidate.messageId === message.id,
  );
  if (item?.type === "user_message") {
    events.push({
      ...context,
      type: "turn-item.updated",
      payload: withoutGuestAttribution({ ...item, ...edit }),
    });
  }
  // Thread deletion only cleans files the thread still references.
  const kept = command.attachments && new Set(command.attachments.map(({ id }) => id));
  const droppedAttachmentIds = kept
    ? message.attachments.map(({ id }) => id).filter((id) => !kept.has(id))
    : [];
  return { events, droppedAttachmentIds };
}

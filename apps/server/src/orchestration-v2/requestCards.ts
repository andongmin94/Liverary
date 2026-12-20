import {
  isOrchestrationV2RunActive,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import { providerTurnForRun } from "./messageDispatchRecords.ts";
import {
  mapDispatchError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "./OrchestratorErrors.ts";
import type { ProjectionStoreV2Shape } from "./ProjectionStore.ts";

type CardCommand = Extract<
  OrchestrationV2InternalCommand,
  {
    readonly type: "secret_request.record" | "link_request.record" | "handoff_request.record";
  }
>;
type LinkCommand = Extract<CardCommand, { readonly type: "link_request.record" }>;

function askedForLinkedMachine(
  card: Extract<OrchestrationV2TurnItem, { readonly type: "link_request" }>,
  linked: LinkCommand,
): boolean {
  if (card.requestedAccess !== linked.requestedAccess) return false;
  if (card.environmentId !== undefined) return card.environmentId === linked.linkedEnvironmentId;
  if (card.url !== undefined) return linked.url !== undefined && card.url === linked.url;
  const normalize = (text: string | undefined) => text?.trim().toLowerCase() ?? "";
  const hint = normalize(card.hint);
  return hint !== "" && hint === normalize(linked.hint) && hint === normalize(linked.linkedLabel);
}

// A linked machine also answers older matching cards, except ones receiving their own answers.
// Stop and archive close every pending link without waking an agent.
export const cancelPendingLinks = Effect.fn("orchestrationV2.closePendingLinkRequests")(function* (
  store: ProjectionStoreV2Shape,
  command: OrchestrationV2ServerCommand,
  threadId: CardCommand["threadId"],
  now: DateTime.Utc,
  linked?: { readonly command: LinkCommand; readonly ordinal: number },
) {
  const { turnItems } = yield* store
    .getThreadRecords(threadId, ["turnItems"], {
      turnItemTypes: ["link_request"],
      turnItemStatuses: ["waiting"],
    })
    .pipe(mapDispatchError(command));
  const events: UnallocatedDomainEvent[] = [];
  for (const item of turnItems) {
    if (item.type !== "link_request" || item.linkStatus !== "pending") continue;
    if (
      linked &&
      (item.ordinal >= linked.ordinal ||
        linked.command.answeringTurnItemIds?.includes(item.id) ||
        !askedForLinkedMachine(item, linked.command))
    )
      continue;
    events.push({
      type: "turn-item.updated",
      threadId,
      ...(item.runId === null ? {} : { runId: item.runId }),
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      occurredAt: now,
      payload: {
        ...item,
        status: "cancelled",
        linkStatus: "cancelled",
        completedAt: now,
        updatedAt: now,
      },
    });
  }
  return events;
});

export const planRequestCard = Effect.fn("orchestrationV2.dispatch.requestCard")(function* (
  store: ProjectionStoreV2Shape,
  command: CardCommand,
) {
  const { threadId, runId, turnItemId } = command;
  const fail = (cause: string) =>
    new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause,
    });
  const readError = (cause: unknown) => new OrchestratorProjectionError({ threadId, cause });
  const projection = yield* store
    .getRunCardRecords(threadId, runId, command.nodeId, turnItemId)
    .pipe(Effect.mapError(readError));
  const { thread, card: existing } = projection;
  const events: UnallocatedDomainEvent[] = [];
  let wake: LinkCommand["wake"];
  let unchanged = false;
  switch (command.type) {
    case "secret_request.record":
      if (existing && existing.type !== "secret_request")
        return yield* fail(`Turn item ${turnItemId} is not a secret request.`);
      if (existing && existing.runId !== runId)
        return yield* fail(`Secret request ${turnItemId} belongs to another run.`);
      unchanged =
        !!existing && (existing.secretStatus !== "pending" || command.secretStatus === "pending");
      break;
    case "link_request.record":
      if (existing && existing.type !== "link_request")
        return yield* fail(`Turn item ${turnItemId} is not a link request.`);
      if (existing && existing.runId !== runId)
        return yield* fail(`Link request ${turnItemId} belongs to another run.`);
      unchanged =
        !!existing && (existing.linkStatus !== "pending" || command.linkStatus === "pending");
      break;
    case "handoff_request.record":
      if (existing && (existing.type !== "handoff_request" || existing.runId !== runId)) {
        return yield* fail(`Turn item ${turnItemId} is not a move request of run ${runId}.`);
      }
      if (
        existing &&
        existing.handoffStatus !== "pending" &&
        command.handoffStatus === "declined"
      ) {
        return yield* fail("This request to move the thread was already answered.");
      }
      if (existing && (existing.handoffStatus !== "pending" || command.handoffStatus === "pending"))
        return { events, wake };
      break;
  }

  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (!run)
    return yield* fail(
      command.type === "handoff_request.record"
        ? `Run ${runId} does not exist.`
        : `Run ${runId} was not found.`,
    );
  // A steer can replace the root while a card is open. Only new cards belong to the current root.
  if (!existing && run.rootNodeId !== command.nodeId) {
    return yield* fail(`Node ${command.nodeId} is not the root of run ${runId}.`);
  }
  if (
    !existing &&
    command.type === "link_request.record" &&
    (!isOrchestrationV2RunActive(run) ||
      (yield* store.hasRunInterruptRequest(threadId, run.id).pipe(mapDispatchError(command))))
  ) {
    return yield* fail(`Run ${runId} is not active.`);
  }

  const now = yield* DateTime.now;
  const nodeId = existing?.nodeId ?? command.nodeId;
  let turnItem: OrchestrationV2TurnItem;
  if (unchanged && existing) {
    turnItem = existing;
  } else {
    const base = {
      id: turnItemId,
      threadId,
      runId,
      nodeId,
      providerThreadId: existing ? existing.providerThreadId : run.providerThreadId,
      providerTurnId: existing
        ? existing.providerTurnId
        : (providerTurnForRun(projection, run)?.id ?? null),
      nativeItemRef: null,
      parentItemId: null,
      ordinal:
        existing?.ordinal ??
        (yield* store.getNextTurnItemOrdinal(threadId).pipe(Effect.mapError(readError))),
      startedAt: existing?.startedAt ?? now,
      updatedAt: now,
    };
    switch (command.type) {
      case "secret_request.record": {
        const pending = command.secretStatus === "pending";
        turnItem = {
          ...base,
          title: command.label,
          status: pending
            ? "waiting"
            : command.secretStatus === "saved"
              ? "completed"
              : "cancelled",
          completedAt: pending ? null : now,
          type: "secret_request",
          label: command.label,
          reason: command.reason,
          ...(command.url === undefined ? {} : { url: command.url }),
          ...(command.placeholder === undefined ? {} : { placeholder: command.placeholder }),
          ...(command.delivery === undefined ? {} : { delivery: command.delivery }),
          ...(command.fields === undefined ? {} : { fields: command.fields }),
          secretStatus: command.secretStatus,
        };
        break;
      }
      case "handoff_request.record": {
        const pending = command.handoffStatus === "pending";
        turnItem = {
          ...base,
          title: "Move this thread",
          status: pending
            ? "waiting"
            : command.handoffStatus === "accepted"
              ? "completed"
              : "cancelled",
          completedAt: pending ? null : now,
          type: "handoff_request",
          ...(command.environmentId === undefined ? {} : { environmentId: command.environmentId }),
          ...(command.label === undefined ? {} : { label: command.label }),
          ...(command.projectId === undefined ? {} : { projectId: command.projectId }),
          ...(command.continuationPrompt === undefined
            ? {}
            : { continuationPrompt: command.continuationPrompt }),
          handoffStatus: command.handoffStatus,
          ...(command.acceptedEnvironmentId === undefined
            ? {}
            : { acceptedEnvironmentId: command.acceptedEnvironmentId }),
          ...(command.acceptedLabel === undefined ? {} : { acceptedLabel: command.acceptedLabel }),
        };
        break;
      }
      case "link_request.record": {
        // Answer coordination and the wake are command metadata, never part of the persisted card.
        const {
          type: _type,
          commandId: _id,
          turnItemId: _item,
          answeringTurnItemIds: _answering,
          wake: _wake,
          ...fields
        } = command;
        const pending = command.linkStatus === "pending";
        turnItem = {
          ...fields,
          ...base,
          type: "link_request",
          title: command.label ?? command.url ?? "Link an environment",
          status: pending
            ? "waiting"
            : command.linkStatus === "linked"
              ? "completed"
              : command.linkStatus === "failed"
                ? "failed"
                : "cancelled",
          completedAt: pending ? null : now,
        };
        if (thread.archivedAt === null && thread.deletedAt === null) wake = command.wake;
        break;
      }
    }
    if (
      thread.snoozedUntil != null &&
      ((command.type === "secret_request.record" && command.secretStatus === "saved") ||
        (command.type === "link_request.record" && command.linkStatus === "linked"))
    ) {
      events.push({
        type: "thread.unsnoozed",
        threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, snoozedUntil: null, snoozedAt: null, updatedAt: now },
      });
    }
  }
  events.push({
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
    payload: turnItem,
  });
  if (!unchanged && command.type === "link_request.record" && command.linkStatus === "linked") {
    events.push(
      ...(yield* cancelPendingLinks(store, command, threadId, now, {
        command,
        ordinal: turnItem.ordinal,
      })),
    );
  }
  return { events, wake };
});

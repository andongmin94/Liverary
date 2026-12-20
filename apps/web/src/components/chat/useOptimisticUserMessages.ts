import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  MessageId,
  OrchestrationV2ThreadProjection,
  ThreadId,
} from "@liverary/contracts";
import { useEffect, useLayoutEffect, useState } from "react";
import { useAssetUrls } from "../../assets/assetUrls";
import type { useQuietThreadVisibleTurnItems } from "../../state/entities";
import {
  applyOptimisticUserMessagesAction,
  createOptimisticBlobPreviews,
  dropOptimisticHandoff,
  emptyOptimisticUserMessages,
  loadedHandoffMessageIdsAtom,
  reconcileOptimisticUserMessages,
  type OptimisticMessageAction,
  type OptimisticUserMessages,
} from "./optimisticUserMessages";

type VisibleItems = ReturnType<typeof useQuietThreadVisibleTurnItems>;
type ServerMessages = OrchestrationV2ThreadProjection["messages"] | undefined;
const NO_ACKS = new Set<MessageId>();

function acknowledgedMessageIds(items: VisibleItems, messages: ServerMessages) {
  const ids = new Set<MessageId>();
  for (const { item } of items) {
    if (item.type === "user_message") ids.add(item.messageId);
  }
  // Queued messages can be cancelled before a turn item ever appears.
  for (const message of messages ?? []) {
    if (message.role === "user") ids.add(message.id);
  }
  return ids;
}

function handoffImages(
  items: VisibleItems,
  messages: ServerMessages,
  handoff: OptimisticUserMessages["handoff"],
) {
  const rows: Array<{
    messageId: MessageId;
    imageIds: string[];
    blobs: ReadonlyArray<string | null>;
  }> = [];
  // A missing projection during reconnect cannot confirm that a queued message was cancelled.
  const removed = new Set(messages === undefined ? [] : handoff.keys());
  if (handoff.size === 0) return { rows, removed };
  for (const { item } of items) {
    if (item.type !== "user_message") continue;
    const blobs = handoff.get(item.messageId);
    if (!blobs?.length) continue;
    removed.delete(item.messageId);
    const imageIds = item.attachments.flatMap((attachment) =>
      attachment.type === "image" ? [attachment.id] : [],
    );
    rows.push({ messageId: item.messageId, imageIds, blobs });
  }
  if (removed.size > 0 && messages) {
    for (const message of messages) removed.delete(message.id);
  }
  return { rows, removed };
}

/** Keep a sent image visible until the server preview loads, even when its message is already acknowledged. */
export function useOptimisticUserMessages({
  environmentId,
  threadId,
  visibleItems,
  serverMessages,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  visibleItems: VisibleItems;
  serverMessages: ServerMessages;
}) {
  const [previews] = useState(createOptimisticBlobPreviews);
  const [held, setHeld] = useState(() => emptyOptimisticUserMessages(threadId, environmentId));
  const state = reconcileOptimisticUserMessages(
    held,
    threadId,
    held.messages.length === 0 ? NO_ACKS : acknowledgedMessageIds(visibleItems, serverMessages),
    environmentId,
  );

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- release the previous thread's object URLs on navigation or unmount
  useEffect(
    () => () => previews.revokeThread(threadId, environmentId),
    [previews, threadId, environmentId],
  );

  const { rows, removed } = handoffImages(visibleItems, serverMessages, state.handoff);
  const resources = Array.from(new Set(rows.flatMap((row) => row.imageIds)), (attachmentId) => ({
    _tag: "attachment" as const,
    attachmentId,
  }));
  const urls = useAssetUrls(environmentId, resources);
  const serverUrls = new Map(
    resources.map(({ attachmentId }, index) => [attachmentId, urls[index]]),
  );
  const timelineAttachmentUrlById = new Map<string, string>();
  const pending: Array<readonly [MessageId, string[]]> = [];
  for (const { messageId, imageIds, blobs } of rows) {
    const ready: string[] = [];
    for (const [index, imageId] of imageIds.entries()) {
      const url = serverUrls.get(imageId);
      const preview = blobs[index] ?? url;
      if (preview) timelineAttachmentUrlById.set(imageId, preview);
      if (url && !url.startsWith("blob:")) ready.push(url);
    }
    if (ready.length === blobs.length && ready.length === imageIds.length)
      pending.push([messageId, ready]);
  }

  const loaded = useAtomValue(loadedHandoffMessageIdsAtom(JSON.stringify(pending)));
  let next = state;
  for (const id of loaded) removed.add(id);
  for (const id of removed) next = dropOptimisticHandoff(next, threadId, id, environmentId);
  if (next !== held) setHeld(next);

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- release URLs only after the replacement rows are committed and before another send
  useLayoutEffect(() => previews.reconcile(next), [next, previews]);

  return {
    optimisticUserMessages: next.messages,
    updateOptimisticMessage: (action: OptimisticMessageAction) => {
      if (action.type === "add") previews.track(threadId, action.message, environmentId);
      setHeld((current) =>
        applyOptimisticUserMessagesAction(current, threadId, action, environmentId),
      );
    },
    timelineAttachmentUrlById,
  };
}

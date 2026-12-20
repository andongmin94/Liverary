import {
  type GuestMessageAttribution,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type ThreadGuestShare,
} from "@liverary/contracts";
import type * as DateTime from "effect/DateTime";

// Old shares can still hold files that were never sent to a thread.
export function pendingGuestAttachmentIds(share: ThreadGuestShare | null | undefined) {
  return (
    share?.messages.flatMap((message) =>
      message.status === "pending" ? (message.attachments ?? []).map(({ id }) => id) : [],
    ) ?? []
  );
}

/** A cancelled saved guest message must no longer appear as sent. */
export function guestShareAfterCancelledSend(
  thread: OrchestrationV2AppThread,
  guest: Pick<GuestMessageAttribution, "guestMessageId" | "shareId">,
  now: DateTime.Utc,
): OrchestrationV2AppThread {
  const share = thread.guestShare ?? null;
  if (share === null || share.id !== guest.shareId) return thread;
  const message = share.messages.find((candidate) => candidate.id === guest.guestMessageId);
  if (message?.status !== "sent") return thread;
  return {
    ...thread,
    guestShare: {
      ...share,
      messages: share.messages.map((candidate) =>
        candidate.id === guest.guestMessageId ? { ...candidate, status: "dismissed" } : candidate,
      ),
    },
    updatedAt: now,
  };
}

/** New messages cannot claim saved guest attribution. */
export function withoutGuestAttribution<
  C extends { readonly context?: OrchestrationMessageContext | undefined },
>(command: C): C {
  if (command.context?.guest === undefined) return command;
  const { guest: _guest, ...context } = command.context;
  return { ...command, context };
}

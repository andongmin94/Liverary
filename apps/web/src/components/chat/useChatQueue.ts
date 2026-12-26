import { getUserQueuedThreadRuns } from "@liverary/client-runtime/state/thread-workflows";
import { useGT, plural, part as gtPart } from "gt-react";
import { effectiveShortcutsForCommand } from "../../keybindings";
import type { ChatMessage } from "../../types";

type QueueProjection = Parameters<typeof getUserQueuedThreadRuns>[0];
type OptimisticMessage = Pick<ChatMessage, "id" | "inputIntent">;

// A cancelled turn can lose its run before its optimistic message leaves the client.
export function unconfirmedQueuedMessages<T extends OptimisticMessage>(
  messages: readonly T[],
  committed: readonly Pick<ChatMessage, "id">[] | undefined,
) {
  const pending = messages.filter((message) => message.inputIntent === "queued_turn");
  if (pending.length === 0 || !committed?.length) return pending;
  const acknowledged = new Set(committed.map((message) => message.id));
  return pending.filter((message) => !acknowledged.has(message.id));
}

export function useChatQueue(
  projection: QueueProjection | null,
  optimistic: readonly OptimisticMessage[],
  keybindings: Parameters<typeof effectiveShortcutsForCommand>[0],
  waitingLabel: string | undefined,
) {
  const gt = useGT();
  const queuedRunCount = projection ? getUserQueuedThreadRuns(projection).length : 0;
  const hasQueuedTurns =
    queuedRunCount > 0 || unconfirmedQueuedMessages(optimistic, projection?.messages).length > 0;
  const steerShortcuts = effectiveShortcutsForCommand(keybindings, "thread.steerQueuedMessage", {
    context: { terminalFocus: false },
  });
  const steerShortcut =
    (steerShortcuts[0]?.key === "enter" &&
    steerShortcuts[0].modKey &&
    steerShortcuts[0].shiftKey &&
    !steerShortcuts[0].altKey &&
    !steerShortcuts[0].ctrlKey &&
    !steerShortcuts[0].metaKey
      ? steerShortcuts.find(
          (shortcut) =>
            shortcut.key === "enter" &&
            shortcut.ctrlKey &&
            !shortcut.metaKey &&
            !shortcut.shiftKey &&
            !shortcut.altKey,
        )
      : undefined) ??
    steerShortcuts[0] ??
    null;
  const scrollToEndSummary =
    [
      waitingLabel ?? null,
      queuedRunCount === 0
        ? null
        : gt`${plural(
            { count: queuedRunCount },
            {
              one: gtPart`${{ count: queuedRunCount }} queued`,
              other: gtPart`${{ count: queuedRunCount }} queued`,
            },
          )}`,
    ]
      .filter((part) => part !== null)
      .join(" · ") || null;
  return { hasQueuedTurns, steerShortcut, scrollToEndSummary };
}

import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ChatMessage } from "../../types";
import {
  applyOptimisticUserMessagesAction,
  dropOptimisticHandoff,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
} from "./optimisticUserMessages";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");

function message(id: string, previewUrl?: string): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...(previewUrl
      ? {
          attachments: [
            {
              type: "image",
              id: `${id}-image`,
              name: "image.png",
              mimeType: "image/png",
              sizeBytes: 1,
              previewUrl,
            },
          ],
        }
      : {}),
  } as ChatMessage;
}

const ids = (...values: string[]) => new Set(values.map((value) => MessageId.make(value)));

describe("optimistic user messages", () => {
  it("an acknowledged message stays gone after the server drops its row", () => {
    let state = applyOptimisticUserMessagesAction(
      emptyOptimisticUserMessages(threadA, environmentA),
      threadA,
      [message("m1"), message("m2", "blob:two")],
      environmentA,
    );
    state = reconcileOptimisticUserMessages(state, threadA, ids("m1", "m2"), environmentA);
    expect(state.messages).toEqual([]);
    expect(state.handoff).toEqual({ m2: ["blob:two"] });

    // A cancelled queued run or a rewind removes the server's copy again.
    state = reconcileOptimisticUserMessages(state, threadA, ids(), environmentA);
    expect(state.messages).toEqual([]);

    expect(dropOptimisticHandoff(state, threadA, MessageId.make("m2"), environmentB)).toBe(state);
    state = dropOptimisticHandoff(state, threadA, MessageId.make("m2"), environmentA);
    expect(state.handoff).toEqual({});
  });

  it("releases the previous thread's messages when the thread or environment changes", () => {
    for (const [threadId, environmentId] of [
      [threadB, environmentA],
      [threadA, environmentB],
    ] as const) {
      let state = applyOptimisticUserMessagesAction(
        emptyOptimisticUserMessages(threadA, environmentA),
        threadA,
        [message("a1")],
        environmentA,
      );
      state = reconcileOptimisticUserMessages(state, threadId, ids(), environmentId);
      state = reconcileOptimisticUserMessages(state, threadA, ids(), environmentA);
      expect(state).toEqual(emptyOptimisticUserMessages(threadA, environmentA));
    }
  });

  it("drops a late update for a thread the view has left", () => {
    for (const [threadId, environmentId] of [
      [threadB, environmentA],
      [threadA, environmentB],
    ] as const) {
      const state = reconcileOptimisticUserMessages(
        applyOptimisticUserMessagesAction(
          emptyOptimisticUserMessages(threadA, environmentA),
          threadA,
          [message("a1")],
          environmentA,
        ),
        threadId,
        ids(),
        environmentId,
      );
      expect(applyOptimisticUserMessagesAction(state, threadA, [message("a2")], environmentA)).toBe(
        state,
      );
    }
  });
});

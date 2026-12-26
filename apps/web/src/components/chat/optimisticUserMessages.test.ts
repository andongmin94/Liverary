import { MessageId, ThreadId } from "@liverary/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ChatMessage } from "../../types";
import {
  applyOptimisticUserMessagesAction,
  dropOptimisticHandoff,
  emptyOptimisticUserMessages,
  reconcileOptimisticUserMessages,
  createOptimisticBlobPreviews,
} from "./optimisticUserMessages";
import { EnvironmentId } from "@liverary/contracts";

const threadA = ThreadId.make("thread-a");
const threadB = ThreadId.make("thread-b");
const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");

function message(id: string, ...previewUrls: string[]): ChatMessage {
  return {
    id: MessageId.make(id),
    role: "user",
    text: id,
    runId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    streaming: false,
    ...(previewUrls.length > 0
      ? {
          attachments: previewUrls.map((previewUrl, index) => ({
            type: "image",
            id: `${id}-image-${index}`,
            name: "image.png",
            mimeType: "image/png",
            sizeBytes: 1,
            previewUrl,
          })),
        }
      : {}),
  } as ChatMessage;
}

const ids = (...values: string[]) => new Set(values.map((value) => MessageId.make(value)));

describe("optimistic user messages", () => {
  it("an acknowledged message stays gone after the server drops its row", () => {
    let state = emptyOptimisticUserMessages(threadA, environmentA);
    for (const row of [
      message("m1"),
      message("m2", "blob:two"),
      message("m3", "data:image/png;base64,AA==", "blob:three"),
    ]) {
      state = applyOptimisticUserMessagesAction(
        state,
        threadA,
        { type: "add", message: row },
        environmentA,
      );
    }
    state = reconcileOptimisticUserMessages(state, threadA, ids("m1", "m2", "m3"), environmentA);
    expect(state.messages).toEqual([]);
    expect(state.handoff).toEqual(
      new Map([
        [MessageId.make("m2"), ["blob:two"]],
        [MessageId.make("m3"), [null, "blob:three"]],
      ]),
    );

    // A cancelled queued run or a rewind removes the server's copy again.
    state = reconcileOptimisticUserMessages(state, threadA, ids(), environmentA);
    expect(state.messages).toEqual([]);

    expect(dropOptimisticHandoff(state, threadA, MessageId.make("m2"), environmentB)).toBe(state);
    state = dropOptimisticHandoff(state, threadA, MessageId.make("m2"), environmentA);
    state = dropOptimisticHandoff(state, threadA, MessageId.make("m3"), environmentA);
    expect(state.handoff.size).toBe(0);
  });

  it("releases the previous thread's messages when the thread or environment changes", () => {
    for (const [threadId, environmentId] of [
      [threadB, environmentA],
      [threadA, environmentB],
    ] as const) {
      let state = applyOptimisticUserMessagesAction(
        emptyOptimisticUserMessages(threadA, environmentA),
        threadA,
        { type: "add", message: message("a1") },
        environmentA,
      );
      state = reconcileOptimisticUserMessages(state, threadId, ids(), environmentId);
      state = reconcileOptimisticUserMessages(state, threadA, ids(), environmentA);
      expect(state).toEqual(emptyOptimisticUserMessages(threadA, environmentA));
    }
  });

  it("releases previews only for their owning environment and thread, including during handoff", () => {
    using revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const previews = createOptimisticBlobPreviews();
    const left = {
      environmentId: EnvironmentId.make("local"),
      threadId: ThreadId.make("dev:thread"),
    };
    const right = {
      environmentId: EnvironmentId.make("local:dev"),
      threadId: ThreadId.make("thread"),
    };
    const sent = message("m1", "blob:sent");
    previews.track(left.threadId, sent, left.environmentId);
    previews.track(right.threadId, message("m2", "blob:other"), right.environmentId);
    const state = emptyOptimisticUserMessages(left.threadId, left.environmentId);
    previews.reconcile({ ...state, messages: [sent] });
    const handoff = new Map([[sent.id, ["blob:sent"]]]);
    previews.reconcile({ ...state, handoff });
    expect(revoke).not.toHaveBeenCalled();
    previews.revokeThread(right.threadId, right.environmentId);
    expect(revoke.mock.calls).toEqual([["blob:other"]]);
    previews.reconcile({ ...state, handoff });
    expect(revoke.mock.calls).toEqual([["blob:other"]]);
    previews.reconcile(state);
    expect(revoke.mock.calls).toEqual([["blob:other"], ["blob:sent"]]);
    previews.revokeThread(left.threadId, left.environmentId);
    expect(revoke.mock.calls).toEqual([["blob:other"], ["blob:sent"]]);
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
          { type: "add", message: message("a1") },
          environmentA,
        ),
        threadId,
        ids(),
        environmentId,
      );
      expect(
        applyOptimisticUserMessagesAction(
          state,
          threadA,
          { type: "add", message: message("a2") },
          environmentA,
        ),
      ).toBe(state);
    }
  });
});

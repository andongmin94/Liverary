import { MessageId } from "@liverary/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";
import { unconfirmedQueuedMessages } from "./useChatQueue";

it("keeps only queued messages not yet acknowledged by the thread", () => {
  const first = { id: MessageId.make("first"), inputIntent: "queued_turn" } as const;
  const second = { id: MessageId.make("second"), inputIntent: "queued_turn" } as const;
  const messages = [first, { id: MessageId.make("ordinary") }, second];
  expect(unconfirmedQueuedMessages(messages, undefined)).toEqual([first, second]);
  expect(unconfirmedQueuedMessages(messages, [second])).toEqual([first]);
  expect(unconfirmedQueuedMessages(messages, [second, first])).toEqual([]);
});

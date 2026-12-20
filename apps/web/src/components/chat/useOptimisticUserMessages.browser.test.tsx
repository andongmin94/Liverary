import { RegistryContext } from "@effect/atom-react";
import { BearerConnectionTarget } from "@liverary/client-runtime/connection";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { assetEnvironment } from "../../state/assets";
import { environmentSession } from "../../state/session";
import {
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type ThreadId,
} from "@liverary/contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import type { ChatMessage } from "../../types";
import { useOptimisticUserMessages } from "./useOptimisticUserMessages";

const environmentId = EnvironmentId.make("preview");
function previewRegistry() {
  const environment = { environmentId, label: "Preview" };
  const image = (attachmentId: string, relativeUrl: string) =>
    Atom.initialValue(
      assetEnvironment.createUrl({
        environmentId,
        input: { resource: { _tag: "attachment", attachmentId } },
      }),
      AsyncResult.success({ relativeUrl, expiresAt: Number.MAX_SAFE_INTEGER }),
      { skipInitialRun: true },
    );
  return AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        environmentSession.preparedConnectionValueAtom(environmentId),
        Option.some({
          ...environment,
          target: new BearerConnectionTarget({ ...environment, connectionId: "preview" }),
          httpBaseUrl: location.origin,
          socketUrl: "ws://localhost",
          httpAuthorization: null,
        }),
      ),
      image(
        "ok",
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      ),
      image("broken", "data:image/png;base64,AA=="),
    ],
  });
}

type PreviewState = ReturnType<typeof useOptimisticUserMessages>;

function PreviewStateObserver(props: {
  threadId: ThreadId;
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  messages?: readonly OrchestrationV2ConversationMessage[];
  onState: (state: PreviewState) => void;
}) {
  const state = useOptimisticUserMessages({
    environmentId,
    threadId: props.threadId,
    visibleItems: props.items,
    serverMessages: props.messages,
  });
  props.onState(state);
  return null;
}

it("releases loaded and cancelled previews but keeps a failed image until unmount", async () => {
  const { visibleTurnItems, threadId, time, base, runId } = makeStreamingTimelineFixture();
  const registry = previewRegistry();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  function Preview(props: Parameters<typeof PreviewStateObserver>[0]) {
    return (
      <RegistryContext.Provider value={registry}>
        <PreviewStateObserver {...props} />
      </RegistryContext.Provider>
    );
  }
  const optimistic: ChatMessage[] = [];
  const rows = visibleTurnItems.map((row) => {
    const { item } = row;
    if (item.type !== "user_message") return row;
    const id = optimistic.length === 0 ? "ok" : "broken";
    const image = {
      type: "image" as const,
      id,
      name: id + ".png",
      mimeType: "image/png",
      sizeBytes: 1,
    };
    optimistic.push({
      id: item.messageId,
      role: "user",
      text: item.text,
      runId: null,
      createdAt: time(0),
      updatedAt: time(0),
      streaming: false,
      attachments: [{ ...image, previewUrl: "blob:" + id }],
    });
    return { ...row, item: { ...item, attachments: [image] } };
  });
  const queuedImage = {
    type: "image" as const,
    id: "queued",
    name: "queued.png",
    mimeType: "image/png",
    sizeBytes: 1,
  };
  const queued = {
    id: MessageId.make("queued"),
    threadId,
    runId: null,
    nodeId: null,
    text: "Queued",
    role: "user" as const,
    createdBy: "user" as const,
    creationSource: "web" as const,
    streaming: false,
    createdAt: base("queued", runId, 8).updatedAt,
    updatedAt: base("queued", runId, 8).updatedAt,
    attachments: [queuedImage],
  };
  optimistic.push({
    ...queued,
    createdAt: time(8),
    updatedAt: time(8),
    attachments: [{ ...queuedImage, previewUrl: "blob:queued" }],
  });

  let preview: PreviewState;
  const onState = (state: PreviewState) => {
    preview = state;
  };
  await using screen = await render(<Preview threadId={threadId} items={[]} onState={onState} />);
  using revoke = vi.spyOn(URL, "revokeObjectURL");
  await act(() => {
    for (const message of optimistic) preview.updateOptimisticMessage({ type: "add", message });
  });
  await screen.rerender(
    <Preview threadId={threadId} items={rows} messages={[queued]} onState={onState} />,
  );
  await vi.waitFor(() => expect(revoke.mock.calls).toEqual([["blob:ok"]]));
  expect(preview!.optimisticUserMessages).toEqual([]);
  expect([...preview!.timelineAttachmentUrlById]).toEqual([["broken", "blob:broken"]]);
  // A late rejection can arrive after the server already echoed the message.
  await act(() => {
    for (const message of optimistic)
      preview.updateOptimisticMessage({ type: "remove", messageId: message.id });
  });
  expect(revoke.mock.calls).toEqual([["blob:ok"]]);
  // A reconnect temporarily has no projection. An empty projection confirms cancellation.
  await screen.rerender(<Preview threadId={threadId} items={[]} onState={onState} />);
  expect(revoke.mock.calls).toEqual([["blob:ok"]]);
  await screen.rerender(
    <Preview threadId={threadId} items={rows} messages={[]} onState={onState} />,
  );
  expect(revoke.mock.calls).toEqual([["blob:ok"], ["blob:queued"]]);
  await screen.unmount();
  expect(revoke.mock.calls).toEqual([["blob:ok"], ["blob:queued"], ["blob:broken"]]);
});

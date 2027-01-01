import { EnvironmentId, ThreadId } from "@liverary/contracts/baseSchemas";
import { scopeThreadRef } from "@liverary/client-runtime/environment";
import * as Effect from "effect/Effect";
import { orchestrationEnvironment } from "../../state/orchestration";
import * as DateTime from "effect/DateTime";
import { useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { pendingDraftWork } from "./pendingDraftWork";
import { THREAD_CONTEXT_DROP_EVENT } from "./threadContextDrag";
import { useComposerThreadDrop } from "./useComposerThreadDrop";

function Destination({
  name,
  attach,
}: {
  name: string;
  attach: (files: File[]) => Promise<boolean>;
}) {
  const form = useRef<HTMLFormElement>(null);
  const target = scopeThreadRef(EnvironmentId.make("here"), ThreadId.make(name));
  useComposerThreadDrop({
    composerFormRef: form,
    freezesEditor: false,
    activeThreadId: target.threadId,
    composerDraftTarget: target,
    routeThreadRef: target,
    attachmentTargetKey: name,
    attachmentTargetKeyRef: { current: name },
    pendingThreadImportsRef: useRef(new Map()),
    countReservedAttachments: () => 0,
    questionAttachmentTarget: null,
    linkedEnvironments: new Map(),
    addComposerAttachments: attach,
    setThreadError: () => {},
    insertAnswerText: () => false,
  });
  return <form ref={form} />;
}

it("releases pending work without attaching a late remote transcript to a new thread", async () => {
  const attach = vi.fn(async (_files: File[]) => true);
  const remote = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("source"));
  const result = {
    threadId: remote.threadId,
    title: "Notes",
    updatedAt: DateTime.makeUnsafe(0),
    items: [],
  };
  const deferred = Promise.withResolvers<typeof result>();
  using _transcript = vi
    .spyOn(orchestrationEnvironment.threadTranscript, "run")
    .mockReturnValueOnce(Effect.promise(() => deferred.promise))
    .mockReturnValue(Effect.succeed(result));
  await using screen = await render(<Destination name="first" attach={attach} />);
  const drop = () =>
    act(() => {
      screen.container
        .querySelector("form")!
        .dispatchEvent(new CustomEvent(THREAD_CONTEXT_DROP_EVENT, { detail: [remote] }));
    });
  await drop();
  expect(pendingDraftWork.has("first")).toBe(true);
  await screen.rerender(<Destination name="second" attach={attach} />);
  deferred.resolve(result);
  await vi.waitFor(() => expect(pendingDraftWork.has("first")).toBe(false));
  expect(attach).not.toHaveBeenCalled();
  await drop();
  await vi.waitFor(() => expect(attach).toHaveBeenCalledOnce());
  const file = attach.mock.calls[0]![0][0]!;
  expect(JSON.parse((await file.text()).split("\n")[0]!)).toMatchObject(remote);
  expect(pendingDraftWork.has("second")).toBe(false);
});

import { useAtomValue } from "@effect/atom-react";
import { threadHandoffDialog } from "~/state/threadHandoff";
import { threadWorkspaceDialogAtom, closeThreadWorkspaceDialog } from "~/state/threadWorkspace";
import { lazy, Suspense, useEffect } from "react";

import { finishCustomSnooze, useCustomSnoozeRequest } from "./customSnoozeDialogStore";
import { DialogWindow } from "./DialogWindow";

const LazyCustomSnoozeDialog = lazy(() =>
  import("./CustomSnoozeDialog").then((module) => ({ default: module.CustomSnoozeDialog })),
);

export function CustomSnoozeDialogHost() {
  const request = useCustomSnoozeRequest((state) => state.request);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- resolves any pending snooze request promise with null when the dialog host unmounts
  useEffect(() => () => finishCustomSnooze(null), []);
  if (!request) return null;
  return (
    <DialogWindow onWindowClosed={() => finishCustomSnooze(null)}>
      <Suspense fallback={null}>
        <LazyCustomSnoozeDialog />
      </Suspense>
    </DialogWindow>
  );
}

const ThreadWorkspaceDialog = lazy(() => import("./chat/ThreadWorkspaceDialog"));

export function ThreadWorkspaceDialogHost() {
  const request = useAtomValue(threadWorkspaceDialogAtom);
  return request === null ? null : (
    // The key is on the window wrapper: a request that replaces another opens in its own window.
    <DialogWindow key={request.id} onWindowClosed={() => closeThreadWorkspaceDialog(request)}>
      <Suspense fallback={null}>
        <ThreadWorkspaceDialog request={request} />
      </Suspense>
    </DialogWindow>
  );
}

const ThreadHandoffDialog = lazy(() => import("./chat/ThreadHandoffDialog"));

export function ThreadHandoffDialogHost() {
  const request = useAtomValue(threadHandoffDialog.atom);
  if (request === null) return null;
  const close = () => threadHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <Suspense fallback={null}>
        <ThreadHandoffDialog threadRef={request.threadRef} onClose={close} />
      </Suspense>
    </DialogWindow>
  );
}

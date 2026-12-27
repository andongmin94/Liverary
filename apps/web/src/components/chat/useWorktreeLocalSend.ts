import { useEffect, useState, type RefObject } from "react";
import {
  useComposerDraftStore,
  composerTargetKey,
  type ComposerThreadDraftState,
  readComposerDraft,
  type ComposerThreadTarget,
  type DraftId,
  type DraftThreadEnvMode,
} from "../../composerDraftStore";
import {
  composerDraftContentChanged,
  composerSendSettingsChanged,
} from "../../lib/composerDraftChanges";
import { useStableCallback } from "../../hooks/useStableCallback";
import { pendingDraftWork } from "./pendingDraftWork";
import { countPreparingComposerImages } from "./preparingImageStore";

/** Cancel setup for this draft, then resend once its local workspace is ready. */
export function useWorktreeLocalSend({
  draftId,
  running,
  cancel,
  target,
  sendEnvMode,
  canResend,
  sendInFlightRef,
  isFeedbackInFlight,
  onSend,
  submittedDraftRef,
  onDraftChanged,
}: {
  draftId: DraftId | null;
  running: boolean;
  cancel: () => Promise<boolean>;
  target: ComposerThreadTarget;
  sendEnvMode: DraftThreadEnvMode;
  canResend: boolean;
  sendInFlightRef: RefObject<boolean>;
  isFeedbackInFlight: () => boolean;
  onSend: () => void;
  submittedDraftRef: RefObject<ComposerThreadDraftState | null>;
  onDraftChanged: () => void;
}) {
  const [retry, setRetry] = useState<{ id: DraftId; submitted: ComposerThreadDraftState } | null>(
    null,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const finishRetry = useStableCallback((outcome: "send" | "edited" | "abandoned") => {
    setRetry(null);
    if (outcome === "edited") onDraftChanged();
    if (outcome === "send") onSend();
  });
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- switches the draft to local mode, then resends the waiting message once sending is idle
  useEffect(() => {
    if (!retry) return;
    if (retry.id !== draftId || target !== draftId) {
      finishRetry("abandoned");
      return;
    }
    if (!canResend || sendInFlightRef.current || isFeedbackInFlight()) return;
    // Setup clears the editor. Only its restored submission may be sent automatically.
    const draft = readComposerDraft(target);
    const key = composerTargetKey(target);
    if (
      pendingDraftWork.has(key) ||
      countPreparingComposerImages(key) > 0 ||
      composerDraftContentChanged(retry.submitted, draft) ||
      composerSendSettingsChanged(retry.submitted, draft)
    ) {
      finishRetry("edited");
      return;
    }
    if (sendEnvMode !== "local") {
      setDraftThreadContext(target, { envMode: "local", startFromOrigin: false });
      return;
    }
    finishRetry("send");
  }, [
    target,
    isFeedbackInFlight,
    finishRetry,
    sendInFlightRef,
    sendEnvMode,
    setDraftThreadContext,
    draftId,
    canResend,
    retry,
  ]);
  return useStableCallback(() => {
    if (!running || !draftId) return;
    const submitted = submittedDraftRef.current;
    void cancel().then((cancelled) => {
      if (cancelled && submitted) setRetry({ id: draftId, submitted });
    });
  });
}

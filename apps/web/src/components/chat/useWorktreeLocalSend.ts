import { useEffect, useState, type RefObject } from "react";
import {
  useComposerDraftStore,
  type ComposerThreadTarget,
  type DraftId,
  type DraftThreadEnvMode,
} from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";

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
}) {
  const [resendId, setResendId] = useState<DraftId | null>(null);
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const resend = useStableCallback(() => {
    setResendId(null);
    onSend();
  });
  const ready = resendId !== null && resendId === draftId && canResend;
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- switches the draft to local mode, then resends the waiting message once sending is idle
  useEffect(() => {
    if (!ready || sendInFlightRef.current || isFeedbackInFlight()) {
      return;
    }
    if (sendEnvMode !== "local") {
      setDraftThreadContext(target, { envMode: "local", startFromOrigin: false });
      return;
    }
    resend();
  }, [
    target,
    isFeedbackInFlight,
    resend,
    sendInFlightRef,
    sendEnvMode,
    setDraftThreadContext,
    ready,
  ]);
  return useStableCallback(() => {
    if (!running || !draftId) return;
    void cancel().then((cancelled) => {
      if (cancelled) setResendId(draftId);
    });
  });
}

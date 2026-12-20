import { ComposerDictationLevel } from "./ComposerSpeechButton";
import { VoiceInputSetup } from "./VoiceInputSetup";
import { type RefObject, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { useEnvironmentSpeechInput } from "../../speech/useEnvironmentSpeechInput";
import {
  ComposerDictationLevelPill,
  ComposerSpeechControls,
  ComposerSpeechNotice,
} from "./ComposerSpeechButton";
import { cn } from "~/lib/utils";

type ComposerSpeech = ReturnType<typeof useEnvironmentSpeechInput>;

export function useComposerDictationMeter({
  speechInput,
  composerFormRef,
  ownerKey,
  scrollToEndShown,
}: {
  speechInput: ComposerSpeech;
  composerFormRef: RefObject<HTMLFormElement | null>;
  ownerKey: string;
  scrollToEndShown: boolean | undefined;
}) {
  // The level row stands in for an empty draft from the first sound until the transcript lands, so
  // stopping never flashes the placeholder. A draft that already had text stays readable, and its
  // level floats above the composer instead.
  const dictationCoversDraft =
    !speechInput.draftHadText &&
    (speechInput.state.phase === "recording" ||
      speechInput.state.phase === "transcribing" ||
      speechInput.state.phase === "post-processing");
  const dictationLevelFloats =
    speechInput.state.phase === "recording" || speechInput.state.phase === "transcribing";
  // The stack holds this form and the cards a parent renders above it, so the meter clears them all.
  const [dictationPillHost, setDictationPillHost] = useState<HTMLElement | null>(null);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- finds the composer stack a parent renders, in the DOM
  useLayoutEffect(() => {
    setDictationPillHost(
      dictationLevelFloats
        ? (composerFormRef.current?.closest<HTMLElement>('[data-chat-composer-stack="true"]') ??
            null)
        : null,
    );
  }, [composerFormRef, dictationLevelFloats]);
  const dictationPill = dictationLevelFloats ? (
    <div
      data-chat-composer-dictation-pill="true"
      className={cn(
        "pointer-events-none absolute inset-x-0 bottom-full z-20 flex justify-center",
        // Both sit centered above the composer, so the pill moves above the button.
        scrollToEndShown ? "mb-12" : "mb-2",
      )}
    >
      <ComposerDictationLevelPill
        ownerKey={ownerKey}
        live={speechInput.state.phase === "recording"}
      />
    </div>
  ) : null;
  const floatingLevel =
    dictationPill === null ? null : dictationPillHost ? (
      createPortal(dictationPill, dictationPillHost)
    ) : (
      // Zero height, so the composer and its banners keep their place under the floating meter.
      <div className="relative">{dictationPill}</div>
    );
  const inlineLevel = dictationCoversDraft ? (
    <div
      data-chat-composer-dictation-level="true"
      // Reaches past the editor's inset to the footer's, so the row lines up with attach and send.
      className="pointer-events-none absolute inset-y-0 -inset-x-1 z-10 flex items-center sm:-inset-x-2"
    >
      <ComposerDictationLevel ownerKey={ownerKey} live={speechInput.state.phase === "recording"} />
    </div>
  ) : null;
  return { floatingLevel, inlineLevel };
}

export function ComposerDictationControls({
  speechInput,
  disabled,
  shortcutLabel,
}: {
  speechInput: ComposerSpeech;
  disabled: boolean;
  shortcutLabel: string | null | undefined;
}) {
  const speechDownload = speechInput.state.phase === "idle" ? (speechInput.download ?? null) : null;
  // Another draft's recording dims this mic in place, so the footer keeps its width.
  const showMic = speechInput.available || speechDownload || speechInput.busyElsewhere;
  const speechControls =
    showMic || speechInput.state.phase === "error" ? (
      <>
        <ComposerSpeechNotice
          state={speechInput.state}
          download={speechDownload}
          disabled={disabled}
          onStart={() => void speechInput.start()}
          onCancel={() => speechInput.cancel()}
          onCancelDownload={() => void speechInput.setup.cancelDownload()}
          onSkipPostProcessing={() => speechInput.skipPostProcessing()}
        />
        <ComposerSpeechControls
          floatingStatus
          download={speechDownload}
          state={speechInput.state}
          shortcutLabel={shortcutLabel}
          disabled={disabled || speechInput.busyElsewhere}
          onStart={() => void speechInput.start()}
          onPrewarm={speechInput.prewarm}
          onStop={() => void speechInput.stop()}
          onCancel={() => speechInput.cancel()}
          onSkipPostProcessing={() => speechInput.skipPostProcessing()}
        />
      </>
    ) : null;
  return (
    <>
      {speechControls}
      <VoiceInputSetup
        environmentId={speechInput.transcriptionEnvironmentId}
        open={speechInput.setup.open}
        step={speechInput.setup.step}
        status={speechInput.status}
        model={speechInput.setup.model}
        language={speechInput.setup.language}
        downloading={speechInput.setup.downloading}
        error={speechInput.setup.error}
        onOpenChange={speechInput.setup.setOpen}
        onRetryCatalog={speechInput.setup.retryCatalog}
        onDownload={() => void speechInput.setup.download()}
        onCancelDownload={() => void speechInput.setup.cancelDownload()}
        onStartRecording={() => void speechInput.setup.startRecording()}
      />
    </>
  );
}

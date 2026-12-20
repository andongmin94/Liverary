import { type RefObject, useEffect, useRef, useState } from "react";
import { isInsideRestingComposerControlScope } from "./composerEventScope";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { useStableCallback } from "../../hooks/useStableCallback";

function cancelFrame(frame: RefObject<number | null>) {
  if (frame.current !== null) window.cancelAnimationFrame(frame.current);
  frame.current = null;
}

export function useComposerCollapse(isMobileViewport: boolean, activeRequestId: string | null) {
  const [isComposerFocused, setIsComposerFocused] = useState(false);
  const composerEditorRef = useRef<ComposerPromptEditorHandle>(null);
  const composerFormRef = useRef<HTMLFormElement>(null);
  const composerSurfaceRef = useRef<HTMLDivElement>(null);
  const blurFrame = useRef<number | null>(null);
  const expandFrame = useRef<number | null>(null);

  const markComposerFocused = useStableCallback(() => {
    cancelFrame(blurFrame);
    setIsComposerFocused(true);
  });
  const expandMobileComposer = useStableCallback(() => {
    cancelFrame(expandFrame);
    markComposerFocused();
    // Keep blur suppressed until focus settles on the expanded editor.
    expandFrame.current = window.requestAnimationFrame(() => {
      composerEditorRef.current?.focusAtEnd();
      expandFrame.current = window.requestAnimationFrame(() => {
        expandFrame.current = null;
      });
    });
  });
  const blurMobileComposerAfterSend = useStableCallback(() => {
    cancelFrame(blurFrame);
    cancelFrame(expandFrame);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    setIsComposerFocused(false);
  });
  const scheduleComposerCollapseCheck = useStableCallback(() => {
    if (!isMobileViewport || expandFrame.current !== null) return;
    cancelFrame(blurFrame);
    blurFrame.current = window.requestAnimationFrame(() => {
      blurFrame.current = null;
      const active = document.activeElement;
      if (
        isInsideRestingComposerControlScope(active) ||
        composerSurfaceRef.current?.contains(active) ||
        composerFormRef.current?.contains(active)
      )
        return;
      setIsComposerFocused(false);
    });
  });
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- a dismissed question unmounts focused controls without a blur
  useEffect(() => {
    if (activeRequestId === null) scheduleComposerCollapseCheck();
  }, [activeRequestId, scheduleComposerCollapseCheck]);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- cancel pending focus frames on unmount
  useEffect(
    () => () => {
      cancelFrame(blurFrame);
      cancelFrame(expandFrame);
    },
    [],
  );
  return {
    composerEditorRef,
    composerFormRef,
    composerSurfaceRef,
    isComposerFocused,
    markComposerFocused,
    expandMobileComposer,
    blurMobileComposerAfterSend,
    scheduleComposerCollapseCheck,
  };
}

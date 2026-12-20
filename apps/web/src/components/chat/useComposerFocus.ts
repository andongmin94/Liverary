import type { ScopedThreadRef } from "@liverary/contracts";
import { useEffect } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { subscribeSnapShotComposerFocus } from "../../lib/desktopSnapShot";
import { isInSideChatPane } from "../../lib/sideChatPane";
import { shouldRefocusComposerOnWindowFocus } from "../ChatView.logic";
import { useFocusComposerOnThreadOpen } from "./useFocusComposerOnThreadOpen";
import { usePasteToFocusComposer } from "./usePasteToFocusComposer";
import type { ComposerHandleRef } from "../../composerHandleContext";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { isModelPickerOpen } from "../../modelPickerVisibility";

const ignoreComposerFocus = () => {};

// Kept out of ChatView: a compiler-memoized closure there pins its render's scope, which pins the
// previous render's, so every thread copy ChatView showed stayed alive until it unmounted.
export function useComposerFocus(
  composerRef: ComposerHandleRef,
  {
    threadRef,
    root,
    embedded,
    terminalOpen,
  }: {
    threadRef: ScopedThreadRef | null;
    root: HTMLElement | null;
    embedded: boolean;
    terminalOpen: boolean;
  },
) {
  const activeThreadId = threadRef?.threadId ?? null;
  const isMobileViewport = useMediaQuery("max-sm");
  // Focusing the composer without a tap raises the on-screen keyboard on touch devices.
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const view = useOwnerWindow();
  const focusComposer = useStableCallback(() => {
    composerRef.current?.focusAtEnd();
  });
  const scheduleComposerFocus = useStableCallback(() => {
    view.requestAnimationFrame(() => {
      // The model picker stays open through its own changes, so it keeps focus.
      if (!isModelPickerOpen(view.document)) focusComposer();
    });
  });

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- window listener for the desktop snapshot event that focuses the composer
  useEffect(
    () => (embedded || view !== window ? undefined : subscribeSnapShotComposerFocus(focusComposer)),
    [embedded, view, focusComposer],
  );
  useFocusComposerOnThreadOpen(
    threadRef,
    root,
    !embedded,
    terminalOpen,
    isCoarsePointer ? ignoreComposerFocus : focusComposer,
  );
  usePasteToFocusComposer(embedded ? null : activeThreadId, composerRef);
  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- window focus listener that refocuses the composer after the window regains focus on a fine pointer
  useEffect(() => {
    if (embedded || !activeThreadId || terminalOpen || isMobileViewport || isCoarsePointer) {
      return;
    }
    let frame: number | null = null;
    const doc = view.document;
    const onWindowFocus = () => {
      if (frame !== null) view.cancelAnimationFrame(frame);
      // Wait an extra frame after window focus so the composer treats focus as an expansion request.
      frame = view.requestAnimationFrame(() => {
        frame = view.requestAnimationFrame(() => {
          frame = null;
          if (doc.querySelector("[data-mcp-app-fullscreen]") !== null) return;
          if (
            !isInSideChatPane(doc.activeElement) &&
            shouldRefocusComposerOnWindowFocus(doc.activeElement, doc.getSelection())
          ) {
            focusComposer();
          }
        });
      });
    };
    view.addEventListener("focus", onWindowFocus);
    return () => {
      view.removeEventListener("focus", onWindowFocus);
      if (frame !== null) view.cancelAnimationFrame(frame);
    };
  }, [
    activeThreadId,
    embedded,
    focusComposer,
    isCoarsePointer,
    isMobileViewport,
    terminalOpen,
    view,
  ]);
  return { focusComposer, scheduleComposerFocus };
}

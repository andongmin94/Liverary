import { useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { observeResize } from "../../lib/observeResize";
import { resolveScrollToEndClearance } from "../composerFooterLayout";

const stackSelector = '[data-chat-composer-stack="true"]';

function scrollClearance(overlay: HTMLElement | null, height: number) {
  if (!overlay) return height;
  const banners = overlay.querySelectorAll<HTMLElement>(
    '[data-composer-banner-surface="attached"]',
  );
  if (banners.length === 0) return height;
  const button = overlay.parentElement?.querySelector<HTMLElement>("[data-scroll-to-end]");
  const main = overlay.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]');
  if (!button || !main) return height;
  return resolveScrollToEndClearance({
    overlayHeight: height,
    mainSurfaceTop: main.getBoundingClientRect().top,
    button: button.getBoundingClientRect(),
    attachments: Array.from(banners, (banner) => banner.getBoundingClientRect()),
  });
}

export function useComposerOverlayLayout({
  activeThreadKey,
  composerMounted,
  isDraftHeroState,
  scrollButtonVisible,
  onTimelineInsetChange,
}: {
  activeThreadKey: string | null;
  composerMounted: boolean;
  isDraftHeroState: boolean;
  scrollButtonVisible: boolean;
  onTimelineInsetChange: (height: number) => void;
}) {
  const [composerOverlayElement, setComposerOverlayElement] = useState<HTMLDivElement | null>(null);
  const [composerReservedHeight, setComposerReservedHeight] = useState(0);
  const [scrollToEndClearance, setScrollToEndClearance] = useState(0);
  const inset = useRef(0);
  const expandedHeight = useRef(0);

  const publishComposerOverlayHeight = useStableCallback((height: number) => {
    const next = Math.ceil(height);
    if (next <= 0) return;
    if (inset.current !== next) {
      inset.current = next;
      onTimelineInsetChange(next);
    }

    // A hero fills the pane. Reserve just the stack, retaining its expanded size on mobile.
    const stack = composerOverlayElement?.querySelector<HTMLElement>(stackSelector);
    const measured =
      isDraftHeroState && stack ? Math.ceil(stack.getBoundingClientRect().height) : next;
    if (!stack?.querySelector('[data-chat-composer-mobile-collapsed="true"]')) {
      expandedHeight.current = measured;
    }
    setComposerReservedHeight(Math.max(expandedHeight.current, measured));
    setScrollToEndClearance(scrollClearance(composerOverlayElement, next));
  });

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- a new conversation needs its composer inset before the timeline restores its position
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;
    expandedHeight.current = 0;
    publishComposerOverlayHeight(composerOverlayElement.getBoundingClientRect().height);
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the same overlay hosts different threads and provider subagent bars
    activeThreadKey,
    composerMounted,
    composerOverlayElement,
    publishComposerOverlayHeight,
  ]);

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- keeps the timeline and scroll button clear of the composer before paint
  useLayoutEffect(() => {
    if (!composerOverlayElement) return;
    const targets: HTMLElement[] = [composerOverlayElement];
    const stack =
      isDraftHeroState && composerOverlayElement.querySelector<HTMLElement>(stackSelector);
    if (stack) targets.push(stack);
    const button =
      scrollButtonVisible &&
      composerOverlayElement.parentElement?.querySelector<HTMLElement>("[data-scroll-to-end]");
    if (button) targets.push(button);
    return observeResize(targets, (entries) => {
      const overlay = entries.find((entry) => entry.target === composerOverlayElement);
      const height = overlay
        ? (overlay.borderBoxSize[0]?.blockSize ??
          composerOverlayElement.getBoundingClientRect().height)
        : inset.current;
      publishComposerOverlayHeight(height);
    });
  }, [composerOverlayElement, isDraftHeroState, scrollButtonVisible, publishComposerOverlayHeight]);

  return {
    composerOverlayElement,
    setComposerOverlayElement,
    composerReservedHeight,
    scrollToEndClearance,
    publishComposerOverlayHeight,
  };
}

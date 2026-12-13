import { DESKTOP_PASTE_AS_TEXT_EVENT } from "../../lib/desktopPasteAsText";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { BackgroundThreadContext } from "./backgroundThread";
import {
  type PastedComposerClipboard,
  readPastedComposerClipboard,
} from "../composerInlineTokenPaste";
import type { ThreadId } from "@t3tools/contracts";
import { isPasteAsTextShortcut } from "@t3tools/client-runtime/text-paste";
import { splitTransferredFiles } from "./workspaceFileDrop";
import { use, useEffect, useRef } from "react";
import { msg } from "gt-react";
import {
  clipboardHtmlImageContent,
  imagesToAttachBesidePastedText,
  shouldHandleComposerAttachmentPaste,
  clipboardImageNotReady,
} from "./composerAttachmentFiles";
import { type ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { isMacPlatform } from "~/lib/utils";
import { m as resolveMessage } from "../../i18n/messages";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ChatComposerHandle } from "../../composerHandleContext";
import type { useComposerAttachmentIntake } from "./useComposerAttachmentIntake";

type AttachmentIntake = ReturnType<typeof useComposerAttachmentIntake>;
interface ComposerPasteInput {
  readonly composerFormRef: React.RefObject<HTMLFormElement | null>;
  readonly composerEditorRef: React.RefObject<ComposerPromptEditorHandle | null>;
  readonly promptRef: React.RefObject<string>;
  readonly activeThreadId: ThreadId | null;
  readonly setThreadError: (threadId: ThreadId | null, error: string | null) => void;
  readonly addFolders: ChatComposerHandle["addDroppedFolders"];
  readonly addComposerAttachments: AttachmentIntake["addComposerAttachments"];
  readonly foldPastedText: AttachmentIntake["foldPastedText"];
  readonly canInsertComposerText: boolean;
  readonly isLiteralPendingAnswer: boolean;
  readonly insertTextAtEnd: ChatComposerHandle["insertTextAtEnd"];
  readonly focusComposer: () => void;
}

function consumePasteAsTextShortcut(deadline: { current: number }): boolean {
  const armed = Date.now() <= deadline.current;
  deadline.current = 0;
  return armed;
}

export function useComposerPaste({
  composerFormRef,
  composerEditorRef,
  promptRef,
  activeThreadId,
  setThreadError,
  addFolders,
  addComposerAttachments,
  foldPastedText,
  canInsertComposerText,
  isLiteralPendingAnswer,
  insertTextAtEnd,
  focusComposer,
}: ComposerPasteInput) {
  const pasteAsTextShortcutUntilRef = useRef(0);
  const backgroundThread = use(BackgroundThreadContext);
  const view = useOwnerWindow();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to keydown, window blur and the desktop paste-as-text event to arm plain-text paste
  useEffect(() => {
    // A background composer listens on its own form, so it never hears the main composer's keys.
    const target: EventTarget | null = backgroundThread ? composerFormRef.current : view;
    if (target === null) return;
    const armPasteAsTextShortcut = () => {
      // Electron's menu action can precede paste; browsers deliver keydown first.
      pasteAsTextShortcutUntilRef.current = Date.now() + 1_000;
    };
    const onKeyDown = (event: Event) => {
      // A thread pop-out's keys are `KeyboardEvent`s of its own window.
      const formWindow = composerFormRef.current?.ownerDocument.defaultView ?? window;
      if (
        event instanceof formWindow.KeyboardEvent &&
        event.target instanceof Node &&
        composerFormRef.current?.contains(event.target) &&
        isPasteAsTextShortcut(event, isMacPlatform(navigator.platform))
      ) {
        armPasteAsTextShortcut();
      }
    };
    const onBlur = () => {
      pasteAsTextShortcutUntilRef.current = 0;
    };
    const onDesktopPasteAsText = () => {
      const activeElement = view.document.activeElement;
      const blocksPasteToFocus =
        activeElement instanceof Element &&
        activeElement.closest(
          'input, textarea, select, button, a[href], summary, [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"], [role="button"], [role="menuitem"], [role="option"]',
        ) !== null;
      // A background composer takes no paste-to-focus, so it arms only for its own focus.
      if (
        (activeElement instanceof Node && composerFormRef.current?.contains(activeElement)) ||
        (!blocksPasteToFocus && !backgroundThread)
      ) {
        armPasteAsTextShortcut();
      }
    };
    target.addEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
    target.addEventListener("keydown", onKeyDown, true);
    // An arm lasts a second, so a background composer can skip the window blur reset.
    if (!backgroundThread) view.addEventListener("blur", onBlur);
    return () => {
      target.removeEventListener(DESKTOP_PASTE_AS_TEXT_EVENT, onDesktopPasteAsText);
      target.removeEventListener("keydown", onKeyDown, true);
      view.removeEventListener("blur", onBlur);
    };
  }, [backgroundThread, composerFormRef, view]);

  const onComposerPaste = (
    event: React.ClipboardEvent<HTMLElement>,
    readClipboard: (plainTextOnly: boolean) => PastedComposerClipboard,
  ) => {
    const { files, folders, unreadyImages } = splitTransferredFiles(event.clipboardData);
    const bypassAutoAttachment = consumePasteAsTextShortcut(pasteAsTextShortcutUntilRef);
    if (
      clipboardImageNotReady({
        types: event.clipboardData.types,
        files,
        folders,
        unreadyImages,
      })
    ) {
      event.preventDefault();
      event.stopPropagation();
      setThreadError(
        activeThreadId,
        resolveMessage(msg("The pasted image has not finished copying. Paste again in a moment.")),
      );
      return;
    }
    const plainText = event.clipboardData.getData("text/plain");
    const paste = readClipboard(bypassAutoAttachment);
    const pastedContext = Boolean(paste.context?.records.length);
    // A copied draft brings its pictures and files as records; the clipboard's copies would repeat them.
    const pastedContextHasFiles = Boolean(
      paste.context?.records.some((record) => record.kind === "image" || record.kind === "file"),
    );
    const canAttachFiles = !pastedContextHasFiles && activeThreadId !== null && files.length > 0;
    const htmlImageContent =
      canAttachFiles && plainText.length > 0
        ? clipboardHtmlImageContent(event.clipboardData.getData("text/html"))
        : "none";
    if (
      folders.length > 0 ||
      (canAttachFiles &&
        !pastedContext &&
        shouldHandleComposerAttachmentPaste({
          files,
          plainText,
          bypassAutoAttachment,
          htmlIsOnlyImage: htmlImageContent === "only-image",
        }))
    ) {
      event.preventDefault();
      event.stopPropagation();
      if (folders.length > 0) addFolders(folders);
      if (files.length > 0) {
        void addComposerAttachments(files, { skipImageInlineChip: bypassAutoAttachment });
      }
      return;
    }

    if (pastedContextHasFiles) return;
    const imagesBesideText = imagesToAttachBesidePastedText({
      files,
      plainText,
      bypassAutoAttachment,
      // Text that resolved to chips is the message, not the URL a Copy Image puts beside its <img>.
      htmlHasImageAndText:
        htmlImageContent === "image-and-text" ||
        (pastedContext && htmlImageContent === "only-image"),
    });
    if (imagesBesideText.length > 0) void addComposerAttachments(imagesBesideText);
    if (pastedContext) return;
    if (!foldPastedText(paste.text, bypassAutoAttachment)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
  };

  const pasteTextAtEnd: ChatComposerHandle["pasteTextAtEnd"] = (clipboardData, options) => {
    if (!canInsertComposerText) return false;
    const shortcutArmed = consumePasteAsTextShortcut(pasteAsTextShortcutUntilRef);
    const bypassAutoAttachment = options.bypassAutoAttachment || shortcutArmed;
    if (composerEditorRef.current?.pasteAtCodeBlockEnd(clipboardData)) return true;
    const paste = readPastedComposerClipboard(
      clipboardData,
      bypassAutoAttachment || isLiteralPendingAnswer,
    );
    if (paste.context?.records.length) {
      return insertTextAtEnd(paste.text, { clipboardPaste: paste });
    }
    const promptLength = promptRef.current.length;
    if (
      foldPastedText(paste.text, bypassAutoAttachment, {
        start: promptLength,
        end: promptLength,
      })
    ) {
      focusComposer();
      return true;
    }
    return insertTextAtEnd(paste.text);
  };

  return {
    onComposerPaste: useStableCallback(onComposerPaste),
    pasteTextAtEnd: useStableCallback(pasteTextAtEnd),
  };
}

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@liverary/client-runtime/state/runtime";
import {
  secretRequestFailureMessage,
  type PastedSecretSource,
} from "@liverary/client-runtime/secret-request";
import { wslImagePasteReader } from "./composerFocusRedirect";
import { getPendingKeys } from "./pendingKeys";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import type { DraftId } from "../../composerDraftStore";
import type { usePendingKeys } from "./pendingKeys";
import type { EnvironmentId } from "@liverary/contracts";
import { useState } from "react";
import { useGT } from "gt-react";
import { isPreviewFocused } from "../../lib/previewFocus";
import { detectPastedSecrets } from "@liverary/client-runtime/secret-request";
import { fillPendingSecretRequest } from "./SecretRequestCard";
import { appendPendingKeys } from "./pendingKeys";
import { toastManager } from "../ui/toast";
import { importPastedComposerText } from "../composerInlineTokenPaste";
import { pastedSecretReferenceFiles } from "@liverary/client-runtime/secret-request";
import { isPendingKey } from "./pendingKeys";
import { useComposerDraftStore } from "../../composerDraftStore";
import { pastedSecretReference } from "@liverary/client-runtime/secret-request";
import { pendingDraftWork } from "./pendingDraftWork";
import { m } from "../../i18n/messages";
import { DESKTOP_PASTE_AS_TEXT_EVENT } from "../../lib/desktopPasteAsText";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { BackgroundThreadContext } from "./backgroundThread";
import {
  type PastedComposerClipboard,
  readPastedComposerClipboard,
  readPastedPlainText,
} from "../composerInlineTokenPaste";
import type { ThreadId } from "@liverary/contracts";
import { isPasteAsTextShortcut } from "@liverary/client-runtime/text-paste";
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
import { useStableCallback } from "../../hooks/useStableCallback";
import type { ChatComposerHandle } from "../../composerHandleContext";
import type { useComposerAttachmentIntake } from "./useComposerAttachmentIntake";

type AttachmentIntake = ReturnType<typeof useComposerAttachmentIntake>;
interface ComposerPasteInput {
  readonly freezesEditor: boolean;
  readonly canStorePastedSecrets: boolean;
  readonly canOperateThread: boolean;
  readonly insertText: (
    text: string,
    at: number,
    options: { ensureLeadingBoundary: boolean; reservedDraftKey: string },
  ) => boolean;
  readonly addingSecret: { insertAt: { readonly prompt: string; readonly at: number } } | null;
  readonly stageComposerAttachments: AttachmentIntake["stageComposerAttachments"];
  readonly environmentId: EnvironmentId;
  readonly routeThreadId: ThreadId;
  readonly keys: ReturnType<typeof usePendingKeys>[0];
  readonly setPendingKeys: ReturnType<typeof usePendingKeys>[1];
  readonly duplicateNames: boolean;
  readonly requiresSelections: boolean;
  readonly composerDraftTargetKey: string;
  readonly attachmentTargetKey: string;
  readonly draftId: DraftId | null;
  readonly attachmentTargetKeyRef: React.RefObject<string>;
  readonly composerMountedRef: React.RefObject<boolean>;
  readonly importContextFragment: Parameters<typeof importPastedComposerText>[1];
  readonly readLiveComposerSelection: () => { start: number; end: number };
  readonly applyPromptReplacement: (start: number, end: number, text: string) => boolean;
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
  canOperateThread,
  insertText,
  canStorePastedSecrets,
  addingSecret,
  stageComposerAttachments,
  environmentId,
  routeThreadId,
  setPendingKeys,
  keys,
  duplicateNames,
  requiresSelections,
  composerDraftTargetKey,
  attachmentTargetKey,
  attachmentTargetKeyRef,
  composerMountedRef,
  draftId,
  importContextFragment,
  readLiveComposerSelection,
  applyPromptReplacement,
  freezesEditor,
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
  const gt = useGT();
  const storeKey = useAtomCommand(serverEnvironment.storePastedSecret, {
    label: "store pasted secret",
    // Failure causes can contain the key.
    reportFailure: false,
    reportDefect: false,
  });
  const [savingKeys, setSavingKeys] = useState(false);
  const savingRef = useRef(false);
  const pasteAsTextShortcutUntilRef = useRef(0);
  const backgroundThread = use(BackgroundThreadContext);
  const view = useOwnerWindow();

  // oxlint-disable-next-line liverary/no-unreasoned-state-sync -- subscribes to keydown, window blur and the desktop paste-as-text event to arm plain-text paste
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
        (!blocksPasteToFocus && !backgroundThread && !isPreviewFocused(view.document))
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

  const offerToStorePastedSecret = (
    clipboard: PastedComposerClipboard,
    data: DataTransfer,
    selection: { readonly start: number; readonly end: number } | null,
  ): boolean => {
    const paste = detectPastedSecrets(readPastedPlainText(data), clipboard.text);
    if (!paste) return false;
    const [first] = paste.secrets;
    if (
      canOperateThread &&
      first &&
      paste.secrets.length === 1 &&
      !paste.text &&
      fillPendingSecretRequest(environmentId, activeThreadId ?? routeThreadId, first.value)
    ) {
      return true;
    }
    if (!canStorePastedSecrets) return false;
    setPendingKeys(
      (current) => appendPendingKeys(current, paste.secrets),
      requiresSelections ? composerDraftTargetKey : attachmentTargetKey,
    );
    if (requiresSelections) {
      toastManager.add({
        type: "info",
        title: gt`This answer requires a selection. Review the pasted keys in your draft after answering.`,
      });
      if (!paste.text) return true;
    }
    const remaining = importPastedComposerText(
      { ...clipboard, text: paste.text },
      importContextFragment,
    );
    if (selection && (remaining || selection.start !== selection.end)) {
      applyPromptReplacement(selection.start, selection.end, remaining);
    } else if (remaining) {
      if (!composerEditorRef.current?.pasteAtCodeBlockEnd(remaining)) insertTextAtEnd(remaining);
    } else {
      focusComposer();
    }
    return true;
  };
  const removeKey = useStableCallback((id: number) =>
    setPendingKeys((current) => current.filter((key) => key.id !== id)),
  );
  const pastePlainKey = useStableCallback((id: number) => {
    const item = keys.find((key) => key.id === id);
    if (item && insertTextAtEnd(item.text, { ensureLeadingBoundary: true })) removeKey(id);
  });
  const renameKey = useStableCallback((id: number, name: string) => {
    setPendingKeys((current) => current.map((key) => (key.id === id ? { ...key, name } : key)));
  });
  const replaceKey = useStableCallback((id: number) => {
    const item = keys.find((key) => key.id === id);
    if (!item) return;
    const saved = pastedSecretReferenceFiles(promptRef.current).find(
      (ref) => ref.name === item.name,
    );
    if (saved) applyPromptReplacement(saved.start, saved.end, "");
    else {
      const original = keys.find((key) => key.name === item.name);
      if (original && original.id !== id) removeKey(original.id);
    }
  });
  /** `insertAt` places the references where the dialog opened, while the draft is unchanged. */
  const saveKeys = async (
    pending: typeof keys,
    insertAt?: { readonly prompt: string; readonly at: number },
  ) => {
    try {
      const saved = [];
      for (const key of pending) {
        const threadId = activeThreadId ?? routeThreadId;
        const result = await storeKey({
          environmentId,
          input:
            key.reference === undefined
              ? { threadId, value: key.value }
              : { threadId, reference: key.reference },
        });
        if (
          !composerMountedRef.current ||
          attachmentTargetKey !== attachmentTargetKeyRef.current ||
          !isPendingKey(attachmentTargetKey, key) ||
          (draftId &&
            useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId !==
              environmentId)
        )
          return;
        if (result._tag !== "Success") {
          toastManager.add({
            type: "error",
            title: gt`Could not secure all keys. Try again.`,
            // A provider read can fail for a reason the user can fix, like a locked vault.
            ...(key.reference !== undefined && !isAtomCommandInterrupted(result)
              ? { description: secretRequestFailureMessage(squashAtomCommandFailure(result), m) }
              : {}),
          });
          break;
        }
        saved.push({ key, file: result.value.file });
      }
      const liveNames = new Set(
        pastedSecretReferenceFiles(promptRef.current).map((ref) => ref.name),
      );
      const ready = saved.filter(({ key }) => !liveNames.has(key.name));
      const references = ready.map(({ key, file }) => pastedSecretReference(key.name, file));
      const insertOptions = { ensureLeadingBoundary: true, reservedDraftKey: attachmentTargetKey };
      const text = references.join(" ") + " ";
      if (
        references.length &&
        (insertAt?.prompt === promptRef.current
          ? insertText(text, insertAt.at, insertOptions)
          : insertTextAtEnd(text, insertOptions))
      ) {
        const inserted = new Set(ready.map(({ key }) => key));
        setPendingKeys((current) => current.filter((key) => !inserted.has(key)));
      }
    } catch {
      toastManager.add({ type: "error", title: gt`Could not secure all keys. Try again.` });
    }
  };
  // A key added while another save runs is saved right after it instead of being left pending.
  const queuedSave = useRef<{ readonly insertAt?: Parameters<typeof saveKeys>[1] } | null>(null);
  const secureKeys = function secure(
    pending: typeof keys = keys,
    insertAt?: Parameters<typeof saveKeys>[1],
  ) {
    if (!canStorePastedSecrets || duplicateNames) return;
    if (savingRef.current) {
      queuedSave.current = insertAt === undefined ? {} : { insertAt };
      return;
    }
    savingRef.current = true;
    setSavingKeys(true);
    const draftKey = attachmentTargetKey;
    pendingDraftWork.begin(draftKey);
    void saveKeys(pending, insertAt).finally(() => {
      pendingDraftWork.end(draftKey);
      savingRef.current = false;
      setSavingKeys(false);
      const queued = queuedSave.current;
      queuedSave.current = null;
      if (queued !== null) secure(getPendingKeys(draftKey), queued.insertAt);
    });
  };
  const secureKeysStable = useStableCallback(() => secureKeys());
  const addSecret = (name: string, secret: PastedSecretSource) => {
    const insertAt = addingSecret?.insertAt;
    const key =
      "value" in secret
        ? { name, value: secret.value, text: secret.value }
        : {
            name,
            value: secret.reference.reference,
            text: secret.reference.reference,
            reference: secret.reference,
          };
    setPendingKeys((current) => appendPendingKeys(current, [key]));
    secureKeys(getPendingKeys(attachmentTargetKey), insertAt);
  };

  /** Handles files and keys for focused and unfocused pastes; `handled` means nothing is left to insert as text. */
  const routeComposerPaste = (
    clipboardData: DataTransfer,
    bypassAutoAttachment: boolean,
    readClipboard: (plainTextOnly: boolean) => PastedComposerClipboard,
    options: { readonly appendAtEnd?: boolean; readonly trusted: boolean },
  ): { handled: true } | { handled: false; paste: PastedComposerClipboard } => {
    const appendAtEnd = options.appendAtEnd ?? false;
    const takeImage = !bypassAutoAttachment && wslImagePasteReader(clipboardData, options.trusted);
    if (takeImage) {
      const draftKey = attachmentTargetKeyRef.current;
      void pendingDraftWork.stageAttachment(draftKey, async () => {
        const png = await takeImage().catch(() => null);
        // An empty clipboard is a no-op and must not invalidate an already queued send.
        if (!png) return true;
        if (!composerMountedRef.current || attachmentTargetKeyRef.current !== draftKey)
          return false;
        if (appendAtEnd) composerEditorRef.current?.focusAtEnd();
        const file = new File([Uint8Array.from(png)], "image.png", { type: "image/png" });
        const result = await stageComposerAttachments([file]);
        return result.staged > 0;
      });
      return { handled: true };
    }
    const { files, folders, unreadyImages } = splitTransferredFiles(clipboardData);
    if (clipboardImageNotReady({ types: clipboardData.types, files, folders, unreadyImages })) {
      setThreadError(
        activeThreadId,
        m(msg("The pasted image has not finished copying. Paste again in a moment.")),
      );
      if (appendAtEnd) focusComposer();
      return { handled: true };
    }
    const plainText = clipboardData.getData("text/plain");
    const paste = readClipboard(bypassAutoAttachment);
    const pastedContext = Boolean(paste.context?.records.length);
    // A copied draft brings its pictures and files as records; the clipboard's copies would repeat them.
    const pastedContextHasFiles = Boolean(
      paste.context?.records.some((record) => record.kind === "image" || record.kind === "file"),
    );
    const canAttachFiles = !pastedContextHasFiles && activeThreadId !== null && files.length > 0;
    const htmlImageContent =
      canAttachFiles && plainText.length > 0
        ? clipboardHtmlImageContent(clipboardData.getData("text/html"))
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
      if (appendAtEnd) composerEditorRef.current?.focusAtEnd();
      if (folders.length > 0) addFolders(folders);
      if (files.length > 0) {
        const draftKey = attachmentTargetKeyRef.current;
        void addComposerAttachments(files, {
          skipImageInlineChip: bypassAutoAttachment,
        }).then((inserted) => {
          if (!appendAtEnd || inserted) return;
          const sameDraft =
            composerMountedRef.current && attachmentTargetKeyRef.current === draftKey;
          if (sameDraft) focusComposer();
        });
      }
      return { handled: true };
    }
    const handledKeys =
      !bypassAutoAttachment &&
      offerToStorePastedSecret(
        paste,
        clipboardData,
        appendAtEnd ? null : readLiveComposerSelection(),
      );
    if (!pastedContextHasFiles) {
      const imagesBesideText = imagesToAttachBesidePastedText({
        files,
        plainText,
        bypassAutoAttachment,
        // Text that resolved to chips is the message, not the URL a Copy Image puts beside its <img>.
        htmlHasImageAndText:
          htmlImageContent === "image-and-text" ||
          (pastedContext && htmlImageContent === "only-image"),
      });
      if (imagesBesideText.length > 0) {
        if (appendAtEnd) composerEditorRef.current?.focusAtEnd();
        void addComposerAttachments(imagesBesideText);
      }
    }
    return handledKeys ? { handled: true } : { handled: false, paste };
  };
  const routeComposerPasteStable = useStableCallback(routeComposerPaste);

  const onComposerPaste = (
    event: React.ClipboardEvent<HTMLElement>,
    readClipboard: (plainTextOnly: boolean) => PastedComposerClipboard,
  ) => {
    if (freezesEditor) {
      event.preventDefault();
      return;
    }
    const bypassAutoAttachment = consumePasteAsTextShortcut(pasteAsTextShortcutUntilRef);
    const routed = routeComposerPaste(event.clipboardData, bypassAutoAttachment, readClipboard, {
      trusted: event.isTrusted,
    });
    if (routed.handled) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (routed.paste.hasCopiedContext) return;
    if (!foldPastedText(routed.paste.text, bypassAutoAttachment)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
  };

  const pasteTextAtEnd: ChatComposerHandle["pasteTextAtEnd"] = (clipboardData, options) => {
    if (!canInsertComposerText) return false;
    const shortcutArmed = consumePasteAsTextShortcut(pasteAsTextShortcutUntilRef);
    const bypassAutoAttachment = options.bypassAutoAttachment || shortcutArmed;
    const routed = routeComposerPasteStable(
      clipboardData,
      bypassAutoAttachment,
      (plainTextOnly) =>
        readPastedComposerClipboard(clipboardData, plainTextOnly || isLiteralPendingAnswer),
      { appendAtEnd: true, trusted: options.trusted },
    );
    if (routed.handled) return true;
    const paste = routed.paste;
    if (composerEditorRef.current?.pasteAtCodeBlockEnd(readPastedPlainText(clipboardData)))
      return true;
    const promptLength = promptRef.current.length;
    if (
      !paste.hasCopiedContext &&
      foldPastedText(paste.text, bypassAutoAttachment, {
        start: promptLength,
        end: promptLength,
      })
    ) {
      focusComposer();
      return true;
    }
    if (paste.context?.records.length) {
      return insertTextAtEnd(paste.text, { clipboardPaste: paste });
    }
    return insertTextAtEnd(paste.text);
  };

  return {
    removeKey,
    pastePlainKey,
    renameKey,
    replaceKey,
    secureKeysStable,
    savingKeys,
    addSecret,
    onComposerPaste: useStableCallback(onComposerPaste),
    pasteTextAtEnd: useStableCallback(pasteTextAtEnd),
  };
}

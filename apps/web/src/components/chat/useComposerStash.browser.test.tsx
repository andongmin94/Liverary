import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@liverary/contracts/chatAttachment";
import { EnvironmentId, ThreadId } from "@liverary/contracts/baseSchemas";
import { toKindScopedComposerContextId } from "@liverary/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
  type PromptStashEntry,
} from "../../promptStashStore";
import { readVoiceRecording, saveVoiceRecording } from "../../lib/voiceRecordingStore";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";
import { ProjectId } from "@liverary/contracts";
import { scopeProjectRef, scopeThreadRef } from "@liverary/client-runtime/environment";
import type { PersistedAttachmentVerification } from "@liverary/client-runtime/state/attachments";
import { useLayoutEffect } from "react";
import { verifyStashedAttachmentUpload } from "../../lib/attachmentUploadQueue";

vi.mock(import("~/localEnvironment"), () => ({ isLocalEnvironmentDisabled: () => true }));

vi.mock(import("../../lib/attachmentUploadQueue"), async (importOriginal) => ({
  ...(await importOriginal()),
  verifyStashedAttachmentUpload: vi.fn(async ({ attachmentId }: { attachmentId: string }) =>
    attachmentId.startsWith("expired-")
      ? { status: "missing" as const }
      : { status: "verified" as const },
  ),
}));

type StashInput = Parameters<typeof useComposerStash>[0];
type StashActions = ReturnType<typeof useComposerStash>;

function Probe({ input, ready }: { input: StashInput; ready: (actions: StashActions) => void }) {
  const actions = useComposerStash(input);
  useLayoutEffect(() => ready(actions));
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function stashInput(environmentId: EnvironmentId, draftId: DraftId): StashInput {
  return {
    environmentId,
    linkedEnvironments: new Map(),
    composerDraftTarget: draftId,
    promptRef: { current: "Keep this draft" },
    routeThreadRef: scopeThreadRef(environmentId, ThreadId.make(draftId)),
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: "Keep this draft",
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    attachmentTargetKey: draftId,
    isComposerDraftTargetOpen: (key) => key === draftId,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    pendingThreadImportsRef: { current: new Map() },
    setComposerCursor: () => {},
    setComposerTrigger: () => {},
    importContextRecords: () => new Map(),
    expandMobileComposer: () => {},
  };
}

it("keeps a stash intact until its images finish saving, then restores the latest entry", async () => {
  const environmentId = EnvironmentId.make("stash-images-environment");
  const draftId = DraftId.make("stash-images-draft");
  const input = stashInput(environmentId, draftId);
  const store = useComposerDraftStore.getState();
  const stashStore = usePromptStashStore.getState();
  const entry: PromptStashEntry = {
    id: "stash-pending-images",
    createdAt: "2026-11-18T00:00:00.000Z",
    prompt: "Saved prompt",
    attachments: [],
    droppedImageNames: [],
    pendingImageCount: 1,
  };
  let actions!: StashActions;
  const ready = (value: StashActions) => {
    actions = value;
  };

  try {
    store.setProjectDraftThreadId(
      scopeProjectRef(environmentId, ProjectId.make("stash-images-project")),
      draftId,
    );
    store.setPrompt(draftId, input.promptRef.current);
    stashStore.stashEntry(entry);
    await using _screen = await render(<Probe input={input} ready={ready} />);

    await act(() => actions.restoreStashEntryStable(entry));
    expect(usePromptStashStore.getState().entries.find(({ id }) => id === entry.id)).toEqual(entry);
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this draft");

    await act(() => {
      stashStore.finalizeEntryImages(entry.id, {
        sourceImageIds: ["saved-image"],
        attachments: [
          {
            id: "saved-image",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 3,
            dataUrl: "data:image/png;base64,AQID",
          },
        ],
        droppedImageNames: [],
        unreadableImageNames: [],
      });
    });
    input.pendingThreadImportsRef.current.set(draftId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
    await act(() => actions.restoreStashEntryStable(entry));
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this draft");
    expect(usePromptStashStore.getState().entries[0]?.attachments).toHaveLength(1);
    input.pendingThreadImportsRef.current.clear();
    for (const failedKey of [COMPOSER_DRAFT_STORAGE_KEY, PROMPT_STASH_STORAGE_KEY]) {
      const full = new DOMException("full", "QuotaExceededError");
      using quotaLog =
        failedKey === PROMPT_STASH_STORAGE_KEY
          ? vi.spyOn(console, "error").mockImplementationOnce(() => {})
          : undefined;
      const write = Storage.prototype.setItem;
      using _full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (key === failedKey) throw full;
        write.call(this, key, value);
      });
      await act(() => actions.restoreStashEntryStable(entry));
      if (quotaLog) {
        expect(quotaLog).toHaveBeenCalledExactlyOnceWith(
          "[PROMPT-STASH] Could not persist stash (storage quota?).",
          full,
        );
      }
      expect(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)).toContain("Saved prompt");
      expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").not.toContain("Saved prompt");
      expect(input.promptRef.current).toBe("Keep this draft");
      expect(usePromptStashStore.getState().entries[0]?.id).toBe(entry.id);
      expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this draft");
      expect(store.getComposerDraft(draftId)?.images).toHaveLength(0);
    }
    await act(() => actions.restoreStashEntryStable(entry));
    const saved = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    expect(saved).toContain("Saved prompt");
    expect(saved).toContain("saved-image");
    expect(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)).not.toContain("Saved prompt");

    expect(usePromptStashStore.getState().entries.some(({ id }) => id === entry.id)).toBe(false);
    const draft = store.getComposerDraft(draftId)!;
    expect(draft.prompt).toBe("Keep this draft\n\nSaved prompt");
    expect(draft.images).toMatchObject([{ id: "saved-image", name: "screenshot.png" }]);
    expect(new Uint8Array(await draft.images[0]!.file.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
  } finally {
    store.clearDraftThread(draftId);
    stashStore.takeEntry(entry.id);
  }
});

it.each(["empty", "reattach", "switched"] as const)(
  "restores a verified stash only in the environment that requested it (%s)",
  async (scenario) => {
    const switchEnvironment = scenario === "switched";
    const firstEnvironment = EnvironmentId.make("stash-environment-a");
    const secondEnvironment = EnvironmentId.make("stash-environment-b");
    const draftId = DraftId.make(`stash-restore-${scenario}`);
    const threadId = ThreadId.make(draftId);
    const projectId = ProjectId.make("stash-project");
    const store = useComposerDraftStore.getState();
    const stashStore = usePromptStashStore.getState();
    const input = stashInput(firstEnvironment, draftId);
    const entry: PromptStashEntry = {
      id: `stash-entry-${scenario}`,
      createdAt: "2026-11-16T00:00:00.000Z",
      prompt: "Saved prompt",
      attachments: [],
      droppedImageNames: [],
      files: [
        {
          id: "stashed-file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
          attachmentId: "stashed-upload",
          environmentId: firstEnvironment,
        },
        {
          id: "edited-file",
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: 5,
          attachmentId: "edited-upload",
          environmentId: firstEnvironment,
        },
      ],
    };
    const verified = deferred<PersistedAttachmentVerification>();
    vi.mocked(verifyStashedAttachmentUpload).mockImplementationOnce(() => verified.promise);
    let actions!: StashActions;
    const ready = (value: StashActions) => {
      actions = value;
    };
    try {
      store.setProjectDraftThreadId(scopeProjectRef(firstEnvironment, projectId), draftId);
      store.setPrompt(draftId, input.promptRef.current);
      if (scenario === "reattach") {
        store.addFiles(draftId, [
          {
            type: "file",
            id: "stashed-file",
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
            file: null,
          },
        ]);
      }
      stashStore.stashEntry(entry);
      await using screen = await render(<Probe input={input} ready={ready} />);
      let restoring!: Promise<void>;
      await act(async () => {
        restoring = actions.restoreStashEntryStable(entry);
      });

      const environmentId = switchEnvironment ? secondEnvironment : firstEnvironment;
      await act(async () => {
        store.setDraftThreadContext(draftId, {
          projectRef: scopeProjectRef(environmentId, projectId),
        });
      });
      await screen.rerender(
        <Probe
          input={{
            ...input,
            environmentId,
            routeThreadRef: scopeThreadRef(environmentId, threadId),
          }}
          ready={ready}
        />,
      );
      await act(async () => {
        verified.resolve({ status: "verified" });
        await restoring;
      });

      const retainedEntry = usePromptStashStore
        .getState()
        .entries.find(({ id }) => id === entry.id);
      const draft = store.getComposerDraft(draftId)!;
      if (switchEnvironment) {
        expect(retainedEntry).toEqual(entry);
        expect(draft.prompt).toBe("Keep this draft");
        expect(draft.files).toEqual([]);
      } else {
        expect(retainedEntry).toBeUndefined();
        expect(draft.prompt).toContain("Saved prompt");
        expect(draft.files).toMatchObject([
          {
            id: "stashed-file",
            uploadedAttachmentId: "stashed-upload",
            uploadEnvironmentId: firstEnvironment,
          },
          { id: "edited-file", uploadedAttachmentId: "edited-upload" },
        ]);
      }
    } finally {
      store.clearDraftThread(draftId);
      stashStore.takeEntry(entry.id);
    }
  },
);

function Harness({ input }: { input: StashInput }) {
  useComposerStash(input);
  return null;
}

function queuedEditInput(
  target: ReturnType<typeof DraftId.make>,
  promptRef: { current: string },
  editingQueuedMessage?: StashInput["editingQueuedMessage"],
): StashInput {
  const environmentId = EnvironmentId.make("stash-env");
  return {
    environmentId,
    linkedEnvironments: new Map(),
    composerDraftTarget: target,
    promptRef,
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-queued-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    pendingThreadImportsRef: { current: new Map() },
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
    ...(editingQueuedMessage ? { editingQueuedMessage } : {}),
  };
}

function pressStashShortcut() {
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
  );
}

it("moves an edited queued message to the stash and ends the edit", async () => {
  const target = DraftId.make("stash-queued-edit");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up, edited" };
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    move.clearComposer();
    return true;
  });
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Queued follow-up, edited",
    ]);
  });
  await vi.waitFor(() => expect(promptRef.current).toBe(""));
  expect(onMovedToStash).toHaveBeenCalledTimes(1);
});

it("withdraws the provisional stash entry if the edit stays queued", async () => {
  const target = DraftId.make("stash-refused-edit");
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Keep queued" };
  const onMovedToStash = vi.fn(async () => false);
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
    />,
  );
  await act(pressStashShortcut);
  await vi.waitFor(() => expect(onMovedToStash).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(usePromptStashStore.getState().entries).toEqual([]));
  expect(promptRef.current).toBe("Keep queued");
});

it("restores a stashed code fragment with its first-line indentation", async () => {
  const target = DraftId.make("stash-leading-indent");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const original = '    if ready:\n        print("go")';
  const promptRef = { current: original };
  await using _screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([original]);
  });
  expect(promptRef.current).toBe("");

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe(original);
});

function RestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => void restoreStashEntryStable(stashQueue[0]!)}>
      Restore
    </button>
  );
}

it("keeps a stashed prompt in the stash until its images finish saving", async () => {
  const target = DraftId.make("stash-restore-while-saving");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const [screenshot] = hydrateImagesFromPersisted([
    {
      id: "stashed-screenshot",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  ]);
  const read = FileReader.prototype.readAsDataURL;
  const held = Promise.withResolvers<() => void>();
  FileReader.prototype.readAsDataURL = function (blob) {
    FileReader.prototype.readAsDataURL = read;
    held.resolve(() => read.call(this, blob));
  };
  using _reader = {
    [Symbol.dispose]: () => {
      FileReader.prototype.readAsDataURL = read;
    },
  };
  const promptRef = { current: "Look at this screenshot" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(target, promptRef)} />
    </ToastProvider>,
  );

  // The draft can change before a React render publishes the attachment.
  useComposerDraftStore.getState().addImages(target, [screenshot!]);
  await act(pressStashShortcut);
  const finishReading = await held.promise;
  expect(promptRef.current).toBe("");

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Look at this screenshot",
  ]);
  expect(promptRef.current).toBe("");
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("이미지 저장이 끝난 후 이 프롬프트를 복원하세요.");
  });

  finishReading();
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries[0]?.attachments.map((image) => image.id)).toEqual(
      ["stashed-screenshot"],
    );
  });
  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe("Look at this screenshot");
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.images.map((image) => image.id),
  ).toEqual(["stashed-screenshot"]);
});

it("keeps a stashed thread mention from an unlinked environment in the stash", async () => {
  const target = DraftId.make("stash-restore-foreign-thread");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const foreignThread = {
    version: 1 as const,
    kind: "thread" as const,
    contextId: toKindScopedComposerContextId("thread", "foreign"),
    label: "Foreign thread",
    title: "Foreign thread",
    environmentId: EnvironmentId.make("other-env"),
    threadId: ThreadId.make("foreign-thread"),
  };
  useComposerDraftStore.getState().setThreadContexts(target, [foreignThread]);
  const promptRef = { current: "Compare with the other thread" };
  const importContextRecords = vi.fn(() => new Map());
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),

          importContextRecords,
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => expect(promptRef.current).toBe(""));

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "임시 저장한 스레드 언급이 다른 환경에 속해 있습니다",
    );
  });
  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Compare with the other thread",
  ]);
  expect(promptRef.current).toBe("");
  expect(importContextRecords).not.toHaveBeenCalled();
});

it("leaves the composer draft alone on Mod+S while a file editor outside the composer has focus", async () => {
  const target = DraftId.make("stash-outside-editor");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Draft in composer" };
  await using screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);
  // The file editor is a contenteditable inside a shadow root, so its key events target the host.
  const host = document.createElement("diffs-container");
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  host.attachShadow({ mode: "open" }).append(editor);
  screen.container.append(host);
  editor.focus();

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", {
    key: "s",
    ...mod,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  await act(() => {
    editor.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);

  promptRef.current = "Draft stashed from the composer";
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft stashed from the composer",
    ]);
  });
});

function DeleteHarness({ input }: { input: StashInput }) {
  const { deleteStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => deleteStashEntryStable(stashQueue[0]!)}>
      Delete
    </button>
  );
}

it("deletes a stashed voice recording's saved bytes with its stash entry", async () => {
  const target = DraftId.make("stash-delete-recording");
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const recording = new File([new Uint8Array([1, 2, 3, 4])], "recording-59964.wav", {
    type: "audio/wav",
  });
  const saved = { name: recording.name, sizeBytes: recording.size };
  saveVoiceRecording(recording);
  await vi.waitFor(async () => expect(await readVoiceRecording(saved)).not.toBeNull());
  usePromptStashStore.getState().stashEntry({
    id: "stash-recording",
    createdAt: "2026-12-19T00:00:00.000Z",
    prompt: "Listen to this",
    attachments: [],
    droppedImageNames: [],
    files: [
      {
        id: "recording",
        name: recording.name,
        mimeType: recording.type,
        sizeBytes: recording.size,
        attachmentId: "pending-recording-wav",
        environmentId: EnvironmentId.make("stash-env"),
      },
    ],
  });
  const promptRef = { current: "" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <DeleteHarness input={queuedEditInput(target, promptRef)} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  await vi.waitFor(async () => expect(await readVoiceRecording(saved)).toBeNull());
});

it("keeps a recording another tab's saved draft names", async () => {
  using _drafts = {
    [Symbol.dispose]: () => removeLocalStorageItem(COMPOSER_DRAFT_STORAGE_KEY),
  };
  const recording = new File([new Uint8Array([1, 2, 3, 4])], "recording-62086.wav", {
    type: "audio/wav",
  });
  const saved = { name: recording.name, sizeBytes: recording.size };
  const savedAt = Date.parse("2026-12-19T00:00:00.000Z");
  using clock = vi.spyOn(Date, "now").mockReturnValue(savedAt);
  const stale = new File([new Uint8Array([9])], "recording-62085.wav", { type: "audio/wav" });
  saveVoiceRecording(recording);
  saveVoiceRecording(stale);
  await vi.waitFor(async () => {
    expect(await readVoiceRecording(saved)).not.toBeNull();
    expect(await readVoiceRecording({ name: stale.name, sizeBytes: 1 })).not.toBeNull();
  });
  // Another tab saves its draft naming the recording; this tab's store never loads it.
  localStorage.setItem(
    COMPOSER_DRAFT_STORAGE_KEY,
    JSON.stringify({
      state: {
        draftsByThreadKey: {
          "other-tab-thread": {
            prompt: "",
            attachments: [],
            files: [
              { id: "recording", name: recording.name, mimeType: recording.type, sizeBytes: 4 },
            ],
          },
        },
        draftThreadsByThreadKey: {},
        logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      },
      version: 9,
    }),
  );
  expect(
    Object.values(useComposerDraftStore.getState().draftsByThreadKey).some((draft) =>
      draft.files.some((file) => file.name === recording.name),
    ),
  ).toBe(false);

  clock.mockReturnValue(savedAt + 2 * 60 * 60 * 1000);
  const next = new File([new Uint8Array([5])], "recording-62087.wav", { type: "audio/wav" });
  saveVoiceRecording(next);
  // The unreferenced recording going away shows the prune ran.
  await vi.waitFor(async () =>
    expect(await readVoiceRecording({ name: stale.name, sizeBytes: 1 })).toBeNull(),
  );
  expect(await readVoiceRecording(saved)).not.toBeNull();
});

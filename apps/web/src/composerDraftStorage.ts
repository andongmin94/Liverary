import type { ComposerDraftStoreState, ComposerThreadDraftState } from "./composerDraftStore";
import {
  EnvironmentContextRecord,
  EnvironmentId,
  ModelSelection,
  PastedTextAttachmentSource,
  PreviewAnnotationPayloadSchema,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  ProviderOptionSelections,
  ResponseContextRecord,
  RuntimeMode,
  SnapShotSource,
  ThreadContextRecord,
  ThreadGroup,
  ThreadId,
} from "@liverary/contracts";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type { PersistStorage, StorageValue } from "zustand/middleware";

import { createComposerDraftImageStorage } from "./lib/composerDraftImageStorage";
import { createDeferredStorage, createMemoryStorage, mergeTabRecord } from "./lib/storage";
import { ReviewCommentContextSchema } from "./reviewCommentContext";

export const COMPOSER_DRAFT_STORAGE_KEY = "liverary:composer-drafts:v1";
const COMPOSER_DRAFT_STORAGE_VERSION = 9;
const DraftThreadEnvModeSchema = Schema.Literals(["local", "worktree"]);
export type DraftThreadEnvMode = typeof DraftThreadEnvModeSchema.Type;

const COMPOSER_PERSIST_DEBOUNCE_MS = 300;

export const PersistedComposerImageAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  source: Schema.optional(SnapShotSource),
  dataUrl: Schema.String,
});
export type PersistedComposerImageAttachment = typeof PersistedComposerImageAttachment.Type;

export const PersistedComposerFileAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  attachmentId: Schema.String,
  environmentId: EnvironmentId,
  source: Schema.optional(PastedTextAttachmentSource),
});
export type PersistedComposerFileAttachment = typeof PersistedComposerFileAttachment.Type;

/** File handles cannot serialize; metadata-only markers hydrate as needs-reattach rows. */
export const PersistedComposerDraftFileAttachment = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  attachmentId: Schema.optionalKey(Schema.String),
  environmentId: Schema.optionalKey(EnvironmentId),
  source: Schema.optional(PastedTextAttachmentSource),
});
export type PersistedComposerDraftFileAttachment = typeof PersistedComposerDraftFileAttachment.Type;

const PersistedTerminalContextDraft = Schema.Struct({
  id: Schema.String,
  threadId: ThreadId,
  createdAt: Schema.String,
  terminalId: Schema.String,
  terminalLabel: Schema.String,
  lineStart: Schema.Number,
  lineEnd: Schema.Number,
  text: Schema.optionalKey(Schema.String),
});
export type PersistedTerminalContextDraft = typeof PersistedTerminalContextDraft.Type;

const PersistedComposerThreadDraftState = Schema.Struct({
  prompt: Schema.String,
  attachments: Schema.Array(PersistedComposerImageAttachment),
  files: Schema.optionalKey(Schema.Array(PersistedComposerDraftFileAttachment)),
  terminalContexts: Schema.optionalKey(Schema.Array(PersistedTerminalContextDraft)),
  previewAnnotations: Schema.optionalKey(Schema.Array(PreviewAnnotationPayloadSchema)),
  reviewComments: Schema.optionalKey(Schema.Array(ReviewCommentContextSchema)),
  threadContexts: Schema.optionalKey(Schema.Array(ThreadContextRecord)),
  environmentContexts: Schema.optionalKey(Schema.Array(EnvironmentContextRecord)),
  replyTo: Schema.optionalKey(ResponseContextRecord),
  modelSelectionByProvider: Schema.optionalKey(Schema.Record(ProviderInstanceId, ModelSelection)),
  activeProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
  modelSelectionExplicit: Schema.optionalKey(Schema.Boolean),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
});
export type PersistedComposerThreadDraftState = typeof PersistedComposerThreadDraftState.Type;

const PersistedDraftThreadState = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.String,
  projectId: ProjectId,
  logicalProjectKey: Schema.optionalKey(Schema.String),
  environmentSelection: Schema.optionalKey(Schema.Literals(["auto", "manual"])),
  loadBalancedEnvironmentId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Schema.String,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  envMode: DraftThreadEnvModeSchema,
  startFromOrigin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  workspaceExplicit: Schema.optionalKey(Schema.Boolean),
  group: Schema.optionalKey(ThreadGroup),
  checkoutPullRequest: Schema.optionalKey(
    Schema.Struct({ url: Schema.String, branch: Schema.String }),
  ),
  worktreeRepositories: Schema.optionalKey(Schema.Array(Schema.String)),
  promotedTo: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        environmentId: Schema.String,
        threadId: Schema.String,
      }),
    ),
  ),
});
export type PersistedDraftThreadState = typeof PersistedDraftThreadState.Type;

const PersistedComposerDraftStoreState = Schema.Struct({
  draftsByThreadKey: Schema.Record(Schema.String, PersistedComposerThreadDraftState),
  draftThreadsByThreadKey: Schema.Record(Schema.String, PersistedDraftThreadState),
  logicalProjectDraftThreadKeyByLogicalProjectKey: Schema.Record(Schema.String, Schema.String),
  stickyModelSelectionByProvider: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, ModelSelection),
  ),
  stickyOptionsByModelByProvider: Schema.optionalKey(
    Schema.Record(ProviderInstanceId, Schema.Record(Schema.String, ProviderOptionSelections)),
  ),
  stickyActiveProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
});
export type PersistedComposerDraftStoreState = typeof PersistedComposerDraftStoreState.Type;

interface ComposerDraftWrite {
  readonly text: string;
  /** This tab's own state as of the write; entries it still matches were not edited here. */
  readonly local: PersistedComposerDraftStoreState;
  readonly merged: PersistedComposerDraftStoreState;
  readonly images: ReadonlyMap<string, string>;
  readonly cleared: ReadonlySet<string>;
}

// Text edits and completion of an existing file upload can be saved in either
// order. A send or clear starts a new message, which must not inherit attachments.
function mergeDraftContent(
  draft: PersistedComposerThreadDraftState,
  previous: PersistedComposerThreadDraftState,
  saved: PersistedComposerThreadDraftState | undefined,
  clearedHere: boolean,
): PersistedComposerThreadDraftState | undefined {
  if (
    !persistedComposerDraftHasUserContent(previous) ||
    !persistedComposerDraftHasUserContent(draft)
  )
    return draft;
  const { files, ...rest } = draft;
  // An upload can finish after a different tab edited or sent this draft.
  // Apply just the changed file references to entries that are still present.
  if (!clearedHere && files && previous.files && !Equal.equals(files, previous.files)) {
    const { files: before, ...previousContent } = previous;
    if (
      files.length === before.length &&
      files.every((file, i) => file.id === before[i]?.id) &&
      Equal.equals(rest, previousContent)
    ) {
      if (!saved?.files) return saved;
      const updates = new Map(
        files.filter((file, i) => !Equal.equals(file, before[i])).map((file) => [file.id, file]),
      );
      return { ...saved, files: saved.files.map((file) => updates.get(file.id) ?? file) };
    }
  }
  const attachments =
    (draft.attachments.length > 0 || !clearedHere) &&
    Equal.equals(draft.attachments, previous.attachments)
      ? (saved?.attachments ?? [])
      : draft.attachments;
  const mergedFiles =
    (files?.length || !clearedHere) && Equal.equals(files, previous.files) ? saved?.files : files;
  return { ...rest, attachments, ...(mergedFiles ? { files: mergedFiles } : {}) };
}

/** Writes only what this tab changed since its last write over what other tabs saved since. */
function mergeComposerDraftStates(
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  cleared: ReadonlySet<string>,
): PersistedComposerDraftStoreState {
  // A provider can first appear in two tabs with different models. Merge at the
  // model key even when neither tab had an entry for this provider at load.
  const options = { ...stored.stickyOptionsByModelByProvider };
  const providers = new Set([
    ...Object.keys(local.stickyOptionsByModelByProvider ?? {}),
    ...Object.keys(baseline.stickyOptionsByModelByProvider ?? {}),
  ]);
  for (const key of providers) {
    const id = ProviderInstanceId.make(key);
    const models = mergeTabRecord(
      options[id],
      local.stickyOptionsByModelByProvider?.[id] ?? {},
      baseline.stickyOptionsByModelByProvider?.[id] ?? {},
    );
    if (Object.keys(models).length === 0) delete options[id];
    else options[id] = models;
  }
  const active =
    local.stickyActiveProvider === baseline.stickyActiveProvider
      ? stored.stickyActiveProvider
      : local.stickyActiveProvider;
  return {
    draftsByThreadKey: mergeTabRecord(
      stored.draftsByThreadKey,
      local.draftsByThreadKey,
      baseline.draftsByThreadKey,
      (draft, previous, saved, key) => mergeDraftContent(draft, previous, saved, cleared.has(key)),
    ),
    draftThreadsByThreadKey: mergeTabRecord(
      stored.draftThreadsByThreadKey,
      local.draftThreadsByThreadKey,
      baseline.draftThreadsByThreadKey,
    ),
    logicalProjectDraftThreadKeyByLogicalProjectKey: mergeTabRecord(
      stored.logicalProjectDraftThreadKeyByLogicalProjectKey,
      local.logicalProjectDraftThreadKeyByLogicalProjectKey,
      baseline.logicalProjectDraftThreadKeyByLogicalProjectKey,
    ),
    stickyModelSelectionByProvider: mergeTabRecord(
      stored.stickyModelSelectionByProvider,
      local.stickyModelSelectionByProvider ?? {},
      baseline.stickyModelSelectionByProvider ?? {},
    ),
    stickyOptionsByModelByProvider: options,
    ...(active !== undefined ? { stickyActiveProvider: active } : {}),
  };
}

export function persistedComposerDraftHasUserContent(
  draft: PersistedComposerThreadDraftState,
): boolean {
  return (
    draft.prompt.trim().length > 0 ||
    draft.attachments.length > 0 ||
    (draft.files?.length ?? 0) > 0 ||
    (draft.terminalContexts?.length ?? 0) > 0 ||
    (draft.previewAnnotations?.length ?? 0) > 0 ||
    (draft.reviewComments?.length ?? 0) > 0 ||
    (draft.threadContexts?.length ?? 0) > 0 ||
    (draft.environmentContexts?.length ?? 0) > 0 ||
    draft.replyTo !== undefined
  );
}
/** Keep the captured store intact until the debounced write actually needs its snapshot. */
export function createComposerDraftStorage(
  partializeComposerDraftStoreState: (
    state: ComposerDraftStoreState,
    baseline?: PersistedComposerDraftStoreState | null,
    stored?: PersistedComposerDraftStoreState | null,
  ) => PersistedComposerDraftStoreState,
  composerDraftHasUserContent: (draft: ComposerThreadDraftState | undefined) => boolean,
  confirmWrittenAttachments: (written: PersistedComposerDraftStoreState) => void,
  setSaveFailed: (failed: boolean) => void,
  dropUnsavedAttachments: () => void,
) {
  type ComposerPersistState =
    | { capturedState: ComposerDraftStoreState }
    | PersistedComposerDraftStoreState;

  // Only non-browser callers use volatile storage. A blocked localStorage
  // getter must fail the pending write and be tried again when access returns.
  const memory = typeof window === "undefined" ? createMemoryStorage() : undefined;
  const getStorage = () => memory ?? localStorage;

  let composerDraftLoadedState: PersistedComposerDraftStoreState | null = null;
  let composerDraftLastWrite: ComposerDraftWrite | null = null;
  let composerDraftPendingWrite: ComposerDraftWrite | null = null;
  // Drafts sent or cleared here since the last save. What is typed next is a new message,
  // so it must not take over attachments another tab saved for the old one. A draft restored
  // unchanged (undo, failed send) equals the last save and is skipped like any unedited draft.
  const composerDraftClearedKeys = new Set<string>();

  const composerDraftImages = createComposerDraftImageStorage(getStorage);
  function readStoredComposerDraftState(): PersistedComposerDraftStoreState | null {
    const text = getStorage().getItem(COMPOSER_DRAFT_STORAGE_KEY);
    if (typeof text === "string" && text === composerDraftLastWrite?.text) {
      return composerDraftLastWrite.merged;
    }
    let parsed: StorageValue<PersistedComposerDraftStoreState> | null = null;
    try {
      if (typeof text === "string") parsed = JSON.parse(text);
    } catch {}
    composerDraftImages.restore(parsed);
    return parsed?.version === COMPOSER_DRAFT_STORAGE_VERSION ? parsed.state : null;
  }

  function readPersistedAttachmentsFromStorage(
    threadKey: string,
  ): ReadonlyArray<PersistedComposerImageAttachment> {
    if (threadKey.length === 0) {
      return [];
    }
    try {
      return readStoredComposerDraftState()?.draftsByThreadKey[threadKey]?.attachments ?? [];
    } catch {
      return [];
    }
  }

  function serializeComposerDraftState(value: StorageValue<ComposerPersistState>): string | null {
    if (!("capturedState" in value.state)) {
      return JSON.stringify({ state: value.state, version: value.version });
    }
    const baseline = composerDraftLastWrite?.local ?? composerDraftLoadedState;
    let stored;
    try {
      stored = baseline ? readStoredComposerDraftState() : null;
    } catch {
      // A failed read can hide drafts saved by other tabs. Retry the merge on the next flush.
      setSaveFailed(true);
      return null;
    }
    const local = partializeComposerDraftStoreState(value.state.capturedState, baseline, stored);
    const { draftsByThreadKey, sendingDraftsByThreadKey } = value.state.capturedState;
    // While only the uploading message is saved, its clear stays pending for what replaces it.
    const cleared = new Set(
      [...composerDraftClearedKeys].filter(
        (key) =>
          sendingDraftsByThreadKey[key] === undefined ||
          composerDraftHasUserContent(draftsByThreadKey[key]),
      ),
    );
    const merged =
      stored && baseline ? mergeComposerDraftStates(stored, local, baseline, cleared) : local;
    const { state, images } = composerDraftImages.extract(merged);
    const text = JSON.stringify({ state, version: value.version });
    composerDraftPendingWrite = { text, local, merged, images, cleared };
    return text;
  }

  const composerDebouncedStorage = createDeferredStorage<StorageValue<ComposerPersistState>>(
    {
      getItem: (name) => {
        try {
          return getStorage().getItem(name);
        } catch {
          return null;
        }
      },
      setItem: (name, text) => {
        try {
          if (composerDraftPendingWrite?.text !== text) {
            getStorage().setItem(name, text);
          } else {
            composerDraftImages.write(name, text, composerDraftPendingWrite.images);
            composerDraftLastWrite = composerDraftPendingWrite;
            for (const key of composerDraftPendingWrite.cleared)
              composerDraftClearedKeys.delete(key);
            confirmWrittenAttachments(composerDraftLastWrite.merged);
          }
          if (typeof window !== "undefined") {
            void window.desktopBridge?.flushLocalStorage?.().catch(() => undefined);
          }
        } catch {
          setSaveFailed(true);
          dropUnsavedAttachments();
          return false;
        }
        setSaveFailed(false);
        return true;
      },
      removeItem: (name) => {
        try {
          getStorage().removeItem(name);
          composerDraftImages.clear();
        } catch {
          // Ignore storage removal errors.
        }
        composerDraftLoadedState = null;
        composerDraftLastWrite = null;
        composerDraftClearedKeys.clear();
        setSaveFailed(false);
      },
    },
    serializeComposerDraftState,
    COMPOSER_PERSIST_DEBOUNCE_MS,
  );

  const composerPersistStorage: PersistStorage<ComposerPersistState> = {
    getItem: (name) => {
      const raw = composerDebouncedStorage.getItem(name);
      if (typeof raw !== "string") {
        return null;
      }
      const parsed = JSON.parse(raw) as StorageValue<PersistedComposerDraftStoreState>;
      composerDraftImages.restore(parsed);
      try {
        composerDraftImages.removeUnused();
      } catch {
        // Unused pictures only take space; the next load tries again.
      }
      return parsed;
    },
    setItem: (name, value) => composerDebouncedStorage.setItem(name, value),
    removeItem: (name) => composerDebouncedStorage.removeItem(name),
  };

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", (event) => {
      if (composerDebouncedStorage.flush() !== "saved") event.preventDefault();
    });
  }

  return {
    markCleared: (key: string) => composerDraftClearedKeys.add(key),
    options: {
      name: COMPOSER_DRAFT_STORAGE_KEY,
      version: COMPOSER_DRAFT_STORAGE_VERSION,
      storage: composerPersistStorage,
      partialize: (state: ComposerDraftStoreState): ComposerPersistState => ({
        capturedState: state,
      }),
    },
    captureBaseline(state: ComposerDraftStoreState) {
      composerDraftLoadedState = partializeComposerDraftStoreState(state);
    },
    readStoredComposerDraftState,
    readPersistedAttachmentsFromStorage,
    flush: composerDebouncedStorage.flush,
  };
}

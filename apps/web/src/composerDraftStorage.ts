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

import { getLocalStorageItem } from "./hooks/useLocalStorage";
import { createDeferredStorage, createMemoryStorage } from "./lib/storage";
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

const PersistedComposerDraftStoreStorage = Schema.Struct({
  version: Schema.Number,
  state: PersistedComposerDraftStoreState,
});

interface ComposerDraftWrite {
  readonly text: string;
  /** This tab's own state as of the write; entries it still matches were not edited here. */
  readonly local: PersistedComposerDraftStoreState;
  readonly merged: PersistedComposerDraftStoreState;
  readonly cleared: ReadonlySet<string>;
}
function mergeDraftRecord<V>(
  stored: Readonly<Record<string, V>> | undefined,
  local: Readonly<Record<string, V>>,
  baseline: Readonly<Record<string, V>>,
  mergeChanged?: (value: V, previous: V, stored: V | undefined, key: string) => V,
): Record<string, V> {
  const merged = { ...stored };
  for (const key of new Set([...Object.keys(local), ...Object.keys(baseline)])) {
    if (Equal.equals(local[key], baseline[key])) continue;
    const value = local[key];
    if (value === undefined) delete merged[key];
    else if (mergeChanged && baseline[key] !== undefined)
      merged[key] = mergeChanged(value, baseline[key], stored?.[key], key);
    else merged[key] = value;
  }
  return merged;
}

/** Writes only what this tab changed since its last write over what other tabs saved since. */
function mergeComposerDraftStates(
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  cleared: ReadonlySet<string>,
): PersistedComposerDraftStoreState {
  const pick = <K extends keyof PersistedComposerDraftStoreState>(key: K) => {
    const value = Equal.equals(local[key], baseline[key]) ? stored[key] : local[key];
    return value === undefined ? {} : { [key]: value };
  };
  return {
    draftsByThreadKey: mergeDraftRecord(
      stored.draftsByThreadKey,
      local.draftsByThreadKey,
      baseline.draftsByThreadKey,
      // An edit that leaves this tab's images alone keeps the ones another tab added, replaced or
      // removed. A message typed after a send has no images of its own and must not gain any.
      (draft, previous, saved, key) =>
        (draft.attachments.length > 0 || !cleared.has(key)) &&
        persistedComposerDraftHasUserContent(previous) &&
        persistedComposerDraftHasUserContent(draft) &&
        Equal.equals(draft.attachments, previous.attachments)
          ? { ...draft, attachments: saved?.attachments ?? [] }
          : draft,
    ),
    draftThreadsByThreadKey: mergeDraftRecord(
      stored.draftThreadsByThreadKey,
      local.draftThreadsByThreadKey,
      baseline.draftThreadsByThreadKey,
    ),
    logicalProjectDraftThreadKeyByLogicalProjectKey: mergeDraftRecord(
      stored.logicalProjectDraftThreadKeyByLogicalProjectKey,
      local.logicalProjectDraftThreadKeyByLogicalProjectKey,
      baseline.logicalProjectDraftThreadKeyByLogicalProjectKey,
    ),
    ...pick("stickyModelSelectionByProvider"),
    ...pick("stickyOptionsByModelByProvider"),
    ...pick("stickyActiveProvider"),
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
export function readPersistedAttachmentsFromStorage(
  threadKey: string,
): ReadonlyArray<PersistedComposerImageAttachment> {
  if (threadKey.length === 0) {
    return [];
  }
  try {
    const persisted = getLocalStorageItem(
      COMPOSER_DRAFT_STORAGE_KEY,
      PersistedComposerDraftStoreStorage,
    );
    if (!persisted || persisted.version !== COMPOSER_DRAFT_STORAGE_VERSION) {
      return [];
    }
    return persisted.state.draftsByThreadKey[threadKey]?.attachments ?? [];
  } catch {
    return [];
  }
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

  const composerDraftBaseStorage =
    typeof localStorage !== "undefined" ? localStorage : createMemoryStorage();

  let composerDraftLoadedState: PersistedComposerDraftStoreState | null = null;
  let composerDraftLastWrite: ComposerDraftWrite | null = null;
  let composerDraftPendingWrite: ComposerDraftWrite | null = null;
  // Drafts sent or cleared here since the last save. What is typed next is a new message,
  // so it must not take over images another tab saved for the old one. A draft restored
  // unchanged (undo, failed send) equals the last save and is skipped like any unedited draft.
  const composerDraftClearedKeys = new Set<string>();

  function readStoredComposerDraftState(): PersistedComposerDraftStoreState | null {
    const text = composerDraftBaseStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
    if (typeof text !== "string") return null;
    if (text === composerDraftLastWrite?.text) return composerDraftLastWrite.merged;
    try {
      const parsed = JSON.parse(text) as StorageValue<PersistedComposerDraftStoreState>;
      return parsed.version === COMPOSER_DRAFT_STORAGE_VERSION ? parsed.state : null;
    } catch {
      return null;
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
    const text = JSON.stringify({ state: merged, version: value.version });
    composerDraftPendingWrite = { text, local, merged, cleared };
    return text;
  }

  const composerDebouncedStorage = createDeferredStorage<StorageValue<ComposerPersistState>>(
    {
      getItem: (name) => {
        try {
          return composerDraftBaseStorage.getItem(name);
        } catch {
          return null;
        }
      },
      setItem: (name, text) => {
        try {
          composerDraftBaseStorage.setItem(name, text);
        } catch {
          setSaveFailed(true);
          dropUnsavedAttachments();
          return false;
        }
        setSaveFailed(false);
        if (composerDraftPendingWrite?.text === text) {
          composerDraftLastWrite = composerDraftPendingWrite;
          for (const key of composerDraftPendingWrite.cleared) composerDraftClearedKeys.delete(key);
          confirmWrittenAttachments(composerDraftLastWrite.merged);
        }
        return true;
      },
      removeItem: (name) => {
        try {
          composerDraftBaseStorage.removeItem(name);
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
      return JSON.parse(raw) as StorageValue<ComposerPersistState>;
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
    flush: composerDebouncedStorage.flush,
  };
}

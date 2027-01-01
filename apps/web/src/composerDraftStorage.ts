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
import {
  collectComposerContextReferences,
  toKindScopedComposerContextId,
} from "@liverary/shared/composerContextReferences";
import {
  ensureInlineContextReferences,
  removeInlineContextReference,
} from "@liverary/client-runtime/composer-editor/inline-context-references";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import type { PersistStorage, StorageValue } from "zustand/middleware";

import { createComposerDraftImageStorage } from "./lib/composerDraftImageStorage";
import {
  createDeferredStorage,
  createMemoryStorage,
  mergeTabItems,
  mergeTabRecord,
} from "./lib/storage";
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

const isCurrentDraftState = Schema.is(PersistedComposerDraftStoreState);

function parseDraftStorage(text: string): StorageValue<PersistedComposerDraftStoreState> {
  const parsed = JSON.parse(text) as StorageValue<PersistedComposerDraftStoreState>;
  const version = parsed?.version ?? 0;
  if (
    !Number.isInteger(version) ||
    version < 0 ||
    version > COMPOSER_DRAFT_STORAGE_VERSION ||
    !parsed?.state ||
    typeof parsed.state !== "object" ||
    Array.isArray(parsed.state) ||
    (version === COMPOSER_DRAFT_STORAGE_VERSION && !isCurrentDraftState(parsed.state))
  ) {
    throw new Error("Unsupported composer draft storage");
  }
  return parsed;
}

export type DraftSaveStatus = boolean | ReadonlyMap<string, string>;

interface ComposerDraftWrite {
  readonly conflicts: ReadonlyMap<string, string>;
  readonly text: string;
  /** This tab's own state as of the write; entries it still matches were not edited here. */
  readonly local: PersistedComposerDraftStoreState;
  readonly merged: PersistedComposerDraftStoreState;
  readonly images: ReadonlyMap<string, string>;
  readonly cleared: ReadonlySet<string>;
}

const emptyDraft: PersistedComposerThreadDraftState = { prompt: "", attachments: [] };

const contextKinds = {
  terminalContexts: "terminal",
  previewAnnotations: "preview-annotation",
  reviewComments: "review-comment",
  threadContexts: "thread",
  environmentContexts: "environment",
} as const;

// Compare the text around chips without folding whitespace in the rest of the draft.
function draftBody(prompt: string, baseline?: string) {
  let cursor = 0;
  let body = "";
  for (const { start, end } of collectComposerContextReferences(prompt)) {
    body += prompt.slice(cursor, start);
    // Inside a word the editor adds a separator on both sides. Keep an existing space.
    if (
      baseline !== undefined &&
      start > cursor &&
      body.endsWith(" ") &&
      baseline[body.length - 1] !== " "
    )
      body = body.slice(0, -1);
    cursor = prompt[end] === " " ? end + 1 : end;
  }
  return (body + prompt.slice(cursor)).trimEnd();
}

// Match lines directly when their positions are stable. For insertions and removals,
// splice only disjoint changed regions, keeping both tabs' original whitespace.
function mergePromptLines(previous: string, local: string, saved: string) {
  const before = previous.split("\n");
  const here = local.split("\n");
  const other = saved.split("\n");
  if (here.length === before.length && other.length === before.length) {
    for (let i = 0; i < before.length; i++) {
      if (here[i] === before[i]) here[i] = other[i]!;
      else if (other[i] !== before[i] && other[i] !== here[i]) return null;
    }
    return here.join("\n");
  }
  const change = (lines: string[]) => {
    let start = 0;
    while (start < before.length && before[start] === lines[start]) start++;
    let end = before.length;
    let next = lines.length;
    while (end > start && next > start && before[end - 1] === lines[next - 1]) {
      end--;
      next--;
    }
    return { start, end, lines: lines.slice(start, next) };
  };
  const a = change(here);
  const b = change(other);
  const [first, last] = a.start < b.start ? [a, b] : [b, a];
  if (first.start === last.start || first.end > last.start) return null;
  return [
    ...before.slice(0, first.start),
    ...first.lines,
    ...before.slice(first.end, last.start),
    ...last.lines,
    ...before.slice(last.end),
  ].join("\n");
}

function mergeDraftContexts(
  local: PersistedComposerThreadDraftState,
  previous: PersistedComposerThreadDraftState,
  saved: PersistedComposerThreadDraftState,
  fields: Record<string, unknown>,
  files: readonly PersistedComposerDraftFileAttachment[],
  attachments: readonly PersistedComposerImageAttachment[],
) {
  type Field = keyof typeof contextKinds;
  type Item = NonNullable<PersistedComposerThreadDraftState[Field]>[number];
  const retained = new Set<string>();
  const removed = new Set<string>();
  for (const [kind, merged, before] of [
    ["file", files, previous.files ?? []],
    ["image", attachments, previous.attachments],
  ] as const) {
    for (const item of merged) retained.add(toKindScopedComposerContextId(kind, item.id));
    for (const item of before) {
      const id = toKindScopedComposerContextId(kind, item.id);
      if (!retained.has(id)) removed.add(id);
    }
  }
  for (const field of Object.keys(contextKinds) as Field[]) {
    if (!local[field] && !previous[field] && !saved[field]) continue;
    const id = (item: Item) =>
      "contextId" in item
        ? item.contextId
        : toKindScopedComposerContextId(contextKinds[field], item.id);
    const merged = mergeTabItems<Item>(saved[field], local[field], previous[field]);
    if (merged.length) fields[field] = merged;
    else delete fields[field];
    for (const item of merged) retained.add(id(item));
    for (const item of previous[field] ?? []) if (!retained.has(id(item))) removed.add(id(item));
  }
  // An insertion in one tab must not undo typing in the other. Only bring back links
  // that were present in a prompt and still have a record after both tabs' removals.
  let merged: string | null = null;
  let useSaved = local.prompt === previous.prompt;
  if (!useSaved && saved.prompt !== previous.prompt) {
    const baseline = draftBody(previous.prompt);
    const here = draftBody(local.prompt, baseline);
    const other = draftBody(saved.prompt, baseline);
    useSaved = here === baseline;
    if (!useSaved && other !== baseline && here !== other) {
      merged = mergePromptLines(previous.prompt, local.prompt, saved.prompt);
      if (merged === null) return null;
    }
  }
  let prompt = merged ?? (useSaved ? saved.prompt : local.prompt);
  // Image references can reach storage before the corresponding bytes finish encoding.
  if (retained.size === 0 && removed.size === 0) return prompt;
  for (const id of removed) prompt = removeInlineContextReference(prompt, id).prompt;
  const additions = collectComposerContextReferences(useSaved ? local.prompt : saved.prompt).filter(
    (ref) => retained.has(ref.contextId),
  );
  return ensureInlineContextReferences(prompt, additions);
}

function mergeDraftContent(
  draft: PersistedComposerThreadDraftState | undefined,
  previous: PersistedComposerThreadDraftState | undefined,
  saved: PersistedComposerThreadDraftState | undefined,
  clearedHere: boolean,
  hadConflict: boolean,
): PersistedComposerThreadDraftState | undefined | null {
  // A send starts a new message. It must not inherit the previous message's files.
  if (Equal.equals(saved, previous)) return draft;
  if (clearedHere) {
    // Only clear the message we sent. A new local follow-up still owns its own attachments.
    if (draft && persistedComposerDraftHasUserContent(draft)) {
      // Sending one edit doesn't resolve an outstanding conflict with the other tab.
      if (hadConflict && !Equal.equals(saved, draft)) return null;
      return draft;
    }
    if (
      saved &&
      persistedComposerDraftHasUserContent(saved) &&
      (saved.prompt !== (previous?.prompt ?? "") ||
        !Equal.equals(saved.attachments, previous?.attachments ?? []) ||
        !Equal.equals(
          saved.files?.map((item) => item.id),
          previous?.files?.map((item) => item.id),
        ) ||
        !Equal.equals(saved.terminalContexts, previous?.terminalContexts) ||
        !Equal.equals(saved.previewAnnotations, previous?.previewAnnotations) ||
        !Equal.equals(saved.reviewComments, previous?.reviewComments) ||
        !Equal.equals(saved.threadContexts, previous?.threadContexts) ||
        !Equal.equals(saved.environmentContexts, previous?.environmentContexts) ||
        !Equal.equals(saved.replyTo, previous?.replyTo))
    )
      return saved;
    return draft;
  }
  const local = draft ?? emptyDraft;
  const before = previous ?? emptyDraft;
  const other = saved ?? emptyDraft;
  const fields = mergeTabRecord<unknown>(other, local, before);
  const files = mergeTabItems(other.files, local.files, before.files);
  const attachments = mergeTabItems(other.attachments, local.attachments, before.attachments);
  const prompt = mergeDraftContexts(local, before, other, fields, files, attachments);
  if (prompt === null) return null;
  if (files.length === 0) delete fields.files;
  const merged = {
    ...fields,
    prompt,
    attachments,
    ...(files.length > 0 && { files }),
  };
  return Equal.equals(merged, emptyDraft) ? undefined : merged;
}

/** Writes only what this tab changed since its last write over what other tabs saved since. */
function mergeComposerDraftStates(
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  cleared: ReadonlySet<string>,
  conflicts: Map<string, string>,
  pending: ReadonlyMap<string, string> | undefined,
  override: { key: string; prompt: string } | undefined,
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
      (draft, previous, saved, key) => {
        const overwrite = override?.key === key && override.prompt === (saved?.prompt ?? "");
        const current = overwrite
          ? { ...(saved ?? emptyDraft), prompt: previous?.prompt ?? "" }
          : saved;
        const merged = mergeDraftContent(
          draft,
          previous,
          current,
          cleared.has(key),
          !overwrite && pending?.has(key) === true,
        );
        if (merged !== null) return merged;
        conflicts.set(key, saved?.prompt ?? "");
        return saved;
      },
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
  setSaveFailed: (failed: DraftSaveStatus) => void,
  dropUnsavedAttachments: () => void,
) {
  type ComposerPersistState =
    | { capturedState: ComposerDraftStoreState }
    | PersistedComposerDraftStoreState;

  // Only non-browser callers use volatile storage. A blocked localStorage
  // getter must fail the pending write and be tried again when access returns.
  const memory = typeof window === "undefined" ? createMemoryStorage() : undefined;
  const getStorage = () => memory ?? localStorage;

  let override: { key: string; prompt: string } | undefined;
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
    const parsed = typeof text === "string" ? parseDraftStorage(text) : null;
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
    const conflicts = new Map<string, string>();
    const merged =
      stored && baseline
        ? mergeComposerDraftStates(
            stored,
            local,
            baseline,
            cleared,
            conflicts,
            composerDraftLastWrite?.conflicts,
            override,
          )
        : local;
    // Other threads can still save. Keep the original baseline for each pending conflict.
    let written = local;
    if (conflicts.size && baseline) {
      const drafts = { ...local.draftsByThreadKey };
      for (const key of conflicts.keys()) {
        cleared.delete(key);
        const previous = baseline.draftsByThreadKey[key];
        if (previous) drafts[key] = previous;
        else delete drafts[key];
      }
      written = { ...local, draftsByThreadKey: drafts };
    }
    const { state, images } = composerDraftImages.extract(merged);
    const text = JSON.stringify({ state, version: value.version });
    composerDraftPendingWrite = { text, local: written, merged, images, cleared, conflicts };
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
        const conflicts = composerDraftLastWrite?.conflicts;
        if (conflicts?.size) {
          setSaveFailed(conflicts);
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
      const parsed = parseDraftStorage(raw);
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
    saveConflict(key: string, prompt: string) {
      override = { key, prompt };
      try {
        return composerDebouncedStorage.flush();
      } finally {
        override = undefined;
      }
    },
    flush: composerDebouncedStorage.flush,
  };
}

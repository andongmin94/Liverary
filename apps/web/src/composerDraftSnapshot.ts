import { scopedThreadKey, scopeThreadRef } from "@liverary/client-runtime/environment";
import type { ResponseContextRecord } from "@liverary/contracts/composerContext";
import type { PreviewAnnotationPayload } from "@liverary/contracts/ipc";
import type { ProviderOptionSelection } from "@liverary/contracts/model";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import type { ProviderInstanceId } from "@liverary/contracts/providerInstance";
import type * as Types from "effect/Types";
import type {
  ComposerDraftStoreState,
  ComposerThreadDraftState,
  DraftThreadState,
} from "./composerDraftStore";
import type {
  PersistedComposerDraftStoreState,
  PersistedComposerThreadDraftState,
} from "./composerDraftStorage";
import { readThreadPreviewState } from "./previewStateStore";

export function composerDraftHasNonPromptContent(draft: ComposerThreadDraftState): boolean {
  return (
    draft.images.length > 0 ||
    draft.files.length > 0 ||
    draft.persistedAttachments.length > 0 ||
    draft.terminalContexts.length > 0 ||
    draft.previewAnnotations.length > 0 ||
    draft.reviewComments.length > 0 ||
    draft.threadContexts.length > 0 ||
    draft.environmentContexts.length > 0 ||
    draft.replyTo !== null
  );
}

export function composerDraftHasUserContent(
  draft: ComposerThreadDraftState | null | undefined,
): boolean {
  if (!draft) {
    return false;
  }
  return /\S/.test(draft.prompt) || composerDraftHasNonPromptContent(draft);
}

function cloneModelSelection(selection: ModelSelection): Types.DeepMutable<ModelSelection> {
  return {
    ...selection,
    ...(selection.options ? { options: selection.options.map((option) => ({ ...option })) } : {}),
  } as Types.DeepMutable<ModelSelection>;
}

export function compactModelSelectionByProvider(
  selections: Partial<Record<ProviderInstanceId, ModelSelection>>,
): Types.DeepMutable<Record<ProviderInstanceId, ModelSelection>> {
  const entries: Array<[string, Types.DeepMutable<ModelSelection>]> = [];
  for (const [provider, selection] of Object.entries(selections)) {
    if (selection !== undefined) {
      entries.push([provider, cloneModelSelection(selection)]);
    }
  }
  return Object.fromEntries(entries) as Types.DeepMutable<
    Record<ProviderInstanceId, ModelSelection>
  >;
}

export function compactStickyOptionsByModel(
  optionsByModelByProvider: ComposerDraftStoreState["stickyOptionsByModelByProvider"],
): NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]> {
  const result: Record<string, Record<string, ReadonlyArray<ProviderOptionSelection>>> = {};
  for (const [instanceId, optionsByModel] of Object.entries(optionsByModelByProvider)) {
    for (const [modelSlug, options] of Object.entries(optionsByModel ?? {})) {
      if (options === undefined || options.length === 0) continue;
      result[instanceId] ??= {};
      result[instanceId][modelSlug] = options;
    }
  }
  return result as NonNullable<PersistedComposerDraftStoreState["stickyOptionsByModelByProvider"]>;
}

/** Keep these content fields aligned with composerDraftHasUserContent. */
export function composerDraftContent({
  modelSelectionByProvider: _modelSelectionByProvider,
  activeProvider: _activeProvider,
  modelSelectionExplicit: _modelSelectionExplicit,
  runtimeMode: _runtimeMode,
  interactionMode: _interactionMode,
  ...content
}: ComposerThreadDraftState) {
  return content;
}

export function draftThreadHasOpenPreview(draftThread: DraftThreadState | undefined): boolean {
  if (draftThread === undefined) return false;
  const ref = scopeThreadRef(draftThread.environmentId, draftThread.threadId);
  return Object.keys(readThreadPreviewState(ref).sessions).length > 0;
}

export function isDraftThreadPromoting(draftThread: DraftThreadState | null | undefined): boolean {
  return draftThread?.promotedTo !== null && draftThread?.promotedTo !== undefined;
}

export function partializeComposerDraftStoreState(
  state: ComposerDraftStoreState,
  baseline?: PersistedComposerDraftStoreState | null,
  stored = baseline,
): PersistedComposerDraftStoreState {
  const mappedDraftKeys = new Set(
    Object.values(state.logicalProjectDraftThreadKeyByLogicalProjectKey),
  );
  const keptSessionKeys = new Set(
    Object.entries(state.draftThreadsByThreadKey)
      .filter(
        ([threadKey, draftThread]) =>
          mappedDraftKeys.has(threadKey) ||
          isDraftThreadPromoting(draftThread) ||
          composerDraftHasUserContent(state.draftsByThreadKey[threadKey]) ||
          state.sendingDraftsByThreadKey[threadKey] !== undefined ||
          draftThreadHasOpenPreview(draftThread),
      )
      .map(([threadKey]) => threadKey),
  );
  const persistedDraftsByThreadKey: Types.DeepMutable<
    PersistedComposerDraftStoreState["draftsByThreadKey"]
  > = {};
  const draftKeys = new Set([
    ...Object.keys(state.draftsByThreadKey),
    ...Object.keys(state.sendingDraftsByThreadKey),
  ]);
  for (const threadKey of draftKeys) {
    if (threadKey.length === 0) {
      continue;
    }
    const live = state.draftsByThreadKey[threadKey];
    const sending = state.sendingDraftsByThreadKey[threadKey];
    // A reload before the upload finishes would otherwise lose the message the server never got.
    const draft =
      sending && !composerDraftHasUserContent(live)
        ? { ...(live ?? sending), ...composerDraftContent(sending) }
        : live;
    if (!draft) continue;
    if (state.draftThreadsByThreadKey[threadKey] !== undefined && !keptSessionKeys.has(threadKey)) {
      continue;
    }
    // Keep the last save while an edit is encoding or failed. Only the write may
    // use these bytes: the live cache reuses data URLs by id on the next attempt.
    let attachments = draft.persistedAttachments;
    if (baseline && stored && attachments.length < draft.images.length) {
      let previous = baseline.draftsByThreadKey[threadKey]?.attachments;
      // Until the move is saved, the queued edit owns the last copy, possibly updated in another tab.
      if (draft.movedFromDraftKey && baseline.draftsByThreadKey[draft.movedFromDraftKey]) {
        previous = stored.draftsByThreadKey[draft.movedFromDraftKey]?.attachments;
      } else if (!previous) {
        const promoted = Object.entries(state.promotedDraftRedirects).find(
          ([, ref]) => scopedThreadKey(ref) === threadKey,
        );
        if (promoted) previous = baseline.draftsByThreadKey[promoted[0]]?.attachments;
      }
      if (previous?.length) {
        const byId = new Map([...previous, ...attachments].map((item) => [item.id, item]));
        attachments = draft.images.flatMap(({ id }) => byId.get(id) ?? []);
      }
    }
    const hasModelData =
      Object.keys(draft.modelSelectionByProvider).length > 0 || draft.activeProvider !== null;
    if (
      draft.prompt.length === 0 &&
      attachments.length === 0 &&
      draft.files.length === 0 &&
      draft.terminalContexts.length === 0 &&
      draft.previewAnnotations.length === 0 &&
      draft.reviewComments.length === 0 &&
      draft.threadContexts.length === 0 &&
      draft.environmentContexts.length === 0 &&
      draft.replyTo === null &&
      !hasModelData &&
      draft.runtimeMode === null &&
      draft.interactionMode === null
    ) {
      continue;
    }
    const persistedDraft: Types.DeepMutable<PersistedComposerThreadDraftState> = {
      prompt: draft.prompt,
      attachments,
      ...(draft.files.length > 0
        ? {
            files: draft.files.map((file) => ({
              id: file.id,
              name: file.name,
              mimeType: file.mimeType,
              sizeBytes: file.sizeBytes,
              ...(file.source ? { source: file.source } : {}),
              ...(file.uploadedAttachmentId && file.uploadEnvironmentId
                ? {
                    attachmentId: file.uploadedAttachmentId,
                    environmentId: file.uploadEnvironmentId,
                  }
                : {}),
            })),
          }
        : {}),
      ...(draft.terminalContexts.length > 0
        ? {
            terminalContexts: draft.terminalContexts.map((context) => ({
              id: context.id,
              threadId: context.threadId,
              createdAt: context.createdAt,
              terminalId: context.terminalId,
              terminalLabel: context.terminalLabel,
              lineStart: context.lineStart,
              lineEnd: context.lineEnd,
              text: context.text,
            })),
          }
        : {}),
      ...(draft.previewAnnotations.length > 0
        ? {
            previewAnnotations: draft.previewAnnotations.map(
              (annotation) => ({ ...annotation }) as Types.DeepMutable<PreviewAnnotationPayload>,
            ),
          }
        : {}),
      ...(draft.reviewComments.length > 0
        ? {
            reviewComments: draft.reviewComments.map((comment) => ({ ...comment })),
          }
        : {}),
      ...(draft.threadContexts.length > 0
        ? { threadContexts: draft.threadContexts.map((record) => ({ ...record })) }
        : {}),
      ...(draft.environmentContexts.length > 0
        ? { environmentContexts: draft.environmentContexts.map((record) => ({ ...record })) }
        : {}),
      ...(draft.replyTo
        ? { replyTo: { ...draft.replyTo } as Types.DeepMutable<ResponseContextRecord> }
        : {}),
      ...(hasModelData
        ? {
            modelSelectionByProvider: compactModelSelectionByProvider(
              draft.modelSelectionByProvider,
            ),
            activeProvider: draft.activeProvider,
            ...(draft.modelSelectionExplicit ? { modelSelectionExplicit: true } : {}),
          }
        : {}),
      ...(draft.runtimeMode ? { runtimeMode: draft.runtimeMode } : {}),
      ...(draft.interactionMode ? { interactionMode: draft.interactionMode } : {}),
    };
    persistedDraftsByThreadKey[threadKey] = persistedDraft;
  }
  const persistedDraftThreadsByThreadKey: Types.DeepMutable<
    PersistedComposerDraftStoreState["draftThreadsByThreadKey"]
  > = {};
  for (const [threadKey, draftThread] of Object.entries(state.draftThreadsByThreadKey)) {
    if (!keptSessionKeys.has(threadKey)) {
      continue;
    }
    const { worktreeRepositories, ...persistedDraftThread } = draftThread;
    persistedDraftThreadsByThreadKey[threadKey] = {
      ...persistedDraftThread,
      // The turn is dispatched only after its uploads finish, so a reload restores an unsent draft.
      ...(state.sendingDraftsByThreadKey[threadKey] !== undefined && { promotedTo: null }),
      ...(worktreeRepositories ? { worktreeRepositories: [...worktreeRepositories] } : {}),
    };
  }
  return {
    draftsByThreadKey: persistedDraftsByThreadKey,
    draftThreadsByThreadKey: persistedDraftThreadsByThreadKey,
    logicalProjectDraftThreadKeyByLogicalProjectKey:
      state.logicalProjectDraftThreadKeyByLogicalProjectKey,
    stickyModelSelectionByProvider: compactModelSelectionByProvider(
      state.stickyModelSelectionByProvider,
    ),
    stickyOptionsByModelByProvider: compactStickyOptionsByModel(
      state.stickyOptionsByModelByProvider,
    ),
    stickyActiveProvider: state.stickyActiveProvider,
  };
}

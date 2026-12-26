import { useComposerDraftModelState, type ComposerThreadTarget } from "../../composerDraftStore";
import { deriveEffectiveComposerModelState } from "../../composerDraftModel";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import { ProviderDriverKind } from "@liverary/contracts/providerInstance";
import type { ServerProvider } from "@liverary/contracts/server";
import { NO_PROVIDER_MODEL_SELECTION } from "../../providerInstances";
import type { UnifiedSettings } from "@liverary/contracts/settings";
import { getComposerPromptInjectionState, getComposerProviderState } from "./composerProviderState";
import type { ProviderInstanceId } from "@liverary/contracts";
import { createModelSelection, normalizeModelSlug } from "@liverary/shared/model";
import { type AppModelOption, getAppModelOptionsForInstance } from "../../modelSelection";
import type { resolveChatProviderSelections } from "../ChatView.logic";

export type ComposerProviderSelection = ReturnType<
  typeof resolveChatProviderSelections
>["composer"];

const NO_PROVIDER_MODELS: ServerProvider["models"] = [];

/** Resolve the draft's model and options for the same provider as its permissions. */
export function useComposerProviderModel(input: {
  readonly selection: ComposerProviderSelection;
  readonly providerCatalogKnown: boolean;
  readonly multipleModelSelections: ReadonlyArray<ModelSelection> | null;
  readonly providerStatuses: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly threadRef: ComposerThreadTarget;
  readonly threadModelSelection: ModelSelection | null | undefined;
  readonly projectModelSelection: ModelSelection | null | undefined;
  readonly promptInjectionState: ReturnType<typeof getComposerPromptInjectionState>;
  readonly threadStarted: boolean;
}) {
  const {
    selection,
    providerStatuses,
    settings,
    threadRef,
    threadModelSelection,
    projectModelSelection,
    promptInjectionState,
    threadStarted,
  } = input;
  const draftModelState = useComposerDraftModelState(threadRef);
  const selectedInstanceId =
    selection.selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
  const selectedProvider: ProviderDriverKind =
    selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection,
    projectModelSelection,
    settings,
  });
  const selectedProviderModels = selection.selectedProviderEntry?.models ?? NO_PROVIDER_MODELS;
  const composerProviderState = getComposerProviderState({
    provider: selectedProvider,
    model: modelState.selectedModel,
    models: selectedProviderModels,
    promptInjectionState,
    modelOptions: modelState.modelOptions?.[selectedInstanceId],
  });
  const { selectedModel } = modelState;
  const selectedModelSelection = createModelSelection(
    selectedInstanceId,
    selectedModel,
    composerProviderState.modelOptionsForDispatch,
  );
  const modelOptionsByInstance = new Map<ProviderInstanceId, ReadonlyArray<AppModelOption>>();
  for (const entry of selection.providerInstanceEntries) {
    modelOptionsByInstance.set(
      entry.instanceId,
      getAppModelOptionsForInstance(
        settings,
        entry,
        entry.instanceId === selectedInstanceId ? selectedModel : null,
        { keepHiddenSelection: true },
      ),
    );
  }
  const currentOptions = modelOptionsByInstance.get(selectedInstanceId);
  const pickerModel = currentOptions?.some((option) => option.slug === selectedModel)
    ? selectedModel
    : (normalizeModelSlug(selectedModel, selectedProvider) ?? selectedModel);

  const noProviderAvailable =
    selection.selectedProviderEntry === undefined && input.multipleModelSelections === null;
  return {
    ...selection,
    noProviderAvailable,
    providerCatalogPending: noProviderAvailable && !input.providerCatalogKnown,
    showProviderUnavailable: noProviderAvailable && input.providerCatalogKnown,
    threadModelSelection,
    multipleModelSelections: input.multipleModelSelections,
    selectedModelSelection,
    modelOptionsByInstance,
    pickerModel,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions: modelState.modelOptions,
    selectedModel,
    composerProviderState,
  };
}

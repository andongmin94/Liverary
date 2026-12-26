import type { ProviderOptionSelection } from "@liverary/contracts/model";
import {
  DEFAULT_MODEL,
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelCapabilities,
} from "@liverary/contracts/model";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@liverary/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@liverary/contracts/server";
import {
  buildExplicitProviderOptionSelectionsFromDescriptors,
  createModelCapabilities,
  getProviderOptionDescriptors,
  resolveSelectableModel,
  withImplicitFastModeDefault,
} from "@liverary/shared/model";

const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});
const DEFAULT_DRIVER_KIND = ProviderDriverKind.make("codex");

// These drivers discover models at runtime, so a refresh can briefly omit a model the user chose.
export function hasRuntimeModelCatalog(provider: ProviderDriverKind): boolean {
  return provider === "codex" || provider === "antigravity";
}

// These markers follow the session's current model rather than naming an unavailable model.
export function isRuntimeModelDefaultAlias(
  provider: ProviderDriverKind,
  model: string | null | undefined,
): boolean {
  return provider === "antigravity" && model === DEFAULT_MODEL_BY_PROVIDER[provider];
}

export function formatProviderDriverKindLabel(provider: ProviderDriverKind): string {
  return provider
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

export function getProviderModels(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
): ReadonlyArray<ServerProviderModel> {
  return getProviderSnapshot(providers, provider)?.models ?? [];
}

function getProviderSnapshot(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
): ServerProvider | undefined {
  const defaultInstanceId = defaultInstanceIdForDriver(provider);
  return providers.find((candidate) => candidate.instanceId === defaultInstanceId);
}

export function resolveSelectableProvider(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind | ProviderInstanceId | null | undefined,
): ProviderDriverKind {
  const requestedEntry = providers.find((candidate) => candidate.instanceId === provider);
  if (requestedEntry?.enabled) {
    return requestedEntry.driver;
  }
  return providers.find((candidate) => candidate.enabled)?.driver ?? DEFAULT_DRIVER_KIND;
}

export function getProviderModelCapabilities(
  models: ReadonlyArray<ServerProviderModel>,
  model: string | null | undefined,
  provider: ProviderDriverKind,
  includePlanAgent = false,
): ModelCapabilities {
  const slug = resolveSelectableModel(provider, model, models);
  const selectedModel = models.find((candidate) => candidate.slug === slug);
  const caps = selectedModel?.capabilities ?? EMPTY_CAPABILITIES;
  if (includePlanAgent) {
    return caps;
  }
  return withoutPlanAgentOption(caps);
}

export interface ProviderModelOptionsInput {
  provider: ProviderDriverKind;
  model: string;
  models: ReadonlyArray<ServerProviderModel>;
  modelOptions: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  includePlanAgent?: boolean | undefined;
}

// A catalog refresh can temporarily omit a saved Codex model. Without its descriptors,
// keep explicit choices read-only and never infer defaults from a different model.
export function savedOptionsForMissingModel(
  input: Omit<ProviderModelOptionsInput, "model"> & { model: string | null | undefined },
) {
  const { provider, model, models, modelOptions, includePlanAgent } = input;
  if (
    provider !== "codex" ||
    !model ||
    !modelOptions?.length ||
    resolveSelectableModel(provider, model, models) !== null
  )
    return undefined;
  const saved = modelOptions.filter(
    (option) => includePlanAgent || option.id !== "agent" || option.value !== "plan",
  );
  return saved.length > 0 ? saved : undefined;
}

export function resolveProviderOptionSelections(input: ProviderModelOptionsInput) {
  const caps = getProviderModelCapabilities(
    input.models,
    input.model,
    input.provider,
    input.includePlanAgent,
  );
  return { caps, selections: withImplicitFastModeDefault(caps, input.modelOptions) };
}

/** Chat and text generation dispatch the same explicit options for a model. */
export function resolveProviderDispatchOptions(input: ProviderModelOptionsInput) {
  const saved = savedOptionsForMissingModel(input);
  if (saved) return { descriptors: [], modelOptionsForDispatch: saved };
  const { caps, selections } = resolveProviderOptionSelections(input);
  const descriptors = getProviderOptionDescriptors({ caps, selections });
  return {
    descriptors,
    modelOptionsForDispatch: buildExplicitProviderOptionSelectionsFromDescriptors(
      descriptors,
      selections,
    ),
  };
}

function withoutPlanAgentOption(caps: ModelCapabilities): ModelCapabilities {
  return {
    ...caps,
    optionDescriptors: (caps.optionDescriptors ?? []).flatMap((descriptor) => {
      if (descriptor.type !== "select" || descriptor.id !== "agent") {
        return [descriptor];
      }
      const options = descriptor.options.filter((option) => option.id !== "plan");
      if (options.length === 0) {
        return [];
      }
      const { currentValue: storedValue, ...rest } = descriptor;
      const currentValue =
        storedValue && options.some((option) => option.id === storedValue)
          ? storedValue
          : options.find((option) => option.isDefault)?.id;
      return [{ ...rest, options, ...(currentValue ? { currentValue } : {}) }];
    }),
  };
}

export function getDefaultServerModel(
  providers: ReadonlyArray<ServerProvider>,
  provider: ProviderDriverKind,
): string {
  const models = getProviderModels(providers, provider);
  return (
    models.find((model) => model.isDefault && !model.isCustom)?.slug ??
    models.find((model) => !model.isCustom)?.slug ??
    models[0]?.slug ??
    DEFAULT_MODEL_BY_PROVIDER[provider] ??
    DEFAULT_MODEL
  );
}

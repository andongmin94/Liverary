import {
  buildServerProvider,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@liverary/provider-core/server/snapshotProbe";

/** A disabled CLI has no active commands, but its configured models still belong in settings. */
export function buildPendingCliSnapshot(input: {
  readonly presentation: ServerProviderPresentation;
  readonly enabled: boolean;
  readonly checkedAt: string;
  readonly models: ServerProviderDraft["models"];
  readonly slashCommands?: ServerProviderDraft["slashCommands"];
}): ServerProviderDraft {
  const { displayName } = input.presentation;
  return buildServerProvider({
    ...input,
    slashCommands: input.enabled ? (input.slashCommands ?? []) : [],
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: input.enabled
        ? `${displayName} provider status has not been checked in this session yet.`
        : `${displayName} is disabled in Liverary settings.`,
    },
  });
}

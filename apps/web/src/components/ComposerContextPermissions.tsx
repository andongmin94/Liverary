import type { RuntimeMode } from "@liverary/contracts/providerPolicy";
import { useAtomValue } from "@effect/atom-react";
import { use } from "react";
import { T, useGT, useMessages } from "gt-react";
import { shortcutLabelForCommand } from "../keybindings";
import { primaryServerKeybindingsAtom } from "../state/server";
import { HiddenThreadContext } from "./chat/backgroundThread";
import { ComposerControl } from "./chat/ComposerControl";
import { ComposerPermissionsSection } from "./chat/ComposerFooterControls";
import { useComposerMenuProps } from "./chat/composerEventScope";
import { useComposerMenuState } from "./chat/useComposerMenuState";
import { runtimeModeConfig } from "./chat/runtimeModeConfig";
import { ComposerContextLabel } from "./ComposerContextLabel";
import { Menu, MenuPopup, MenuTrigger } from "./ui/menu";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { ComposerPermissionsContext } from "../state/runtimeModeLimits";
import type { ComposerPermissions } from "./chat/useComposerPermissions";

export function ComposerContextPermissions(props: {
  permissions: ComposerPermissions;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const shortcutLabel = shortcutLabelForCommand(
    useAtomValue(primaryServerKeybindingsAtom),
    "composer.mode",
  );
  const { mode, options, scope } = props.permissions;
  const composerMenuProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(use(HiddenThreadContext));
  const { icon: Icon } = runtimeModeConfig[mode];
  const label = messages(runtimeModeConfig[mode].label);
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={
              <ComposerControl
                size="xs"
                className="ms-auto min-w-0 shrink-0"
                aria-label={gt`Permissions: ${{ label }}`}
                data-composer-context-control
              />
            }
          />
        }
        label={
          <>
            <T>Permissions</T>
            {shortcutLabel ? ` · ${shortcutLabel}` : null}
          </>
        }
      >
        <Icon aria-hidden="true" className="size-3" />
        <ComposerContextLabel>{label}</ComposerContextLabel>
      </SharedTooltipTrigger>
      <MenuPopup side="top" align="end" {...composerMenuProps}>
        <ComposerPermissionsContext value={scope}>
          <ComposerPermissionsSection
            runtimeMode={mode}
            runtimeModeOptions={options}
            onRuntimeModeChange={props.onRuntimeModeChange}
          />
        </ComposerPermissionsContext>
      </MenuPopup>
    </Menu>
  );
}

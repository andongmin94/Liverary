import { T } from "gt-react";

import { cn } from "~/lib/utils";

import { CommandBlock } from "./CommandBlock";

/**
 * Setup steps for another computer: install `liverary`, then run `command`. Both installers are shown
 * because the browser showing this is often not the computer being set up.
 */
export function InstallLiveraryCommands({
  command,
  className,
}: {
  readonly command: string;
  readonly className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <p className="text-xs text-muted-foreground">Linux (x64)</p>
      <CommandBlock command="curl -fsSL https://raw.githubusercontent.com/andongmin94/Liverary/main/scripts/install.sh | sh" />
      <p className="text-xs text-muted-foreground">Windows x64 (PowerShell)</p>
      <CommandBlock command="irm https://raw.githubusercontent.com/andongmin94/Liverary/main/scripts/install.ps1 | iex" />
      <p className="text-xs text-muted-foreground">
        <T>Then</T>
      </p>
      <CommandBlock command={command} />
      <p className="text-xs text-muted-foreground">
        <T>
          Skip the install if you already have <code className="font-mono">liverary</code>. If{" "}
          <code className="font-mono">liverary</code> is not found after installing, add the folder
          the installer names to your PATH.
        </T>
      </p>
    </div>
  );
}

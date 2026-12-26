import { type Msg } from "gt-i18n";

import type { MatrixEnvironment } from "./environmentMatrix.ts";

/** A switch's value on one environment, and why this client can't change it there. */
export interface SwitchTarget<Environment extends MatrixEnvironment> {
  readonly environment: Environment;
  readonly on: boolean;
  /** Why it can't be turned on, or off; null when it can. */
  readonly blocked: {
    readonly on: string | Msg | null;
    readonly off: string | Msg | null;
  };
}

/** One switch for several environments. */
export interface ScopedSwitch<Environment extends MatrixEnvironment> {
  readonly value: boolean;
  readonly mixed: boolean;
  /** Which environments differ, or can't be changed, in one line. */
  readonly note: string | null;
  readonly disabled: boolean;
  /** Where a change to `on` writes. */
  readonly writes: (on: boolean) => ReadonlyArray<Environment>;
  /** Each environment's value, or why it can't change, when `note` doesn't say it all. */
  readonly details: string | null;
}

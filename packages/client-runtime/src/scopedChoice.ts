import { type Msg } from "gt-i18n";

import type { MatrixEnvironment } from "./environmentMatrix.ts";

/** A setting's value on one environment, and why this client can't change it there. */
export interface ChoiceTarget<Environment extends MatrixEnvironment, Value> {
  readonly environment: Environment;
  readonly value: Value;
  readonly blocked: string | Msg | null;
}

/** One value to pick for several environments, by the rules `scopedSwitch` has for a switch. */
export interface ScopedChoice<Environment extends MatrixEnvironment, Value> {
  /** Null while environments differ. */
  readonly value: Value | null;
  /** Where it can't be changed, in one line. */
  readonly note: string | null;
  readonly disabled: boolean;
  readonly writes: (value: Value) => ReadonlyArray<Environment>;
}

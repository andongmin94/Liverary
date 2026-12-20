import { type M, type Msg } from "gt-react";
import { createMessages, hashContent } from "gt-i18n/internal";

import korean from "./translations/ko.json";

export type MessageResolver = M;

/** `T` as a constant table holds it: its `label` is still a `msg()` message for `m()` to resolve. */
export type Unresolved<T> = T extends unknown
  ? Omit<T, "label"> & { readonly label: string | Msg }
  : never;

/** Korean is the only UI language; this is its locale for Intl formatting outside React. */
export const UI_LOCALE = "ko";

const catalog: Readonly<Record<string, unknown>> = korean;
// Outside React, early toasts and stores use the same bundled catalog as GTProvider.
export const m: M = createMessages({
  getLocale: () => UI_LOCALE,
  lookupTranslation: (tree, options) => catalog[options.$_hash ?? hashContent(tree, options)],
});

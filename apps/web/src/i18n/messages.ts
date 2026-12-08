import { getCurrentMessages, mFallback, type M, type Msg } from "gt-react";
import { createMessages, hashContent, isI18nConfigInitialized } from "gt-i18n/internal";

import korean from "./translations/ko.json";

export type MessageResolver = M;

/** `T` as a constant table holds it: its `label` is still a `msg()` message for `m()` to resolve. */
export type Unresolved<T> = T extends unknown
  ? Omit<T, "label"> & { readonly label: string | Msg }
  : never;

/** Korean is the only UI language; this is its locale for Intl formatting outside React. */
export const UI_LOCALE = "ko";

const catalog: Readonly<Record<string, unknown>> = korean;
let bundledKorean: M | undefined;

/**
 * Resolves a `msg()` message at call time, for code outside React (toasts, stores,
 * announcements). Before an I18nProvider publishes its catalog, it reads the bundled Korean
 * catalog directly once GT is configured, so early and provider-less callers stay Korean.
 */
export const m = ((message, values) => {
  const current = getCurrentMessages();
  if (current) return current(message, values);
  if (!isI18nConfigInitialized()) return mFallback(message, values);
  bundledKorean ??= createMessages({
    getLocale: () => UI_LOCALE,
    getEnableI18n: () => true,
    lookupTranslation: (tree, options) => catalog[options.$_hash ?? hashContent(tree, options)],
  });
  return bundledKorean(message, values);
}) as M;

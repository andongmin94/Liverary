import { GTProvider } from "gt-react";
import { useSyncExternalStore, type ReactNode } from "react";

import { UI_LOCALE } from "./messages";
import { getFormattingLocale } from "./runtime";

// The UI is Korean only, so the locale never changes.
const subscribeLocale = () => () => {};

export function useFormattingLocale(): string {
  return useSyncExternalStore(subscribeLocale, getFormattingLocale);
}

export function I18nProvider({ children }: { readonly children: ReactNode }) {
  // initializeI18n() has the Korean catalog cached before the first render.
  return <GTProvider locale={UI_LOCALE}>{children}</GTProvider>;
}

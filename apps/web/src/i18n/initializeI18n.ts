import { getTranslationsSnapshot, initializeGT } from "gt-react";

import korean from "./translations/ko.json";
import { UI_LOCALE } from "./messages";

let ready: Promise<void> | undefined;

/** All translations ship with the app; no account, remote catalog, or language setting. */
export function initializeI18n(): Promise<void> {
  ready ??= (() => {
    initializeGT({
      defaultLocale: "en",
      locales: [UI_LOCALE],
      loadTranslations: async () => korean,
    });
    // Load the catalog before the first render so the app never paints English first.
    const settle = () => undefined;
    return getTranslationsSnapshot(UI_LOCALE).then(settle, settle);
  })();
  return ready;
}

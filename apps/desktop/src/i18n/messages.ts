import { initializeGT } from "gt-i18n";
import { getI18nCache } from "gt-i18n/internal";

import korean from "./translations/ko.json" with { type: "json" };

/**
 * `m` resolves a `msg()` message in Korean, Liverary's only UI language. Pass numbers as strings
 * so nothing reformats them (a PID of 12345 would print "12,345"). Import it from here, not from
 * gt-i18n: this module sets GT up and loads the Korean catalog before any message resolves.
 */
export { m } from "gt-i18n";

const DEFAULT_LOCALE = "en";
const UI_LOCALE = "ko";

// English is the source catalog. Keep the locales in step with gt.config.json.
void initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [DEFAULT_LOCALE, UI_LOCALE],
  locale: UI_LOCALE,
  loadTranslations: async (locale) => (locale === UI_LOCALE ? korean : {}),
});
type CatalogSnapshot = Parameters<ReturnType<typeof getI18nCache>["updateTranslations"]>[0];
// Module constants and pre-ready dialogs resolve messages before the loader's promise settles.
// JSON imports widen GT's one-element variable tuples to string[]; `gt generate` emits the real shape.
getI18nCache().updateTranslations({ [UI_LOCALE]: korean } as CatalogSnapshot);

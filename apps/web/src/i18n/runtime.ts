import { initializeI18n } from "./initializeI18n";
import { UI_LOCALE } from "./messages";

export function startI18n(): void {
  void initializeI18n();
}

/** Resolves once the Korean catalog is in GT's cache. */
export function whenLocaleReady(): Promise<void> {
  return initializeI18n();
}

/** Intl formatting follows the Korean UI. */
export function getFormattingLocale(): string {
  return UI_LOCALE;
}

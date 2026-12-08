import { initializeI18nConfig } from "gt-i18n/internal";

// The app configures GT before it renders; tests resolve m() through the same Korean catalog.
initializeI18nConfig({ defaultLocale: "en", locales: ["ko"] });

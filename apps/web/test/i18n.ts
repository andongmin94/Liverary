import { initializeGT } from "gt-react/testing";
import { vi } from "vite-plus/test";

// The testing adapter has no catalog. Resolve async UI messages with the app's Korean catalog.
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  const { m } = await import("../src/i18n/messages");
  return { ...gt, getMessages: async () => m };
});

initializeGT({ defaultLocale: "en" });

import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@liverary/contracts/chatAttachment";
import { expect, it, vi } from "vite-plus/test";
import {
  importComposerThreadAttachment,
  remainingComposerAttachmentSlots,
} from "./composerThreadImport";

it("reserves the last attachment slot until the import finishes or its thread changes", async () => {
  const pendingImports = new Map<string, number>();
  const count = () => PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 + (pendingImports.get("A") ?? 0);
  const file = new File(["notes"], "notes.txt");
  const loading = Promise.withResolvers<File>();
  let active = "A";
  const attach = vi.fn(async () => count() < PROVIDER_SEND_TURN_MAX_ATTACHMENTS);
  const input = {
    targetKey: "A",
    pendingImports,
    countReservedAttachments: count,
    isActive: () => active === "A",
    load: () => loading.promise,
    onLimitReached: vi.fn(),
    attach,
  };
  const first = importComposerThreadAttachment(input);
  expect(
    remainingComposerAttachmentSlots(
      PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1,
      pendingImports.get("A")!,
    ),
  ).toBe(0);
  expect(await importComposerThreadAttachment(input)).toBe(false);
  expect(input.onLimitReached).toHaveBeenCalledOnce();
  active = "B";
  loading.resolve(file);
  expect(await first).toBe(false);
  expect(attach).not.toHaveBeenCalled();
  expect(pendingImports.size).toBe(0);
  active = "A";
  await expect(
    importComposerThreadAttachment({
      ...input,
      load: async () => {
        throw new Error("offline");
      },
    }),
  ).rejects.toThrow("offline");
  expect(pendingImports.size).toBe(0);
  expect(await importComposerThreadAttachment(input)).toBe(true);
  expect(attach).toHaveBeenCalledWith(file);
  expect(pendingImports.size).toBe(0);
});

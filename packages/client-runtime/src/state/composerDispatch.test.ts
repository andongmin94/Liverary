import { expect, it } from "vite-plus/test";

import { compactionBlocksSteering, composerRunsDraftLocally } from "./composerDispatch.ts";

it("blocks steering for explicit compaction, and for automatic compaction unless the provider takes steers then", () => {
  const during = (
    text: string | undefined,
    attachments: ReadonlyArray<unknown> = [],
    steersDuringCompaction = true,
  ) =>
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: true,
      steersDuringCompaction,
      run: { userMessageId: "user" },
      messages: [
        ...(text === undefined ? [] : [{ id: "user", text, attachments }]),
        { id: "later", text: "/compact" },
      ],
    });

  for (const text of ["/compact", "  /COMPACT  ", "/compact keep the debugging notes"]) {
    expect(during(text)).toBe(true);
  }
  for (const text of ["Read the code", "/compactify", "please /compact", undefined]) {
    expect(during(text)).toBe(false);
  }
  expect(during("/compact", [{}])).toBe(false);
  expect(during("Read the code", [], false)).toBe(true);

  expect(
    compactionBlocksSteering({
      compactCommandIsActive: true,
      compactionRunning: false,
      steersDuringCompaction: true,
      run: undefined,
      messages: undefined,
    }),
  ).toBe(true);
  expect(
    compactionBlocksSteering({
      compactCommandIsActive: false,
      compactionRunning: false,
      steersDuringCompaction: false,
      run: { userMessageId: "user" },
      messages: [{ id: "user", text: "/compact" }],
    }),
  ).toBe(false);
});

it("treats only the commands the composer runs itself as local", () => {
  const none = {
    hasAttachedContext: false,
    hasReply: false,
    sideChat: false,
    usageLimits: false,
    codexFeedback: false,
    freshSession: false,
    fork: false,
  };
  const all = {
    ...none,
    sideChat: true,
    usageLimits: true,
    codexFeedback: true,
    freshSession: true,
    fork: true,
  };
  for (const text of ["/btw why?", "/usage-limits", "/feedback slow", "/clear", "/fork"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  const attached = { ...all, hasAttachedContext: true };
  const replying = { ...all, hasReply: true };
  expect(composerRunsDraftLocally({ ...attached, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...attached, text: "/feedback slow" })).toBe(false);
  expect(composerRunsDraftLocally({ ...attached, text: "/side why?" })).toBe(true);
  expect(composerRunsDraftLocally({ ...replying, text: "/clear" })).toBe(false);
  expect(composerRunsDraftLocally({ ...replying, text: "/usage-limits" })).toBe(false);
  expect(composerRunsDraftLocally({ ...replying, text: "/feedback slow" })).toBe(true);
});

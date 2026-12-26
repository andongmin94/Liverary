import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@liverary/contracts/chatAttachment";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  isQueuedMessageSteerShortcut,
  resolveComposerSubmissionState,
  submitComposerDraft,
} from "./composerSubmission";

describe("submitComposerDraft", () => {
  it("keeps an oversized draft editable and sends a corrected follow-up", () => {
    let draft = "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    let validationMessage: string | null = null;
    const dispatchedDrafts: string[] = [];
    const preventDefault = vi.fn();

    const submit = () => {
      const result = submitComposerDraft({
        prompt: draft,
        submissionTarget: "provider-turn",
        event: { preventDefault },
        onSend: () => {
          dispatchedDrafts.push(draft);
        },
      });
      validationMessage = result.validationMessage;
    };

    submit();

    expect(dispatchedDrafts).toEqual([]);
    expect(draft).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS + 1);
    expect(validationMessage).toBe(
      "프롬프트가 120,000자 제한을 1자 초과합니다. 보내기 전에 줄이거나 나누세요.",
    );
    expect(preventDefault).toHaveBeenCalledOnce();

    draft = "Corrected prompt";
    submit();

    expect(dispatchedDrafts).toEqual(["Corrected prompt"]);
    expect(validationMessage).toBeNull();
  });

  it("does not finish submission when the send boundary rejects composed provider input", () => {
    const preventDefault = vi.fn();

    const result = submitComposerDraft({
      prompt: "Sendable raw draft",
      submissionTarget: "provider-turn",
      event: { preventDefault },
      onSend: () => false,
    });

    expect(result).toEqual({ validationMessage: null, didDispatch: false });
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe("resolveComposerSubmissionState", () => {
  const sendBlocked = {
    noProviderAvailable: true,
    projectSelectionRequired: true,
    sendDisabledReason: "Messages loading",
    attachmentBlockReason: null,
    environmentUnavailable: false,
  };

  // regression: #9318
  it("lets a pending answer through while provider-turn sends are blocked", () => {
    expect(
      resolveComposerSubmissionState({ ...sendBlocked, submissionTarget: "pending-user-input" }),
    ).toEqual({ blocked: false, primaryActionReason: null, primaryActionUnavailable: false });
    expect(
      resolveComposerSubmissionState({ ...sendBlocked, submissionTarget: "provider-turn" }),
    ).toEqual({
      blocked: true,
      primaryActionReason: "Messages loading",
      primaryActionUnavailable: true,
    });
  });

  it("blocks an answer for its own attachment or connection, even with a pending turn", () => {
    const answer = { ...sendBlocked, submissionTarget: "pending-user-input" as const };
    expect(
      resolveComposerSubmissionState({ ...answer, attachmentBlockReason: "Still uploading" }),
    ).toEqual({
      blocked: true,
      primaryActionReason: "Still uploading",
      primaryActionUnavailable: false,
    });
    expect(resolveComposerSubmissionState({ ...answer, environmentUnavailable: true })).toEqual({
      blocked: true,
      primaryActionReason: null,
      primaryActionUnavailable: true,
    });
  });
});

it("distinguishes queue steering from send-and-next and keeps the non-Mac Ctrl+Enter binding", () => {
  const next = {
    intent: "next",
    dispatchMode: "queue",
    requiresModifier: false,
    ctrlEnter: false,
    isMac: false,
  } as const;
  expect(isQueuedMessageSteerShortcut(next)).toBe(false);
  expect(isQueuedMessageSteerShortcut({ ...next, requiresModifier: true })).toBe(true);
  expect(isQueuedMessageSteerShortcut({ ...next, ctrlEnter: true })).toBe(true);
  expect(isQueuedMessageSteerShortcut({ ...next, ctrlEnter: true, isMac: true })).toBe(false);
  expect(
    isQueuedMessageSteerShortcut({ ...next, intent: "alternate", dispatchMode: "steer" }),
  ).toBe(true);
  expect(isQueuedMessageSteerShortcut({ ...next, intent: "foreground", ctrlEnter: true })).toBe(
    false,
  );
});

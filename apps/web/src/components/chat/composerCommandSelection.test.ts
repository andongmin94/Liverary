import { EnvironmentId, ProviderDriverKind } from "@liverary/contracts";
import { USAGE_LIMITS_COMMAND } from "@liverary/shared/usageLimits";
import { expect, it, vi } from "vite-plus/test";

import { DraftId, readComposerDraft, useComposerDraftStore } from "../../composerDraftStore";
import { environmentContextRecord } from "@liverary/shared/composerContextReferences";
import { applyComposerCommand } from "./composerCommandSelection";

const environmentId = EnvironmentId.make("env-commands");
const draftTarget = DraftId.make("draft-commands");

function menu() {
  return {
    trigger: { kind: "slash-command", query: "mo", rangeStart: 2, rangeEnd: 5 },
    prompt: "a /mo rest",
    menuItems: [],
    environmentId,
    cwd: "/work",
    draftTarget,
    attachmentTarget: draftTarget,
    sideChatDisabled: false,
    openModelPicker: vi.fn(),
    onFreshSession: vi.fn(),
    onUsageLimitsCommand: undefined,
    replace: vi.fn(() => true),
  } satisfies Omit<Parameters<typeof applyComposerCommand>[0], "item">;
}

it("opens the model picker only after replacing the expected text without refocusing the editor", () => {
  const input = menu();
  const item = {
    type: "slash-command",
    id: "model",
    command: "model",
    label: "/model",
    description: "",
  } as const;
  input.replace.mockReturnValueOnce(false);
  applyComposerCommand({ ...input, item });
  expect(input.openModelPicker).not.toHaveBeenCalled();
  applyComposerCommand({ ...input, item });
  expect(input.replace).toHaveBeenCalledWith(2, 5, "", {
    expectedText: "/mo",
    focusEditorAfterReplace: false,
  });
  expect(input.openModelPicker).toHaveBeenCalledOnce();
});

it("keeps /usage-limits as provider text when context was attached after opening the menu", () => {
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(draftTarget),
  };
  const input = {
    ...menu(),
    prompt: "/usa",
    trigger: { kind: "slash-command", query: "usa", rangeStart: 0, rangeEnd: 4 },
    item: {
      type: "provider-slash-command",
      id: "limits",
      provider: ProviderDriverKind.make("codex"),
      command: USAGE_LIMITS_COMMAND,
      label: "/usage-limits",
      description: "",
    },
    onUsageLimitsCommand: vi.fn(),
    replace: (_start, _end, text) => {
      store.setPrompt(draftTarget, text);
      return true;
    },
  } satisfies Parameters<typeof applyComposerCommand>[0];
  store.setPrompt(draftTarget, input.prompt);
  const machine = environmentContextRecord(environmentId, "Remote");
  store.setEnvironmentContexts(draftTarget, [machine]);
  applyComposerCommand(input);
  expect(readComposerDraft(draftTarget)).toMatchObject({
    prompt: "/usage-limits ",
    environmentContexts: [machine],
  });
  expect(input.onUsageLimitsCommand).not.toHaveBeenCalled();

  store.setEnvironmentContexts(draftTarget, []);
  store.setPrompt(draftTarget, input.prompt);
  applyComposerCommand(input);
  expect(readComposerDraft(draftTarget).prompt).toBe("");
  expect(input.onUsageLimitsCommand).toHaveBeenCalledOnce();
});

it("keeps disabled side chat shortcuts from changing the prompt", () => {
  const input = menu();
  applyComposerCommand({
    ...input,
    sideChatDisabled: true,
    item: { type: "slash-command", id: "side", command: "side", label: "/side", description: "" },
  });
  expect(input.replace).not.toHaveBeenCalled();
});

it("rejects stale path search results and consumes one existing separator for a current result", () => {
  const input = menu();
  const path = {
    ...input,
    prompt: "a @re rest",
    trigger: { kind: "path", query: "re", rangeStart: 2, rangeEnd: 5 },
    item: {
      id: "readme",
      type: "path",
      path: "README.md",
      pathKind: "file",
      label: "README.md",
      description: "",
      searchTarget: { environmentId, cwd: input.cwd, query: "re" },
    },
  } as const;
  applyComposerCommand({ ...path, cwd: "/other" });
  expect(input.replace).not.toHaveBeenCalled();
  applyComposerCommand(path);
  expect(input.replace).toHaveBeenCalledWith(2, 6, expect.stringMatching(/ $/), {
    expectedText: "@re ",
    focusEditorAfterReplace: true,
  });
});

it("stores a machine reference only when its chip was inserted", () => {
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(draftTarget),
  };
  const input = menu();
  const machine = {
    ...input,
    prompt: "@re",
    trigger: { kind: "path", query: "re", rangeStart: 0, rangeEnd: 3 },
    item: {
      type: "environment",
      id: "remote",
      label: "Remote",
      description: "",
      environmentId,
      machine: "linux",
    },
  } as const;
  input.replace.mockReturnValueOnce(false);
  applyComposerCommand(machine);
  expect(readComposerDraft(draftTarget).environmentContexts).toHaveLength(0);
  applyComposerCommand(machine);
  expect(
    readComposerDraft(draftTarget).environmentContexts.map((entry) => entry.environmentId),
  ).toEqual([environmentId]);
  expect(readComposerDraft(draftTarget).prompt).toBe("");
});

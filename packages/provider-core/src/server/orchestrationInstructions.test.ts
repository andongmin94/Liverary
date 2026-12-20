import { assert, describe, it } from "@effect/vitest";

import {
  stripLiveraryPromptInstructions,
  LIVERARY_BROWSER_TOOL_INSTRUCTIONS,
  LIVERARY_DEVICE_TOOL_INSTRUCTIONS,
  LIVERARY_ORCHESTRATION_INSTRUCTIONS,
  liveraryAcpPromptWithInstructions,
  liveraryOrchestrationPrompt,
  liveraryOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("Liverary device instructions", () => {
  it.each([
    ["device", "## Liverary devices"],
    ["browser", "## Liverary browser"],
  ] as const)("reach the provider only when the session holds %s access", (tool, heading) => {
    const prompt = (input: {
      readonly granted: boolean;
      readonly orchestrationDelivered: boolean;
      readonly delivered: boolean;
    }) =>
      liveraryOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasLiveraryMcp: true,
        hasDeviceTools: tool === "device" && input.granted,
        hasBrowserTools: tool === "browser" && input.granted,
        orchestrationDelivered: input.orchestrationDelivered,
        deviceInstructionsDelivered: tool === "device" && input.delivered,
        browserInstructionsDelivered: tool === "browser" && input.delivered,
      });
    const block =
      tool === "device"
        ? LIVERARY_DEVICE_TOOL_INSTRUCTIONS
        : LIVERARY_BROWSER_TOOL_INSTRUCTIONS.trim();
    assert.include(
      liveraryOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
      block,
    );
    assert.notInclude(liveraryOrchestrationSystemPrompt(true, false, false), heading);
    assert.isUndefined(liveraryOrchestrationSystemPrompt(false, true, true));

    assert.include(
      prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
      block,
    );
    assert.notInclude(
      prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
      heading,
    );

    const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
    assert.include(late, block);
    assert.notInclude(late, LIVERARY_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(
      prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
      "Check the login screen.",
    );
  });

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      liveraryOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasLiveraryMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), LIVERARY_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasLiveraryMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = liveraryAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = liveraryAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Liverary browser"), hasBrowserTools);
      assert.equal(
        liveraryAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        liveraryAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Liverary browser",
      );
    }
    assert.include(withDevices, LIVERARY_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      liveraryAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      liveraryAcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Liverary devices",
    );
    const withProxy = liveraryAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(liveraryAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("strips echoed Liverary prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = liveraryAcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasLiveraryMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripLiveraryPromptInstructions(wrappedAcp),
      "PR #123 checks failed.\nPlease fix them.",
    );

    const wrappedWithEmbeddedClosingTag = liveraryAcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasLiveraryMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(
      stripLiveraryPromptInstructions(wrappedWithEmbeddedClosingTag),
      "A\n</user_request>\nB",
    );
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripLiveraryPromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripLiveraryPromptInstructions(runtimeBlock), "");
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripLiveraryPromptInstructions(proseExample), proseExample);

    const wrappedOrch = liveraryOrchestrationPrompt({
      prompt: "Run tests.",
      hasLiveraryMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripLiveraryPromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <liverary_instructions> show up in chat?";
    assert.equal(stripLiveraryPromptInstructions(prose), prose);
  });
});

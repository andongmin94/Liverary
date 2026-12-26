import type { ProviderOptionSelection } from "@liverary/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@liverary/contracts/providerInstance";
import type { ServerProviderModel } from "@liverary/contracts/server";
import { createModelCapabilities } from "@liverary/shared/model";
import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import {
  ComposerEffortColumn,
  ComposerSpeedControl,
  describeComposerEffort,
} from "./ComposerModelEffort";
import type { TraitsSelectionInput } from "./TraitsPicker";

const models: ReadonlyArray<ServerProviderModel> = [
  {
    slug: "test-model",
    name: "Test model",
    isCustom: false,
    capabilities: createModelCapabilities({
      optionDescriptors: [
        {
          id: "mode",
          label: "Session Mode",
          type: "select",
          currentValue: "bypass",
          options: [
            { id: "code", label: "Code" },
            { id: "plan", label: "Plan", description: "Cancel" },
            { id: "bypass", label: "Bypass Permissions" },
          ],
        },
        {
          id: "thought_level",
          label: "Thinking",
          type: "select",
          role: "reasoning",
          currentValue: "medium",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
        },
        {
          id: "speed",
          label: "Speed",
          type: "select",
          currentValue: "standard",
          options: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
        },
        { id: "auto_approve", label: "Auto-approve tools", type: "boolean", currentValue: false },
      ],
    }),
  },
];

function traitsInput(
  modelOptions: ReadonlyArray<ProviderOptionSelection>,
  onModelOptionsChange: (next: ReadonlyArray<ProviderOptionSelection> | undefined) => void,
): TraitsSelectionInput {
  return {
    provider: ProviderDriverKind.make("antigravity"),
    instanceId: ProviderInstanceId.make("antigravity"),
    models,
    model: "test-model",
    modelOptions,
    onModelOptionsChange,
  };
}

function Column() {
  const [options, setOptions] = useState<ReadonlyArray<ProviderOptionSelection>>([]);
  const traits = traitsInput(options, (next) => setOptions(next ?? []));
  return (
    <>
      <div data-model-picker-effort>
        <ComposerEffortColumn traits={traits} />
      </div>
      <p role="status">{describeComposerEffort(traits, "bars", "sm").suffix}</p>
    </>
  );
}

it("draws an agent's reasoning as bars and keeps its mode out of the levels", async () => {
  await using screen = await render(<Column />, { router: false }); // no routes involved
  const status = screen.getByRole("status");
  expect(status.element().querySelector("[data-composer-effort-glyph]")).not.toBeNull();
  await expect.element(status).toHaveTextContent("");

  const levels = screen.getByRole("radiogroup", { name: "Thinking" });
  await expect.element(levels.getByRole("radio")).toHaveLength(3);
  await expect.element(screen.getByRole("radio", { name: "Plan" })).not.toBeInTheDocument();

  // Up and Down walk from the levels through the option rows without opening their menus.
  await userEvent.tab();
  await expect.element(screen.getByRole("radio", { name: "Medium" })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  const speed = screen.getByRole("button", { name: "Speed: Standard" });
  await expect.element(speed).toHaveFocus();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("menuitemradio", { name: "Standard" })).toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
  await expect.element(speed).toHaveFocus();

  await userEvent.click(screen.getByText("Auto-approve tools"));
  await expect
    .element(screen.getByRole("switch", { name: "Auto-approve tools" }))
    .toHaveAttribute("aria-checked", "true");

  await userEvent.click(screen.getByRole("button", { name: "Session Mode: Bypass Permissions" }));
  await expect.element(page.getByText("Cancel", { exact: true })).toBeVisible();
  await userEvent.click(page.getByText("Plan", { exact: true }));
  await expect
    .element(screen.getByRole("button", { name: "Session Mode: Plan" }))
    .toBeInTheDocument();
  await expect.element(page.getByRole("menuitemradio")).not.toBeInTheDocument();
});

it("keeps saved Codex options visible but read-only until the selected model returns", async () => {
  const input: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("codex"),
    model: "previous",
    models,
    modelOptions: [
      { id: "reasoningEffort", value: "high" },
      { id: "fastMode", value: true },
    ],
    onModelOptionsChange: () => {},
  };
  const picker = (traits: TraitsSelectionInput) => (
    <>
      <ComposerEffortColumn traits={traits} />
      <ComposerSpeedControl traits={traits} />
    </>
  );
  await using screen = await render(picker(input), { router: false }); // no routes involved
  expect(screen.getByRole("radio").elements()).toHaveLength(0);
  expect(screen.getByRole("button").elements()).toHaveLength(0);
  await expect.element(screen.getByText("high", { exact: true })).toBeVisible();
  await screen.rerender(
    picker({
      ...input,
      models: [
        {
          slug: "previous",
          name: "Previous",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              { id: "fastMode", label: "Fast Mode", type: "boolean", currentValue: false },
            ],
          }),
        },
      ],
    }),
  );
  await expect.element(screen.getByRole("radio")).toHaveLength(2);
});

it("shows Codex speed hints in the language of their source", async () => {
  const description = "Even faster, more expensive";
  const traits: TraitsSelectionInput = {
    provider: ProviderDriverKind.make("codex"),
    model: "example",
    models: [
      {
        slug: "example",
        name: "Example",
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "serviceTier",
              label: "Service Tier",
              labelSource: "app",
              type: "select",
              options: [
                { id: "priority", label: "Fast", description },
                { id: "ultrafast", label: "Ultrafast", description, descriptionSource: "app" },
              ],
            },
          ],
        },
      },
    ],
    onModelOptionsChange: () => {},
  };
  await using screen = await render(<ComposerSpeedControl traits={traits} />, { router: false }); // no routes involved
  const group = screen.getByRole("radiogroup", { name: "서비스 등급" });
  await group.getByRole("radio", { name: "Fast", exact: true }).hover();
  await expect.element(page.getByText(description, { exact: true })).toBeVisible();
  await group.getByRole("radio", { name: "Ultrafast" }).hover();
  await expect
    .element(page.getByText("속도가 더 빠르고 비용이 더 높습니다.", { exact: true }))
    .toBeVisible();
});

it("moves between effort and option rows with arrow keys in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <Column />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const medium = popoutWindow.document.querySelector<HTMLButtonElement>(
    '[role="radio"][aria-checked="true"]',
  );
  if (medium === null) throw new Error("expected checked Medium radio");
  medium.focus();
  expect(popoutWindow.document.activeElement).toBe(medium);

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");

  await press("ArrowDown");
  expect(popoutWindow.document.activeElement?.textContent).toContain("Session Mode");

  await press("ArrowUp");
  expect(popoutWindow.document.activeElement?.textContent).toContain("High");
});

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@liverary/contracts/settings";
import * as Option from "effect/Option";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentSession } from "../../state/session";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { render, stubGlobal } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { ReadAloudStatus } from "./ReadAloudStatus";
import {
  ReadAloudPlayerLoadError,
  readAloudPlayerAtom,
  useReadAloudPlayer,
} from "./useReadAloudPlayer";

const environmentId = EnvironmentId.make("system-voice-test");

function Reply() {
  const { player } = useReadAloudPlayer(true);
  return (
    player && (
      <player.ReadAloudButton
        id="reply"
        text="Read this reply."
        environmentId={environmentId}
        windowsDrivePaths={false}
      />
    )
  );
}

it("retries a failed player load and controls the same reply from the button and bar", async () => {
  // Thread link formatting reads the reply host even for speech on this device.
  const connection = environmentSession.preparedConnectionValueAtom(environmentId);
  appAtomRegistry.ensureNode(connection).setInitialValue(Option.none());
  using _connection = { [Symbol.dispose]: appAtomRegistry.mount(connection) };
  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(
        readAloudPlayerAtom,
        AsyncResult.fail(new ReadAloudPlayerLoadError({ cause: new Error("chunk unavailable") })),
        { skipInitialRun: true },
      ),
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const previous = getClientSettings();
  using _settings = { [Symbol.dispose]: () => __setClientSettingsForTests(previous) };
  __setClientSettingsForTests({
    ...previous,
    readAloud: { ...DEFAULT_CLIENT_SETTINGS.readAloud, provider: "system" },
  });
  const speak = vi.fn();
  using _speech = stubGlobal("speechSynthesis", {
    getVoices: () => [],
    speak,
    resume: vi.fn(),
    pause: vi.fn(),
    cancel: vi.fn(),
  });
  await using screen = await render(
    <RegistryContext value={registry}>
      <Reply />
      <ReadAloudStatus enabled />
    </RegistryContext>,
  );
  const alert = screen.getByRole("alert");
  await expect.element(alert.getByText("소리 내어 읽기 기능을 불러오지 못했습니다.")).toBeVisible();
  await screen.getByRole("button", { name: "다시 시도" }).click();
  const read = screen.getByRole("button", { name: "소리 내어 읽기", exact: true });
  await expect.element(read).toBeVisible();
  await expect.element(alert).not.toBeInTheDocument();
  await read.click();
  const bar = screen.getByRole("toolbar", { name: "소리 내어 읽기" });
  const pause = bar.getByRole("button", { name: "읽기 일시 정지" });
  await expect.element(pause).toBeVisible();
  expect(speak).toHaveBeenCalledTimes(1);
  await pause.click();
  await bar.getByRole("button", { name: "읽기 다시 시작" }).click();
  await expect.element(pause).toBeVisible();
  await bar.getByRole("button", { name: "읽기 중지" }).click();
  await expect.element(bar).not.toBeInTheDocument();
  await expect.element(read).toHaveAttribute("aria-pressed", "false");
});

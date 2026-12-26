import { PrimaryConnectionTarget } from "@liverary/client-runtime/connection";
import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import {
  DEFAULT_READ_ALOUD_SETTINGS,
  EMPTY_SPEECH_SYNTHESIS_CATALOG,
} from "@liverary/contracts/readAloud";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import "~/index.css";
import { chooseAudioDestination } from "../../speech/voiceConsent";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { getClientSettings, updateClientSettings } from "../../hooks/useSettings";
import { VoiceSettingsPanel } from "./VoiceSettingsPanel";
import { SettingsScopeProvider } from "./SettingsScopeContext";

vi.mock(import("../../state/session"), { spy: true });
vi.mock("../../state/environments", async (importOriginal) => {
  const presentationById = new Map();
  return {
    ...(await importOriginal<typeof import("../../state/environments")>()),
    useEnvironments: () => ({
      presentationById,
      environments: [
        {
          environmentId: "voice-host",
          label: "Laptop",
          connection: { phase: "available" },
          serverConfig: {
            featureFlags: { secretProviders: true },
            secretReferences: true,
            settings: {
              secretProviders: {
                work: { kind: "one_password", label: "Work vault", config: { account: "work" } },
              },
            },
            environment: {
              platform: { os: "linux", arch: "x64" },
              capabilities: { voiceTranscription: true, cloudVoiceTranscription: true },
            },
          },
        },
      ],
    }),
  };
});

const id = EnvironmentId.make("voice-host");

async function withVoicePanel(
  route: (url: URL, request: RequestInfo | URL, init?: RequestInit) => Promise<Response> | null,
  body: (screen: Awaited<ReturnType<typeof render>>) => Promise<void>,
  httpBaseUrl = window.location.origin,
) {
  const target = new PrimaryConnectionTarget({
    environmentId: id,
    label: "Laptop",
    httpBaseUrl,
    wsBaseUrl: "ws://localhost",
  });
  const prepared = Option.some({
    ...target,
    target,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
  });
  using cleanup = new DisposableStack();
  cleanup.defer(() => chooseAudioDestination(null));
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation((request, init) => {
    const url = new URL(request instanceof Request ? request.url : request, window.location.href);
    return route(url, request, init) ?? fetch(request, init);
  });
  await vi.mocked(useEnvironmentScope).withImplementation(
    () => true,
    async () => {
      await vi.mocked(usePreparedConnection).withImplementation(
        () => prepared,
        async () => {
          await using screen = await render(
            <SettingsScopeProvider search={{}} onChange={() => {}}>
              <VoiceSettingsPanel />
            </SettingsScopeProvider>,
          );
          await body(screen);
        },
      );
    },
  );
}

it("cancelling a provider's setup keeps the current destination and writes nothing", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const writes: unknown[] = [];
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: true }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "받아쓰기 위치" });
      await expect.element(destination).toHaveTextContent("Laptop");
      await destination.click();
      await page.getByRole("option", { name: "Laptop을(를) 통한 OpenAI" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "취소" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("Laptop");
      expect(writes).toEqual([]);
    },
  );
});

it("enables the chosen provider only after a successful setup", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const writes: unknown[] = [];
  let rejectNextWrite = true;
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: writes.length > 0, xai: true }));
      if (url.pathname !== "/api/voice/cloud/openai/key") return null;
      if (rejectNextWrite) {
        rejectNextWrite = false;
        return Promise.resolve(new Response(null, { status: 403 }));
      }
      return new Request(request, init).json().then((body) => {
        writes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "받아쓰기 위치" });
      await destination.click();
      await page.getByRole("option", { name: "Laptop을(를) 통한 OpenAI" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("combobox", { name: "OpenAI API 키 소스" }).click();
      await page.getByRole("option", { name: "Work vault" }).click();
      await dialog.getByLabelText("OpenAI API 키 참조").fill("op://Work/Voice/key");
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog.getByRole("alert")).toBeVisible();
      expect(writes).toEqual([]);
      await expect.element(dialog.getByRole("button", { name: "저장하고 사용" })).toBeEnabled();
      await dialog.getByLabelText("OpenAI API 키 참조").click();
      await userEvent.keyboard("{Enter}");
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(destination).toHaveTextContent("Laptop을(를) 통한 OpenAI");
      expect(writes).toEqual([{ key: { provider: "work", reference: "op://Work/Voice/key" } }]);
    },
  );
});

it("uses a provider's saved key without writing it, and turns dictation off", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  await withVoicePanel(
    (url) =>
      url.pathname === "/api/voice/cloud/keys"
        ? Promise.resolve(Response.json({ openai: false, xai: true }))
        : null,
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "받아쓰기 위치" });
      await destination.click();
      await page.getByRole("option", { name: "Laptop을(를) 통한 Grok Voice Transcribe" }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Grok Voice Transcribe 사용" })
        .click();
      await expect
        .element(destination)
        .toHaveTextContent("Laptop을(를) 통한 Grok Voice Transcribe");
      await destination.click();
      await page.getByRole("option", { name: "끔", exact: true }).click();
      await expect.element(destination).toHaveTextContent("끔");
    },
  );
});

it("finishes an OpenRouter sign-in with a pasted code", async () => {
  chooseAudioDestination({ kind: "environment", environmentId: id });
  const codes: unknown[] = [];
  using _tab = vi
    .spyOn(window, "open")
    .mockReturnValue({ document: document.implementation.createHTMLDocument() } as Window);
  await withVoicePanel(
    (url, request, init) => {
      if (url.pathname === "/api/voice/cloud/keys")
        return Promise.resolve(Response.json({ openai: false, xai: false, openrouter: false }));
      if (url.pathname === "/api/voice/cloud/openrouter/sign-in")
        return Promise.resolve(
          Response.json({ authorizationUrl: "https://openrouter.ai/auth", state: "test-state" }),
        );
      if (url.pathname !== "/api/voice/cloud/openrouter/sign-in/code")
        return Promise.resolve(new Response(null, { status: 404 }));
      return new Request(request, init).json().then((body) => {
        codes.push(body);
        return new Response(null, { status: 204 });
      });
    },
    async (screen) => {
      const destination = screen.getByRole("combobox", { name: "받아쓰기 위치" });
      await destination.click();
      await page.getByRole("option", { name: "Laptop을(를) 통한 OpenRouter" }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "OpenRouter로 로그인" }).click();
      await dialog.getByLabelText("OpenRouter 코드").fill("test-code");
      await dialog.getByRole("button", { name: "완료" }).click();
      await expect.element(dialog).not.toBeInTheDocument();
      expect(codes).toEqual([{ state: "test-state", code: "test-code" }]);
      await expect.element(destination).toHaveTextContent("Laptop을(를) 통한 OpenRouter");
    },
    // OpenRouter asks for a pasted code only when it can't return to an https or localhost server.
    "http://192.0.2.1",
  );
});

it("confirms a read-aloud provider in its key dialog, after the key lookup", async () => {
  let finishLookup: () => void = () => {};
  const lookup = new Promise<void>((resolve) => {
    finishLookup = resolve;
  });
  const writes: unknown[] = [];
  const previous = getClientSettings().readAloud;
  await updateClientSettings({ readAloud: DEFAULT_READ_ALOUD_SETTINGS });
  try {
    await withVoicePanel(
      (url, request, init) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return lookup.then(() => Response.json({ openai: false, xai: false, openrouter: false }));
        if (url.pathname === "/api/voice/cloud/xai/key")
          return new Request(request, init).json().then((body) => {
            writes.push(body);
            return new Response(null, { status: 204 });
          });
        if (url.pathname === "/api/voice/synthesis/xai/models")
          return Promise.resolve(
            Response.json({
              ...EMPTY_SPEECH_SYNTHESIS_CATALOG,
              apiKeyProvider: "xai",
              defaultModel: "server-default",
              supportsModelSelection: true,
              models: [{ id: "server-default", name: "Server default", voices: [] }],
            }),
          );
        return null;
      },
      async (screen) => {
        const provider = screen.getByRole("combobox", { name: "소리 내어 읽기 제공자" });
        const dialog = page.getByRole("dialog");
        await provider.click();
        await page.getByRole("option", { name: "Laptop을(를) 통한 Grok TTS" }).click();
        await dialog.getByRole("button", { name: "취소" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(provider).toHaveTextContent("끔");
        await provider.click();
        await page.getByRole("option", { name: "Laptop을(를) 통한 Grok TTS" }).click();
        await expect.element(dialog.getByText(/API 키를 확인하는 중/)).toBeVisible();
        await expect
          .element(dialog.getByLabelText("xAI API 키", { exact: true }))
          .not.toBeInTheDocument();
        finishLookup();
        await dialog.getByLabelText("xAI API 키", { exact: true }).fill("test-speech-key");
        await dialog.getByRole("button", { name: "저장하고 사용" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        expect(writes).toEqual([{ key: "test-speech-key" }]);
        await expect.element(provider).toHaveTextContent("Laptop을(를) 통한 Grok TTS");
        await expect
          .element(screen.getByRole("combobox", { name: "소리 내어 읽기 모델" }))
          .toHaveValue("Server default");
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("shows a catalog transport failure instead of empty model controls", async () => {
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai", environmentId: id },
  });
  try {
    await withVoicePanel(
      (url) =>
        url.pathname === "/api/voice/synthesis/xai/models"
          ? Promise.resolve(new Response(null, { status: 500 }))
          : null,
      async (screen) => {
        await expect
          .element(
            screen.getByText(
              "음성 모델을 불러올 수 없습니다. 선택한 환경과 제공자 구성을 확인하세요.",
            ),
          )
          .toBeVisible();
        await expect
          .element(screen.getByRole("combobox", { name: "소리 내어 읽기 모델" }))
          .not.toBeInTheDocument();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

it("updates the read-aloud missing-key warning after saving and removing a key", async () => {
  let hasXaiKey = false;
  const previous = getClientSettings().readAloud;
  await updateClientSettings({
    readAloud: { ...DEFAULT_READ_ALOUD_SETTINGS, provider: "xai", environmentId: id },
  });
  try {
    await withVoicePanel(
      (url, request, init) => {
        if (url.pathname === "/api/voice/cloud/keys")
          return Promise.resolve(
            Response.json({ openai: false, xai: hasXaiKey, openrouter: false, elevenlabs: false }),
          );
        if (url.pathname === "/api/voice/cloud/xai/key")
          return new Request(request, init).json().then((body: { key: unknown }) => {
            hasXaiKey = body.key !== null;
            return new Response(null, { status: 204 });
          });
        if (url.pathname === "/api/voice/synthesis/xai/models")
          return Promise.resolve(
            Response.json({ ...EMPTY_SPEECH_SYNTHESIS_CATALOG, apiKeyProvider: "xai" }),
          );
        return null;
      },
      async (screen) => {
        const missingKey = screen.getByText(
          "Laptop에 xAI API 키가 없습니다. 키 버튼으로 추가하세요.",
        );
        const dialog = page.getByRole("dialog");
        await expect.element(missingKey).toBeVisible();

        await screen.getByRole("button", { name: "소리 내어 읽기 키 관리" }).click();
        await dialog.getByLabelText("xAI API 키", { exact: true }).fill("xai-speech-key");
        await dialog.getByRole("button", { name: "키 저장" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(missingKey).not.toBeInTheDocument();

        await screen.getByRole("button", { name: "소리 내어 읽기 키 관리" }).click();
        await dialog.getByRole("button", { name: "키 제거…" }).click();
        await dialog.getByRole("button", { name: "키 제거" }).click();
        await expect.element(dialog).not.toBeInTheDocument();
        await expect.element(missingKey).toBeVisible();
      },
    );
  } finally {
    await updateClientSettings({ readAloud: previous });
  }
});

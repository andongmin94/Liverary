import { it, expect, vi } from "vite-plus/test";
import { ProviderInstanceId } from "@liverary/contracts";
import { EnvironmentId, TextGeneratorError } from "@liverary/contracts";
import * as Runtime from "@liverary/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { testTextGeneratorModel } from "./textGenerators";

it("shows external errors verbatim and localizes only the generator's own HTTP status", async () => {
  using commands = vi.spyOn(Runtime, "runAtomCommand");
  const check = () =>
    testTextGeneratorModel(EnvironmentId.make("local"), ProviderInstanceId.make("custom"), "model");
  commands.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Settings"))));
  expect(await check()).toBe("Settings");
  commands.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(
        new TextGeneratorError({
          detail: "Custom rejected the API key: Settings rejected the API key.",
          http: { label: "Custom", status: 401, providerMessage: "Settings rejected the API key." },
        }),
      ),
    ),
  );
  expect(await check()).toBe("Custom에서 API 키를 거부했습니다: Settings rejected the API key.");
});

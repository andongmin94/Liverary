import { RegistryContext } from "@effect/atom-react";
import { BearerConnectionTarget } from "@liverary/client-runtime/connection";
import { EnvironmentId } from "@liverary/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { createRef, useImperativeHandle, useRef } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render, stubGlobal } from "../../../test/render";
import { m } from "../../i18n/messages";
import { hostEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentSession } from "../../state/session";
import { ComposerAttachButton } from "./ComposerAttachmentStrip";
import { pendingDraftWork } from "./pendingDraftWork";
import { useComposerLocalFileFallback } from "./useComposerLocalFileFallback";
import { useComposerFolders } from "./useComposerFolders";

const environmentId = EnvironmentId.make("saved-connection");

function AttachmentControl() {
  const { pickComposerFolder } = useComposerFolders({
    freezesEditor: false,
    environmentId,
    primaryEnvironmentId: null,
    gitCwd: null,
    attachmentTargetKeyRef: useRef("draft"),
    composerMountedRef: useRef(true),
    insertTextAtEnd: () => true,
    focusComposer: () => {},
  });
  return <ComposerAttachButton onOpenPicker={() => {}} onPickFolder={pickComposerFolder} />;
}

it.each([
  { host: environmentId, enabled: true, picker: true },
  { host: "another-host", enabled: true, picker: false },
  { host: environmentId, enabled: false, picker: false },
])(
  "offers folders for host $host with local environment enabled $enabled",
  async ({ host, enabled, picker }) => {
    using _desktop = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => enabled,
      getLocalEnvironmentBootstraps: () => [],
      getWindowZoomFactor: () => 1,
      pickFolder: async () => null,
    });
    const environment = { environmentId, label: "Saved host" };
    const registry = AtomRegistry.make({
      initialValues: [
        Atom.initialValue(hostEnvironmentIdAtom, host),
        Atom.initialValue(
          environmentSession.preparedConnectionValueAtom(environmentId),
          Option.some({
            ...environment,
            target: new BearerConnectionTarget({
              ...environment,
              connectionId: "saved-connection",
            }),
            httpBaseUrl: "http://192.168.1.20:3773",
            socketUrl: "ws://192.168.1.20:3773",
            httpAuthorization: null,
          }),
        ),
      ],
    });
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using _screen = await render(
      <RegistryContext value={registry}>
        <AttachmentControl />
      </RegistryContext>,
    );
    const name = picker ? m(msg("Attach files or a folder")) : m(msg("Attach files"));
    await expect.element(page.getByRole("button", { name, exact: true })).toBeVisible();
  },
);

it.each(["switch draft", "edit prompt"])(
  "rechecks the editor after an asynchronous local path conversion: %s",
  async (change) => {
    const converted = Promise.withResolvers<string>();
    using _desktop = stubGlobal("desktopBridge", {
      toLocalBackendPath: () => converted.promise,
    });
    const ref = createRef<ReturnType<typeof useComposerLocalFileFallback>>();
    const key = { current: "original-draft" };
    const prompt = { current: "before" };
    function Field() {
      const fallback = useComposerLocalFileFallback({
        runtimeMode: "full-access",
        runtimeModeCeilingDenial: undefined,
        runtimeModeLimits: [],
        canInsertComposerText: true,
        activePendingProgress: null,
        isLiteralPendingAnswer: true,
        resolveFolderTarget: () => ({ wslBackendId: "test" }),
        composerMountedRef: useRef(true),
        attachmentTargetKeyRef: key,
        promptRef: prompt,
        readLiveComposerSelection() {
          const end = prompt.current.length;
          return { start: end, end };
        },
        applyPromptReplacement(start, end, text) {
          prompt.current = prompt.current.slice(0, start) + text + prompt.current.slice(end);
          return true;
        },
      });
      useImperativeHandle(ref, () => fallback);
      return null;
    }
    await using _screen = await render(<Field />);
    const file = new File(["hello"], "a.txt");
    const entry = { file, path: "C:\\a.txt", fallbackError: "too large" };
    const original = key.current;
    const pending = ref.current!.insertLocalFileFallbackPaths([entry], {
      originTargetKey: original,
    });
    expect(pendingDraftWork.has(original)).toBe(true);
    if (change === "switch draft") key.current = "another-draft";
    prompt.current = "edited in between";
    converted.resolve("/mnt/c/a.txt");
    const result = await pending;
    expect(pendingDraftWork.has(original)).toBe(false);
    if (change === "switch draft") {
      expect(prompt.current).toBe("edited in between");
      expect(result).toEqual({ insertedCount: 0, failedEntries: [entry], draftLeft: true });
    } else {
      expect(prompt.current).toBe("edited in between /mnt/c/a.txt ");
      expect(result).toEqual({ insertedCount: 1, failedEntries: [] });
    }
  },
);

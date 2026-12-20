import { scopeThreadRef } from "@liverary/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@liverary/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { useThreadWorkspace } from "./useThreadWorkspace";

it("scopes first-turn workspace choices and a late checkout to their original environment", async () => {
  const id = ThreadId.make("same-thread");
  let finishCheckout: (() => void) | undefined;
  function Workspace({ environmentId }: { environmentId: EnvironmentId }) {
    const workspace = useThreadWorkspace({
      activeThread: { environmentId, id, branch: "main", worktreePath: null },
      composerDraftTarget: scopeThreadRef(environmentId, id),
      activeProject: null,
      activeProjectIsScratch: false,
      draftThread: null,
      isServerThread: true,
      isPreparingWorktree: false,
      envLocked: false,
      isGitRepo: true,
      currentGitBranch: "main",
      newWorktreesStartFromOrigin: false,
      multipleModels: false,
      scheduleComposerFocus: () => {},
    });
    return (
      <>
        <button
          type="button"
          onClick={() => {
            workspace.onEnvModeChangeStable("worktree");
            workspace.onStartFromOriginChange(true);
            finishCheckout = () => workspace.setPendingServerThreadBranch("release");
          }}
        >
          Prepare worktree
        </button>
        <button type="button" onClick={() => workspace.setPendingServerThreadBranch("feature")}>
          Choose feature
        </button>
        <button type="button" onClick={() => finishCheckout?.()}>
          Finish checkout
        </button>
        <output>
          {[workspace.sendEnvMode, workspace.activeThreadBranch, workspace.startFromOrigin].join(
            "/",
          )}
        </output>
      </>
    );
  }
  const view = (environment: string) => (
    <AppAtomRegistryProvider>
      <Workspace environmentId={EnvironmentId.make(environment)} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view("local"));
  const selection = page.getByRole("status");
  await page.getByRole("button", { name: "Prepare worktree" }).click();
  await expect.element(selection).toHaveTextContent("worktree/main/true");
  await screen.rerender(view("remote"));
  await expect.element(selection).toHaveTextContent("local/main/false");
  await page.getByRole("button", { name: "Choose feature" }).click();
  await expect.element(selection).toHaveTextContent("local/feature/false");
  await page.getByRole("button", { name: "Finish checkout" }).click();
  await expect.element(selection).toHaveTextContent("local/feature/false");
  await screen.rerender(view("local"));
  await expect.element(selection).toHaveTextContent("worktree/release/true");
});

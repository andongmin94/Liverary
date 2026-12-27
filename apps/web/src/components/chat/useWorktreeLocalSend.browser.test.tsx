import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { DraftId, readComposerDraft, useComposerDraftStore } from "../../composerDraftStore";
import { useWorktreeLocalSend } from "./useWorktreeLocalSend";

it.each(["restored", "while cancelling", "before resend", "settings changed"] as const)(
  "only resends the submitted worktree draft (%s)",
  async (when) => {
    const draftId = DraftId.make("local-retry-" + when);
    const store = useComposerDraftStore.getState();
    const set = (text: string) => store.setPrompt(draftId, text);
    set("submitted");
    const submittedDraftRef = { current: readComposerDraft(draftId) };
    set("");
    const cancel = Promise.withResolvers<boolean>();
    const sent: string[] = [];
    const changed = vi.fn();
    function Draft({ busy }: { busy: boolean }) {
      const workLocally = useWorktreeLocalSend({
        draftId,
        running: busy,
        cancel: () => cancel.promise,
        target: draftId,
        sendEnvMode: "local",
        canResend: !busy,
        submittedDraftRef,
        sendInFlightRef: { current: busy },
        isFeedbackInFlight: () => false,
        onSend: () => sent.push(readComposerDraft(draftId).prompt),
        onDraftChanged: changed,
      });
      return (
        <button type="button" onClick={workLocally}>
          Local
        </button>
      );
    }
    await using screen = await render(<Draft busy />);
    await userEvent.click(screen.getByRole("button"));
    await act(async () => {
      if (when === "while cancelling") set("new text");
      cancel.resolve(true);
      await cancel.promise;
    });
    if (when !== "while cancelling") set("submitted");
    if (when === "before resend") set("new text");
    if (when === "settings changed") store.setInteractionMode(draftId, "plan");
    await screen.rerender(<Draft busy={false} />);
    expect(sent).toEqual(when === "restored" ? ["submitted"] : []);
    expect(changed).toHaveBeenCalledTimes(when === "restored" ? 0 : 1);
    if (when === "while cancelling" || when === "before resend")
      expect(readComposerDraft(draftId).prompt).toBe("new text");
    if (when === "settings changed") store.setInteractionMode(draftId, null);
    set("");
  },
);

import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";
import { readComposerDraft, DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useComposerImagePersistence } from "./useComposerImagePersistence";

const image = (pixel: number) =>
  new File([new Uint8Array([pixel])], "image.png", { type: "image/png" });

it("keeps an older image read from overwriting the edited bytes under the same id", async () => {
  const target = DraftId.make("edit-during-persistence");
  const store = useComposerDraftStore.getState();
  using _draft = { [Symbol.dispose]: () => store.clearComposerContent(target) };
  const file = image(0);
  store.addImages(target, [
    {
      type: "image",
      id: "photo",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl: URL.createObjectURL(file),
    },
  ]);
  const read = FileReader.prototype.readAsDataURL;
  const resume = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  using reader = vi.spyOn(FileReader.prototype, "readAsDataURL");
  reader.mockImplementationOnce(function (this: FileReader, blob) {
    this.addEventListener("loadend", () => finished.resolve(), { once: true });
    void resume.promise.then(() => read.call(this, blob));
  });
  function DraftImages({ images }: { images: ReturnType<typeof readComposerDraft>["images"] }) {
    useComposerImagePersistence(target, images);
    return null;
  }
  await using screen = await render(<DraftImages images={readComposerDraft(target).images} />);
  // The store updates before the next render can clean up the original effect.
  expect(store.replaceImageFile(target, "photo", image(1))).toBe(true);
  await act(async () => {
    resume.resolve();
    await finished.promise;
  });
  expect(readComposerDraft(target).persistedAttachments).toEqual([]);
  const edited = "data:image/png;base64,AQ==";
  await screen.rerender(<DraftImages images={readComposerDraft(target).images} />);
  await vi.waitFor(() =>
    expect(readComposerDraft(target).persistedAttachments).toMatchObject([
      { id: "photo", dataUrl: edited },
    ]),
  );
});

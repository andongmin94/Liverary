import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ComposerImageThumbnail } from "./ComposerImageThumbnail";

it("keeps the local image until the square thumbnail decodes, then releases the blob URL", async () => {
  const canvas = new OffscreenCanvas(8, 4);
  canvas.getContext("2d")?.fillRect(0, 0, 8, 4);
  const file = new File([await canvas.convertToBlob()], "shot.png", { type: "image/png" });
  const decoded = Promise.withResolvers<void>();
  using _decode = vi
    .spyOn(HTMLImageElement.prototype, "decode")
    .mockReturnValueOnce(decoded.promise);
  await using screen = await render(
    <ComposerImageThumbnail file={file} alt="Shot" className="size-full" fallback={null} />,
  );
  const image = screen.getByAltText("Shot");
  await vi.waitFor(() => expect(image.element()).toHaveProperty("naturalWidth", 8));
  const localUrl = image.element().getAttribute("src");
  expect(localUrl).toMatch(/^blob:/);

  using revoke = vi.spyOn(URL, "revokeObjectURL");
  decoded.resolve();
  await vi.waitFor(() => expect(image.element()).toHaveProperty("naturalWidth", 4));
  expect(revoke).toHaveBeenCalledWith(localUrl);
});

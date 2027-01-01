import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerControl } from "./ComposerControl";
import "~/index.css";

it("keeps the warning and its controls usable as the composer narrows", async () => {
  const dismiss = vi.fn();
  const retry = vi.fn();
  const submit = vi.fn();
  const title = "Another tab edited this draft. Review changes before replacing the saved message.";
  const view = (width: number) => (
    <form
      style={{ width }}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <ComposerBannerStack
        items={[
          {
            id: "conflict",
            title,
            icon: null,
            variant: "warning",
            actions: <ComposerControl onClick={retry}>Retry</ComposerControl>,
            onDismiss: dismiss,
          },
        ]}
      />
    </form>
  );
  await using screen = await render(view(280));
  const details = screen.getByRole("button", { name: "전체 제목 표시: " + title });
  await expect.element(details).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(retry).toHaveBeenCalledOnce();
  await screen.rerender(view(1200));
  await expect.element(details).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "경고 닫기" }).click();
  expect(dismiss).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
});

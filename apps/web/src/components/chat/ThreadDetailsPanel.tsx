import { useState, type ComponentProps, lazy, Suspense } from "react";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import {
  resolveThreadDetailsOrder,
  resolveThreadDetailsVisibility,
  THREAD_DETAILS_ITEMS,
} from "./threadDetailsItems";
import { useClientSettings } from "../../hooks/useSettings";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import { Spinner } from "../ui/spinner";
import type { ThreadDetailsInput } from "./ThreadDetailsContents";

const ThreadDetailsContents = lazy(() =>
  trackRequiredChunkLoad(() => import("./ThreadDetailsContents")),
);

type ThreadDetailsPanelProps = ThreadDetailsInput &
  Pick<ComponentProps<typeof ThreadDetailsCard>, "anchor" | "handle">;

export function ThreadDetailsPanel({ anchor, handle, ...props }: ThreadDetailsPanelProps) {
  const visible = useClientSettings(resolveThreadDetailsVisibility);
  const order = useClientSettings(resolveThreadDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={anchor}
      handle={handle}
      contentKey={`${order.join()}:${THREAD_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join()}:${visible.changes}`}
      onContextMenu={(event) => {
        // Popups the card opens bubble here through React; they, fields, links, and selected text
        // keep their own menus.
        const target = event.target;
        const selection = event.currentTarget.ownerDocument.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        )
          return;
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => (
        <Suspense
          fallback={
            <div className="flex h-12 items-center justify-center">
              <Spinner size="md" />
            </div>
          }
        >
          <ThreadDetailsContents
            {...props}
            density={density}
            visible={visible}
            order={order}
            menuPosition={menuPosition}
            setMenuPosition={setMenuPosition}
          />
        </Suspense>
      )}
    </ThreadDetailsCard>
  );
}

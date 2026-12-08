import { useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { formatChatTimestampTooltip } from "../../timestampFormat";
import { scheduledRelativeLabel } from "./scheduledTasksSettings.logic";

// Use the label's minute tick because the compiler caches render-time Date.now() on the timestamp.
export function ScheduledRelativeLabel(props: { value: string | null; showAbsolute?: boolean }) {
  const gt = useGT();
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  if (!props.value) return gt`Not scheduled`;
  const formatted = formatChatTimestampTooltip(props.value, timestampFormat);
  if (!formatted) return gt`Not scheduled`;
  const relative = scheduledRelativeLabel(
    props.value,
    Date.parse(`${nowMinute}:00.000Z`),
    messages,
  );
  const absolute = gt`${{ timestamp: String(formatted) }} (this device’s time)`;
  return (
    <time dateTime={props.value}>
      {props.showAbsolute ? `${absolute} · ${relative}` : relative}
    </time>
  );
}

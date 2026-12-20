import type { ThreadSyncPhase } from "@liverary/client-runtime/state/threads";
import { msg } from "gt-react";
import { m as koreanMessages } from "~/i18n/messages";

import type { MessageResolver } from "./i18n/messages";

export function threadSyncLabel(
  phase: ThreadSyncPhase,
  resolve: MessageResolver = koreanMessages,
): string {
  switch (phase) {
    case "loading":
      return resolve(msg("Loading messages..."));
    case "syncing":
      return resolve(msg("Syncing messages..."));
    case "failed":
      return resolve(msg("Could not sync messages"));
  }
}

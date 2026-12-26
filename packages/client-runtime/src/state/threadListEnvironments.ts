import type { ServerProvider } from "@liverary/contracts/server";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "displayName" | "accentColor"
>;

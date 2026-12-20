import { type ServerProvider } from "@liverary/contracts";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "displayName" | "accentColor"
>;

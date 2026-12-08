import { type ServerProvider } from "@t3tools/contracts";

export type ThreadListProvider = Pick<
  ServerProvider,
  "instanceId" | "driver" | "enabled" | "displayName" | "accentColor"
>;

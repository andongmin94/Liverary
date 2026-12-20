import { msg, type Msg } from "gt-react";
import { m } from "../../i18n/messages";
import type { TerminalAgentStatus } from "@liverary/contracts";
const terminalAgentStates: Record<TerminalAgentStatus["state"], Msg | string> = {
  working: msg("Working"),
  blocked: msg("Blocked"),
  idle: msg({ context: "sidebarCopy.ts" })`Idle`,
  unknown: msg({ context: "sidebarCopy.ts" })`Unknown`,
};

export function terminalAgentStateLabel(state: TerminalAgentStatus["state"]): string {
  return m(terminalAgentStates[state]);
}

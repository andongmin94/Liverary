import { describe, expect, it } from "vite-plus/test";

import {
  LIVERARY_MCP_TOOL_NAMES,
  resolveLiveraryMcpSummaryAction,
  resolveLiveraryMcpToolPresentation,
} from "./liveraryMcpToolPresentation.ts";

describe("resolveLiveraryMcpToolPresentation", () => {
  it("recognizes every Liverary tool across provider prefixes and completion suffixes", () => {
    for (const tool of LIVERARY_MCP_TOOL_NAMES) {
      const presentation = resolveLiveraryMcpToolPresentation(tool);
      expect(presentation?.logo, tool).toBe("liverary");
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveLiveraryMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveLiveraryMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

describe("resolveLiveraryMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveLiveraryMcpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveLiveraryMcpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveLiveraryMcpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveLiveraryMcpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(resolveLiveraryMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveLiveraryMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

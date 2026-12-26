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
        "mcp__liverary__",
        "liverary.",
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "liverary-direct.",
        "mcp__liverary_direct__",
        "liverary/",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "mcp_liverary_",
        "liverary:",
        "mcp_liverary_",
        "T3 Code ",
        "liverary · ",
      ]) {
        expect(resolveLiveraryMcpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveLiveraryMcpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });
});

it("keeps showing calls recorded under the names used through 2.3.1", () => {
  const presentation = resolveLiveraryMcpToolPresentation("liverary_thread_read");
  for (const recorded of [
    "t3_thread_read",
    "mcp__t3-code__t3_thread_read",
    "t3-code.t3_thread_read",
    "Run mcp_liverary_t3_thread_read".slice(4),
  ]) {
    expect(resolveLiveraryMcpToolPresentation(recorded), recorded).toEqual(presentation);
  }
});

describe("resolveLiveraryMcpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(
      resolveLiveraryMcpSummaryAction("mcp__liverary__liverary_queue", { action: "list" }),
    ).toBe("queue-list");
    expect(resolveLiveraryMcpSummaryAction("liverary_queue", { action: "edit" })).toBe(
      "queue-edit",
    );
    expect(resolveLiveraryMcpSummaryAction("liverary_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveLiveraryMcpSummaryAction("liverary_thread_configure", {})).toBe(
      "thread-configuration",
    );
    expect(resolveLiveraryMcpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveLiveraryMcpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});

import { describe, expect, it } from "vite-plus/test";

import { summarizeLiveraryToolCalls, type LiveraryToolSummaryCall } from "./liveraryToolSummary.ts";

function completed(input: unknown, output?: unknown): LiveraryToolSummaryCall {
  return { input, output, outcome: "completed" };
}

describe("summarizeLiveraryToolCalls", () => {
  it("excludes failed and unfinished sends even if the provider reports completed", () => {
    const calls: LiveraryToolSummaryCall[] = [
      completed({ threadId: "success" }, { messageId: "ok", threadId: "success" }),
      completed(
        { threadId: "failed" },
        { isError: true, structuredContent: { threadId: "failed" } },
      ),
      completed({ threadId: "failed" }, [
        { type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure" }) },
      ]),
      { input: { threadId: "cancelled" }, output: undefined, outcome: "unfinished" },
    ];
    expect(summarizeLiveraryToolCalls("thread-send", calls)).toEqual({
      label: "Sent 1 message to 1 thread",
      failedCount: 2,
    });
    expect(summarizeLiveraryToolCalls("thread-send", [calls[1]!])).toEqual({
      label: "Tried to send 1 message to 1 thread",
      failedCount: 1,
    });
  });

  it("does not confuse a child's failure or wait timeout with failure of the orchestration call", () => {
    const failedChild = { taskId: "task-1", status: "failed", summary: "command not found" };
    expect(
      summarizeLiveraryToolCalls("delegate", [
        completed({}, failedChild),
        completed({}, failedChild),
      ]),
    ).toEqual({
      label: "Delegated 1 task",
      failedCount: 0,
    });
    expect(
      summarizeLiveraryToolCalls(
        "task-status",
        Array.from({ length: 4 }, () => completed({ taskId: "task-1" }, failedChild)),
      ).label,
    ).toBe("Checked task status 4 times");
    expect(
      summarizeLiveraryToolCalls("thread-wait", [
        completed({ threadId: "thread-1" }, { threadId: "thread-1", timedOut: true }),
      ]),
    ).toEqual({
      label: "Waited on 1 thread",
      failedCount: 0,
    });
  });

  it("keeps failed computer actions out of the completed control count", () => {
    const denied = completed(
      { action: "click", snapshotId: "snapshot-a", target: { elementIndex: 3 } },
      { _tag: "ComputerError", message: "Computer control is disabled." },
    );
    expect(
      summarizeLiveraryToolCalls("computer", [
        completed({ app: "pid:41" }, { snapshotId: "snapshot-a" }),
        denied,
      ]),
    ).toEqual({ label: "Used computer controls 1 time", failedCount: 1 });
    expect(summarizeLiveraryToolCalls("computer", [denied])).toEqual({
      label: "Tried to use computer controls 1 time",
      failedCount: 1,
    });
  });
});

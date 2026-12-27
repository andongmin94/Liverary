import { expect, it } from "vite-plus/test";
import { makeAgentTerminals } from "./agentTerminals.ts";

it("projects the final output once and retains only terminal metadata across turns", () => {
  const terminals = makeAgentTerminals();
  const frame = {
    sessionUpdate: "terminal_update",
    terminalId: "one",
    command: "git status",
    output: { data: Buffer.from("open").toString("base64") },
  } as const;
  terminals.update("a", frame, null);
  terminals.update("b", frame, null);
  const exit = {
    sessionUpdate: "terminal_update",
    terminalId: "one",
    exitStatus: { exitCode: 0 },
  } as const;
  expect(terminals.update("a", exit, null).state.output).toBe("open");
  expect(terminals.read("a", "one")).toMatchObject({
    command: "git status",
    exitStatus: { exitCode: 0 },
    outputBytes: 0,
    output: "",
  });
  expect(terminals.read("b", "one")?.output).toBe("open");
  expect(terminals.update("a", exit, null).keepOutput).toBe(true);
});
it("evicts closed terminals without losing active, linked or listed work", () => {
  const waiting = makeAgentTerminals();
  const roster = [{ type: "terminal", terminalId: "waiting" }] as const;
  waiting.rememberEmbeddedTerminals(
    { sessionId: "a", terminalIds: ["waiting"], toolCallId: "initial" },
    roster,
  );
  for (let i = 0; i < 256; i++) {
    const id = String(i);
    waiting.rememberEmbeddedTerminals(
      { sessionId: "a", terminalIds: [id], toolCallId: id },
      roster,
    );
    waiting.update(
      "a",
      { sessionUpdate: "terminal_update", terminalId: id, exitStatus: { exitCode: 0 } },
      roster,
    );
  }
  expect(
    waiting.update(
      "a",
      { sessionUpdate: "terminal_update", terminalId: "waiting", exitStatus: { exitCode: 0 } },
      roster,
    ).toolCallIds,
  ).toEqual(new Set(["initial"]));

  const terminals = makeAgentTerminals();
  const background = [{ type: "terminal", terminalId: "background" }] as const;
  const close = (terminalId: string) =>
    terminals.update(
      "a",
      { sessionUpdate: "terminal_update", terminalId, command: "cmd", exitStatus: { exitCode: 0 } },
      background,
    );
  terminals.update(
    "a",
    { sessionUpdate: "terminal_update", terminalId: "active", command: "running" },
    background,
  );
  terminals.rememberEmbeddedTerminals({
    sessionId: "a",
    terminalIds: ["linked"],
    toolCallId: "tool",
  });
  close("background");
  close("linked");
  close("old");
  for (let i = 0; i < 256; i++) close(String(i));
  expect(terminals.read("a", "old")).toBeUndefined();
  expect(terminals.read("a", "active")?.command).toBe("running");
  expect(terminals.read("a", "background")?.exitStatus).toEqual({ exitCode: 0 });
  expect(terminals.embeddedTerminalCommands("a", "tool")).toEqual(["cmd"]);
  expect(terminals.read("a", "255")?.command).toBe("cmd");
  const link = (id: string) =>
    terminals.rememberEmbeddedTerminals({
      sessionId: "a",
      toolCallId: "tool-" + id,
      terminalIds: [id],
    });
  link("active");
  for (let i = 0; i < 256; i++) {
    link("closed-" + i);
    close("closed-" + i);
  }
  expect(terminals.embeddedTerminalCommands("a", "tool-active")).toEqual(["running"]);
  expect(close("active").toolCallIds).toEqual(new Set(["tool-active"]));
  expect(terminals.read("a", "closed-0")).toBeUndefined();
  for (let i = 0; i < 257; i++) {
    const terminalId = "live-" + i;
    link(terminalId);
    terminals.update(
      "a",
      { sessionUpdate: "terminal_update", terminalId, command: "working" },
      null,
    );
  }
  expect(close("live-0").toolCallIds).toEqual(new Set(["tool-live-0"]));
});

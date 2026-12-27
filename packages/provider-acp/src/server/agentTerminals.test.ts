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
});

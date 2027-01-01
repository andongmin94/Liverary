import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@liverary/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@liverary/contracts/baseSchemas";
import { ProviderInstanceId } from "@liverary/contracts/providerInstance";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/liverary", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/liverary",
      env: expect.arrayContaining([
        { name: "LIVERARY_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "LIVERARY_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    for (const prefix of ["> `old\n>\n> ", "- foo `old\n- ", "[docs](https://x/`foo) then "]) {
      expect(acpUnnamedTextEndsInsideCode(prefix + "`hello")).toBe(true);
      expect(acpUnnamedTextEndsInsideCode(prefix + "`hello world`")).toBe(false);
    }
    for (const start of ["Use `first", "- Use `first", "> Use `first", "Use ``first"]) {
      for (const newline of ["\n", "\r\n"]) {
        expect(acpUnnamedTextEndsInsideCode(start + newline)).toBe(true);
        expect(acpUnnamedTextEndsInsideCode(start + newline + "  " + newline)).toBe(false);
      }
    }
    expect(acpUnnamedTextEndsInsideCode("> `first\n> second")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("> `first\n> ")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("> `first\n> \n")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n````sh\necho foo\n```")).toBe(true);
    for (const gap of ["\n\n", "\r\n\r\n"]) {
      const history = ("Read `file.ts`." + gap).repeat(100);
      expect(acpUnnamedTextEndsInsideCode(history + "Done")).toBe(false);
      expect(acpUnnamedTextEndsInsideCode(history + "Next `file")).toBe(true);
      expect(acpUnnamedTextEndsInsideCode("```ts" + gap + "let x")).toBe(true);
      expect(acpUnnamedTextEndsInsideCode("- list" + gap + "    continue `file")).toBe(true);
    }
    for (const gap of ["\n \n", "\r\n\t\r\n"]) {
      for (const prefix of ["x < y", "```ts\nx\n```", "~~~sh\nx\n~~~"]) {
        expect(acpUnnamedTextEndsInsideCode(prefix + gap + "Next `value")).toBe(true);
        expect(acpUnnamedTextEndsInsideCode(prefix + gap + "Next `value`")).toBe(false);
      }
      for (const prefix of ["````ts\nx\n```", "~~~\nx\n~~~ extra", "- ```sh\n  x"]) {
        expect(acpUnnamedTextEndsInsideCode(prefix + gap + "  still open")).toBe(true);
      }
      expect(acpUnnamedTextEndsInsideCode("```ts\nx\n```\u00a0" + gap + "not closed")).toBe(true);
      expect(acpUnnamedTextEndsInsideCode("<!--" + gap + "Next `value")).toBe(false);
    }
    expect(acpUnnamedTextEndsInsideCode("Use ``a ` tick")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("> ~~~ts\n> code\n\nnew paragraph")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("- ~~~ts\n  text\n  ~~~\nUse `config")).toBe(true);
    for (const [open, close] of [
      ["> ~~~ts\n> const a=1;", "\n> ~~~"],
      ["- ~~~ts\n  const a=1;", "\n  ~~~"],
      ["> 1. ```ts\n>    const a=1;\n", " >    ```"],
    ] as const) {
      expect(acpUnnamedTextEndsInsideCode(open)).toBe(true);
      expect(acpUnnamedTextEndsInsideCode(open + close)).toBe(false);
    }
  });
});

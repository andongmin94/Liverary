import { describe, expect, it } from "vite-plus/test";

import {
  adoptLegacyServiceEnvironment,
  serviceEnvironmentFor,
  serviceUnitBaseDirOf,
} from "./serviceProtocol.ts";

describe("adoptLegacyServiceEnvironment", () => {
  const legacy = {
    T3CODE_HOME: "/srv/liverary",
    T3CODE_LAN: "false",
    T3_BOOT_SERVICE_UNIT: "t3code.service",
  };
  const renamed = {
    LIVERARY_HOME: "/srv/liverary",
    LIVERARY_LAN: "false",
    LIVERARY_BOOT_SERVICE_UNIT: "t3code.service",
  };

  it.each([
    {
      name: "a server under an old launcher",
      command: "serve",
      env: { ...legacy, T3_SERVICE_LAUNCHER_CONTEXT: "{}" },
      expected: { ...renamed, LIVERARY_SERVICE_LAUNCHER_CONTEXT: "{}" },
    },
    {
      name: "a launcher started by an old unit",
      command: "__service-launcher",
      env: legacy,
      expected: renamed,
    },
    {
      name: "a command in T3 Code's terminal",
      command: "serve",
      env: { T3CODE_HOME: "/home/user/.t3" },
      expected: { T3CODE_HOME: "/home/user/.t3" },
    },
  ])("renames only what a Liverary service passed: $name", ({ command, env, expected }) => {
    const environment: NodeJS.ProcessEnv = { ...env };
    adoptLegacyServiceEnvironment(environment, command);
    expect(environment).toEqual(expected);
  });
});

it("gives a rolled-back server the names it reads", () => {
  const env = { PATH: "/bin", LIVERARY_HOME: "/srv", LIVERARY_SERVICE_LAUNCHER_CONTEXT: "{}" };
  expect(serviceEnvironmentFor(env, "2.3.1")).toMatchObject({
    ...env,
    T3CODE_HOME: "/srv",
    T3_SERVICE_LAUNCHER_CONTEXT: "{}",
  });
  expect(serviceEnvironmentFor(env, "2.4.0")).toBe(env);
});

it.each([
  "Environment=T3CODE_HOME=/srv/liverary",
  "Environment=LIVERARY_HOME=/srv/liverary",
  "<key>T3CODE_HOME</key>\n<string>/srv/liverary</string>",
])("finds the home in %j", (unit) => {
  expect(serviceUnitBaseDirOf(unit)).toBe("/srv/liverary");
});

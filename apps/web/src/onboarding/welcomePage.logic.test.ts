import {
  ProjectId,
  resolveProviderInstanceEnabled,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@liverary/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupWelcomeAgents, turnedOnInstance } from "./welcomePage.logic";

function provider(name: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name.toLowerCase()),
    driver: ProviderDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerProvider) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerProvider>) => entries.map(nameOf);
const allowAll = () => true;

describe("groupWelcomeAgents", () => {
  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        provider("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        provider("Kiro"),
        provider("Pi", { enabled: false, status: "disabled" }),
        provider("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("Claude"),
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have this one ready; it must not count as a set-up agent.
        { ...provider("Replay"), instanceId: ProviderInstanceId.make("devReplay") },
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, and Antigravity first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(name, { driver: ProviderDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: ProviderInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: ProviderInstanceId.make("claudeAgent") }),
        provider("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });

  it("uses this computer's settings and keeps agents that failed to load with the found ones", () => {
    const settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides"> = {
      providerInstances: {
        [ProviderInstanceId.make("pi")]: {
          driver: ProviderDriverKind.make("pi"),
        },
        [ProviderInstanceId.make("codex_work")]: {
          driver: ProviderDriverKind.make("codex"),
        },
      },
      projectSettingsOverrides: {
        [ProjectId.make("project-a")]: {
          providerInstances: { [ProviderInstanceId.make("pi")]: { enabled: true } },
        },
      },
    };
    const groups = groupWelcomeAgents(
      [
        // The server checks Pi because project A turns it on; new projects still cannot use it.
        provider("Pi"),
        provider("Broken", {
          enabled: false,
          installed: false,
          status: "error",
          availability: "unavailable",
          unavailableReason: "Invalid config for instance 'broken'.",
        }),
        // The default Codex heads the page, so the second account is listed with the found agents.
        provider("Codex", {
          driver: ProviderDriverKind.make("codex"),
          auth: { status: "unauthenticated" },
        }),
        // Signed in and healthy, but the server knows this CLI version is broken.
        provider("Codex_Work", {
          driver: ProviderDriverKind.make("codex"),
          compatibilityAdvisory: {
            status: "broken",
            message: "Update Codex to 0.170 or later.",
            recommendedVersion: "0.170.0",
            recommendedRange: null,
          },
        }),
      ],
      settings,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Broken", "Codex_Work"]);
    expect(names(groups.available)).toEqual(["Pi"]);
    expect(groups.readyCount).toBe(0);
    expect(groups.checking).toBe(false);
  });

  it("leaves out agents the computer's policy does not allow, ready or not", () => {
    const groups = groupWelcomeAgents(
      [provider("Kiro"), provider("Blocked")],
      undefined,
      nameOf,
      (entry) => entry.driver !== "blocked",
    );

    expect(names(groups.found)).toEqual(["Kiro"]);
    expect(groups.readyCount).toBe(1);
  });

  it("reports checking before the computer has sent its providers", () => {
    expect(groupWelcomeAgents(undefined, undefined, nameOf, allowAll)).toEqual({
      checking: true,
      readyCount: 0,
      firstClass: [],
      found: [],
      available: [],
    });
  });
});

describe("turnedOnInstance", () => {
  it("turns an agent on even when older settings keep it off inside its config", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    expect(resolveProviderInstanceEnabled(turnedOnInstance({ driver: antigravity }))).toBe(true);
    const migrated = turnedOnInstance({
      driver: antigravity,
      config: { enabled: false, binaryPath: "antigravity" },
    });
    expect(resolveProviderInstanceEnabled(migrated)).toBe(true);
    expect(migrated.config).toEqual({ enabled: true, binaryPath: "antigravity" });
  });
});

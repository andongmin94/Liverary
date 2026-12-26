import type { DesktopBridge, DesktopCliCommandState } from "@liverary/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";

import { type BootErrorEnvironment, buildErrorReport, resolveTriageCommand } from "./bootError";

const desktopWith = (getState: () => Promise<DesktopCliCommandState>) =>
  ({ cliCommand: { getState } }) as unknown as DesktopBridge;

const notOnPath = (launcherPath: string | null): DesktopCliCommandState => ({
  supported: launcherPath !== null,
  installedPath: null,
  onPath: false,
  launcherPath,
});

describe("resolveTriageCommand", () => {
  it("uses the desktop launcher even when liverary is on PATH", async () => {
    const onPath = { ...notOnPath("/home/me/.liverary/bin/liverary"), onPath: true };
    await expect(resolveTriageCommand(desktopWith(async () => onPath))).resolves.toBe(
      "/home/me/.liverary/bin/liverary triage",
    );
    await expect(
      resolveTriageCommand(desktopWith(async () => notOnPath("/home/me/.liverary/bin/liverary"))),
    ).resolves.toBe("/home/me/.liverary/bin/liverary triage");
  });

  it("offers no command without a usable desktop launcher", async () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(resolveTriageCommand(undefined)).resolves.toBeNull();
    await expect(resolveTriageCommand({} as DesktopBridge)).resolves.toBeNull();
    await expect(
      resolveTriageCommand(desktopWith(async () => notOnPath(null))),
    ).resolves.toBeNull();
    const staleWindowsPathEntry = { ...notOnPath(null), supported: true, onPath: true };
    await expect(
      resolveTriageCommand(desktopWith(async () => staleWindowsPathEntry)),
    ).resolves.toBeNull();
    await expect(
      resolveTriageCommand(desktopWith(() => Promise.reject(new Error("ipc closed")))),
    ).resolves.toBeNull();
  });

  it("in WSL-only mode runs the Windows launcher whatever the distro's PATH says", async () => {
    const launcher = "C:\\Users\\me\\.liverary\\bin\\liverary.cmd";
    for (const onPath of [false, true]) {
      const state = { ...notOnPath(launcher), onPath, wslDistro: "Ubuntu" };
      await expect(resolveTriageCommand(desktopWith(async () => state))).resolves.toBe(
        `${launcher} triage`,
      );
    }
  });
});

const environment: BootErrorEnvironment = {
  version: "1.2.14",
  channel: "stable",
  surface: "web",
  platform: "MacIntel",
  userAgent: "Test",
  time: "2026-10-26T00:00:00.000Z",
};

describe("buildErrorReport", () => {
  it("drops hosts and tokens from URLs in the error", () => {
    const error = new TypeError(
      "Failed to fetch dynamically imported module: http://studio.tail1234.ts.net:3773/assets/a.js?pair=SECRET#token=SECRET",
      {
        cause: new Error(
          "ws://studio.tail1234.ts.net:3773/ws?token=SECRET closed, main-a.js?sig=SECRET",
        ),
      },
    );
    error.stack = `TypeError: ${error.message}\n    at http://studio.tail1234.ts.net:3773/src/main.tsx?t=1:10:5`;
    const report = buildErrorReport(error, environment);
    expect(report).not.toContain("SECRET");
    expect(report).not.toContain("tail1234");
    expect(report).toContain("module: /assets/a.js\n    at /src/main.tsx:10:5");
    expect(report).toContain("Caused by: Error: /ws closed, main-a.js");
    expect(report).toContain("Version: 1.2.14");
  });
});

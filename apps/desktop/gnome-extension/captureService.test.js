import { expect, it } from "vite-plus/test";
import { CaptureService, CLIENT_NAMES } from "./captureService.js";

function fixture(overrides = {}) {
  let snapshots = 0;
  const options = {
    getNameOwner: async (name) => (name === CLIENT_NAMES[0] ? ":1.23" : null),
    isAvailable: () => true,
    takeSnapshot: async () => {
      snapshots++;
      return "pixels";
    },
    ...overrides,
  };
  return { service: new CaptureService(options), snapshots: () => snapshots };
}

it.each([
  ["io.github.andongmin94.liverary.SnapShot", true],
  ["io.github.andongmin94.liverary.Development.SnapShot", true],
  ["com.t3tools.T3Code.SnapShot", false],
  ["com.t3tools.T3Code.Development.SnapShot", false],
  ["io.github.andongmin94.t3custom.SnapShot", false],
  ["io.github.andongmin94.t3custom.Development.SnapShot", false],
])("checks the owner of %s before taking a snapshot (allowed: %s)", async (clientName, allowed) => {
  const { service, snapshots } = fixture({
    getNameOwner: async (name) => (name === clientName ? ":1.23" : null),
  });
  await expect(service.capture(":1.99")).rejects.toThrow("Only Liverary");
  expect(snapshots()).toBe(0);
  if (allowed) {
    expect(await service.capture(":1.23")).toBe("pixels");
    expect(snapshots()).toBe(1);
  } else {
    await expect(service.capture(":1.23")).rejects.toThrow("Only Liverary");
    expect(snapshots()).toBe(0);
  }
});

it("rejects locked and non-Wayland sessions without taking a screenshot", async () => {
  const { service, snapshots } = fixture({ isAvailable: () => false });
  await expect(service.capture(":1.23")).rejects.toThrow("unavailable");
  expect(snapshots()).toBe(0);
});

it("prepares focus/effects only after pixels and identity have been captured", async () => {
  const events = [];
  const snapshot = { png: "pixels", metadata: "captured-window" };
  const { service } = fixture({
    getProcessId: async () => {
      events.push("caller-pid");
      return 42;
    },
    takeSnapshot: async () => {
      events.push("snapshot");
      return snapshot;
    },
    beginFeedback: (sender, pid, captured, options) => {
      expect([sender, pid, captured, options]).toEqual([
        ":1.23",
        42,
        snapshot,
        { flash: true, animate: true },
      ]);
      events.push("feedback");
      return true;
    },
  });
  expect(await service.capture(":1.23", { flash: true, animate: true })).toEqual({
    ...snapshot,
    animationStarted: true,
  });
  expect(events).toEqual(["caller-pid", "snapshot", "feedback"]);
});

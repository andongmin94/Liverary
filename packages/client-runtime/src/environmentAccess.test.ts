import { EnvironmentId, type AuthAccessSnapshot } from "@liverary/contracts";
import { describe, expect, it } from "vite-plus/test";
import { createdPairingLinkEnded, resolveAccessEnvironmentId } from "./environmentAccess.ts";
describe("direct pairing", () => {
  const primary = EnvironmentId.make("primary");
  const remote = EnvironmentId.make("remote");
  const environments = [
    { environmentId: primary, connected: false },
    { environmentId: remote, connected: true },
  ];
  it("keeps a selected machine when it is listed and falls back to the primary or a connected machine", () => {
    const pick = (selected: EnvironmentId | null, primaryEnvironmentId: EnvironmentId | null) =>
      resolveAccessEnvironmentId({ environments, primaryEnvironmentId, selected });
    expect(pick(remote, primary)).toBe(remote);
    expect(pick(EnvironmentId.make("gone"), primary)).toBe(primary);
    expect(pick(null, null)).toBe(remote);
    expect(
      resolveAccessEnvironmentId({ environments: [], selected: null, primaryEnvironmentId: null }),
    ).toBeNull();
  });
  it("ignores snapshots from before creation, then observes revocation or expiry", () => {
    const snapshot: AuthAccessSnapshot = { pairingLinks: [], clientSessions: [] };
    const link = { staleSnapshot: snapshot, id: "test", expiresAt: "2026-10-01T12:00:00Z" };
    const until = Date.parse(link.expiresAt);
    expect(createdPairingLinkEnded(link, snapshot, until - 1)).toBe(false);
    expect(createdPairingLinkEnded(link, { ...snapshot }, until - 1)).toBe(true);
    expect(createdPairingLinkEnded(link, null, until)).toBe(true);
  });
});

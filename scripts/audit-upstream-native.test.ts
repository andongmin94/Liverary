import { describe, expect, it } from "vite-plus/test";
import { auditNativeBuild } from "./audit-upstream-native.ts";

const release = ".github/workflows/release.yml";
const build = "apps/desktop/scripts/build-apple-speech.mjs";
const swift = "native/apple-speech/AppleSpeech.swift";
const target = '["-target", "arm64-apple-macos26.0"]';

function workflow(runner: string, verifyRunner = runner) {
  return [
    "jobs:",
    "  desktop_mac_arm64:",
    "    uses: ./.github/workflows/release-desktop.yml",
    "    with:",
    "      platform: mac",
    "      arch: arm64",
    "      runner: " + runner,
    "      verify_runner: " + verifyRunner,
    "      launch_check: true",
    "  desktop_win_x64:",
    "    uses: ./.github/workflows/release-desktop.yml",
    '    with: { platform: win, arch: x64, runner: "ubuntu-24.04", verify_runner: "windows-2025" }',
  ].join("\n");
}

const readTree = (files: Record<string, string>) => (path: string) => files[path] ?? "";

describe("native release prerequisites", () => {
  it("flags the Apple Speech deployment target on the old macOS verification host", () => {
    const upstream = { [release]: workflow("blacksmith-12vcpu-macos-26"), [build]: target };
    const fork = { ...upstream, [release]: workflow("macos-26", "macos-15") };
    const result = auditNativeBuild([swift], Object.keys(fork), readTree(fork), readTree(upstream));
    expect(result.required.join("\n")).toContain("macos-15");
    expect(result.required.join("\n")).toContain("macOS 26.0");
    expect(result.changed).toEqual([swift]);
    expect(result.upstreamRunners.join("\n")).toContain("blacksmith-12vcpu-macos-26");
    expect(result.forkRunners.join("\n")).toContain("windows-2025");
    expect(result.macTargets.join("\n")).toContain(build);
  });

  it.each(["macos-26", "macos-latest", "self-hosted"])(
    "leaves differing or unversioned runners for review when verification uses %s",
    (runner) => {
      const upstream = { [release]: workflow("blacksmith-12vcpu-macos-26"), [build]: target };
      const fork = { ...upstream, [release]: workflow("macos-15", runner) };
      const result = auditNativeBuild(
        [release],
        Object.keys(fork),
        readTree(fork),
        readTree(upstream),
      );
      expect(result.required).toEqual([]);
      expect(result.forkRunners.join("\n")).toContain(runner);
    },
  );

  it("skips reading either release tree for unrelated changes", () => {
    const read = () => {
      throw new Error("unexpected revision read");
    };
    expect(auditNativeBuild(["README.md"], [build, release], read, read).changed).toEqual([]);
  });
});

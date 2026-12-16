import { describe, expect, it } from "vite-plus/test";

import { localizeSourceControlGuidance, localizeStorageCleanupReason } from "./settingsCopy";

describe("storage cleanup reasons", () => {
  it.each([
    "No thread uses this folder",
    "Worktree could not be fully inspected",
    "Settled for 1 day",
    "Inactive for 3 of 1 day",
    "Submodule has uncommitted changes hidden from git status (a.ts)",
    "Has local files (note.md)",
    "Removed 1 rotated log",
    "Git metadata at C:\\repo\\.git could not be deleted: EPERM",
  ])("translates %s", (reason) => {
    expect(localizeStorageCleanupReason(reason)).toMatch(/[가-힣]/);
  });
});

describe("source control authentication guidance", () => {
  it.each([
    [
      "Every GitHub host gh is signed in to is turned off in Settings → Source control & issues.",
      "소스 제어 및 이슈",
    ],
    ["Using the token saved in Settings; it overrides GH_TOKEN and the gh login.", "GH_TOKEN"],
    ["Signed in with Example GitHub App.", "Example GitHub App"],
    [
      "GitHub refused the token saved in Settings. Replace or remove it in Settings → Source control & issues.",
      "소스 제어 및 이슈",
    ],
    [
      "GitHub refused the Example GitHub App sign-in. Sign in again in Settings → Source control & issues.",
      "Example GitHub App",
    ],
    [
      "GitHub refused the token in GITHUB_TOKEN. Replace it, or unset it to use `gh auth login`.",
      "GITHUB_TOKEN",
    ],
  ])("translates app guidance without rewriting external identifiers in %s", (text, retained) => {
    expect(localizeSourceControlGuidance(text, undefined)).toBe(text);
    const detail = localizeSourceControlGuidance(text, "app");
    expect(detail).toMatch(/[가-힣]/);
    expect(detail).toContain(retained);
  });
});

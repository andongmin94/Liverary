import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const branding = vi.hoisted(() => ({ APP_VERSION: "0.0.34" }));
vi.mock("./branding", () => branding);

import { resolveVersionMismatch } from "./versionSkew";

const MISMATCH_HINT =
  "버전이 일치하지 않습니다. 클라이언트와 서버를 같은 Liverary 버전으로 맞춰 보세요.";

describe("versionSkew", () => {
  beforeEach(() => {
    branding.APP_VERSION = "0.0.34";
  });

  it("returns a mismatch when the server is behind the client", () => {
    expect(resolveVersionMismatch("0.0.33")).toEqual({
      clientVersion: "0.0.34",
      serverVersion: "0.0.33",
      hint: MISMATCH_HINT,
    });
  });

  it("does not warn when the server is ahead of the client", () => {
    expect(resolveVersionMismatch("0.0.35")).toBeNull();
    expect(resolveVersionMismatch("9.9.9")).toBeNull();
  });

  it("does not warn when a development and a stable build share a core version", () => {
    expect(resolveVersionMismatch("0.0.34-dev.1")).toBeNull();

    branding.APP_VERSION = "0.0.34-dev.1";
    expect(resolveVersionMismatch("0.0.34")).toBeNull();
  });

  // regression: #7579 versions were compared as strings, not semver
  it("treats a development server built past the client as ahead, not skew", () => {
    expect(resolveVersionMismatch("0.0.35-dev.1")).toBeNull();
  });

  it("still warns when a development client outruns the server by a release", () => {
    branding.APP_VERSION = "0.0.35-dev.1";

    expect(resolveVersionMismatch("0.0.34")).toEqual({
      clientVersion: "0.0.35-dev.1",
      serverVersion: "0.0.34",
      hint: MISMATCH_HINT,
    });
  });
});

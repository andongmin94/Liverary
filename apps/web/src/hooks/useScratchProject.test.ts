import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { createScratchProjectActions } from "./useScratchProject";
import type { EnvironmentProject } from "@liverary/client-runtime/state/shell";
import { ProjectId } from "@liverary/contracts";
import * as Effect from "effect/Effect";
import { projectEnvironment } from "../state/projects";

const local = "local" as EnvironmentId;
const remote = "remote" as EnvironmentId;
const other = "other" as EnvironmentId;

function scratchEnvironment(environmentId: EnvironmentId, scratchWorkspaceRoot: string | null) {
  return {
    environmentId,
    connection: { phase: "connected" },
    serverConfig: { scratchWorkspaceRoot },
  } as never;
}

function actions(
  primary: EnvironmentId | null,
  localRoot: string | null,
  remoteRoot: string | null = "/remote/scratch",
) {
  const environments = [
    scratchEnvironment(local, localRoot),
    scratchEnvironment(remote, remoteRoot),
    scratchEnvironment(other, "/other/scratch"),
  ];
  const input = {
    environments: () => environments,
    primaryEnvironmentId: () => primary,
    registry: AtomRegistry.make(),
    handleNewThread: async () => null,
    readRouteHref: () => "/",
  };
  return createScratchProjectActions(input);
}

describe("scratchEnvironmentId", () => {
  it("prefers the primary environment over the one on screen", () => {
    expect(actions(local, "/local/scratch").scratchEnvironmentId(remote)).toBe(local);
    expect(actions(local, "/local/scratch").scratchEnvironmentId(null)).toBe(local);
  });
});

it.each([false, true])(
  "opens a prepared scratch draft only while its requesting route is current (navigated: %s)",
  async (navigated) => {
    const route = { href: "/local/thread-original" };
    const project: EnvironmentProject = {
      id: ProjectId.make("scratch"),
      environmentId: remote,
      title: "No project",
      workspaceRoot: "/remote/scratch",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-11-16T00:00:00.000Z",
      updatedAt: "2026-11-16T00:00:00.000Z",
    };
    let resolvePrepared!: (value: EnvironmentProject) => void;
    const prepared = new Promise<EnvironmentProject>((resolve) => {
      resolvePrepared = resolve;
    });
    using _openScratch = vi
      .spyOn(projectEnvironment.openScratch, "run")
      .mockReturnValue(Effect.promise(() => prepared));
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const input = {
      environments: () => [scratchEnvironment(remote, project.workspaceRoot)],
      primaryEnvironmentId: () => remote,
      registry,
      handleNewThread: async () => {
        route.href = "/draft/scratch";
        return null;
      },
      readRouteHref: () => route.href,
    };
    const scratch = createScratchProjectActions(input);

    const opening = scratch.startScratchThread(remote);
    if (navigated) route.href = "/other/thread-selected";
    resolvePrepared(project);
    await opening;

    expect(route.href).toBe(navigated ? "/other/thread-selected" : "/draft/scratch");
  },
);

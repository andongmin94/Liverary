import { lazyRouteComponent } from "@tanstack/react-router";

export const WorkspaceShell = lazyRouteComponent(
  () => import("./components/WorkspaceShell"),
  "WorkspaceShell",
);

export const ThreadRouteView = lazyRouteComponent(
  () => import("./components/ThreadRouteView"),
  "ThreadRouteView",
);

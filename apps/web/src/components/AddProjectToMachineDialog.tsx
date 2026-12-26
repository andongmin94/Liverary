import type { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { ScopedProjectRef } from "@liverary/contracts/environment";
import { lazy, Suspense } from "react";
import { create } from "zustand";
import { readProject, subscribeProject } from "../state/entities";

export interface AddProjectToMachineRequest {
  readonly projectRef: ScopedProjectRef;
  readonly targetEnvironmentId: EnvironmentId | null;
  readonly onReady?: (target: ScopedProjectRef) => void;
}

const useRequest = create<{ request: AddProjectToMachineRequest | null; session: number }>(() => ({
  request: null,
  session: 0,
}));

let endRequestWithProject: (() => void) | null = null;

/** Opens the dialog that clones a project onto another connected machine. */
export function openAddProjectToMachine(request: AddProjectToMachineRequest) {
  if (readProject(request.projectRef) === null) return;
  endRequestWithProject?.();
  // The request ends when its project goes away, so a project that comes back
  // later cannot reopen a dialog nobody asked for.
  endRequestWithProject = subscribeProject(request.projectRef, (project) => {
    if (project === null) close(request);
  });
  useRequest.setState((state) => ({ request, session: state.session + 1 }));
}

function close(request: AddProjectToMachineRequest) {
  if (useRequest.getState().request !== request) return false;
  endRequestWithProject?.();
  endRequestWithProject = null;
  useRequest.setState({ request: null });
  return true;
}

const AddProjectToMachineForm = lazy(() => import("./AddProjectToMachineForm"));

export function AddProjectToMachineDialogHost() {
  const request = useRequest((state) => state.request);
  const session = useRequest((state) => state.session);
  return request ? (
    <Suspense fallback={null}>
      <AddProjectToMachineForm key={session} request={request} close={() => close(request)} />
    </Suspense>
  ) : null;
}

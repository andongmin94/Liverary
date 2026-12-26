import { useThreadTitle } from "../../state/threadTitles";
import { useEnvironmentLabel } from "../../state/environments";
import { resolveThreadOrigin } from "@liverary/client-runtime/thread-origin";
import { scopeThreadRef } from "@liverary/client-runtime/environment";
import type { EnvironmentThreadShell, ThreadOutline } from "@liverary/client-runtime/state/shell";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@liverary/client-runtime/state/subagentRuntime";
import { useMessages } from "gt-react";
import { useQuietThreadProjection } from "../../state/entities";

export function useThreadParent(
  thread: EnvironmentThreadShell | undefined,
  projection: ThreadOutline | null,
  environmentId: EnvironmentThreadShell["environmentId"],
) {
  const messages = useMessages();
  // Only workflow scripts need their parent's full projection for the coordinator row.
  const workflowParentId = projection && workflowOpeningParentThreadId(projection);
  const workflowParent = useQuietThreadProjection(
    thread && workflowParentId ? scopeThreadRef(thread.environmentId, workflowParentId) : null,
  );
  const workflowOpening =
    projection && workflowParentId
      ? resolveWorkflowOpening(
          {
            thread: projection.thread,
            messages: projection.messages,
            parentSubagents: workflowParent?.projection.subagents ?? null,
          },
          messages,
        )
      : null;

  const delegatedFrom = thread?.delegatedFrom ?? null;
  const origin = thread
    ? resolveThreadOrigin(
        {
          lineage: thread.lineage,
          forkedFrom: thread.forkedFrom,
          delegatedFrom,
          workflowRun: thread.workflowRun,
          launchedFrom: projection?.thread.launchedFrom ?? null,
        },
        environmentId,
      )
    : null;
  const originRef = origin === null || origin.kind === "workflow" ? null : origin.ref;
  const originTitle = useThreadTitle(originRef, environmentId);
  // Named beside the thread when it is on another machine.
  const originEnvironmentId =
    delegatedFrom?.environmentId ??
    (originRef !== null && originRef.environmentId !== environmentId
      ? originRef.environmentId
      : null);
  const originEnvironmentLabel = useEnvironmentLabel(originEnvironmentId);
  return {
    originRef,
    originTitle,
    originEnvironmentId,
    originEnvironmentLabel,
    origin,
    workflowOpening,
    isSubagentThread: thread?.lineage.relationshipToParent === "subagent" || delegatedFrom != null,
  };
}

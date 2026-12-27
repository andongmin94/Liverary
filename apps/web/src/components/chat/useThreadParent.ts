import { useThreadTitle } from "../../state/threadTitles";
import { useEnvironmentLabel } from "../../state/environments";
import { resolveThreadOrigin } from "@liverary/client-runtime/thread-origin";
import { scopeThreadRef, scopedThreadKey } from "@liverary/client-runtime/environment";
import type { EnvironmentThreadShell, ThreadOutline } from "@liverary/client-runtime/state/shell";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@liverary/client-runtime/state/subagentRuntime";
import { useGT, useMessages } from "gt-react";
import { useNavigate } from "@tanstack/react-router";
import type { SideChatParentPanel } from "~/lib/sideChatPane";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useQuietThreadProjection } from "../../state/entities";

export function useThreadParent(
  thread: EnvironmentThreadShell | undefined,
  projection: ThreadOutline | null,
  environmentId: EnvironmentThreadShell["environmentId"],
  parentPanel: SideChatParentPanel | undefined,
  openRelatedThread: (
    threadId: EnvironmentThreadShell["id"],
    env: EnvironmentThreadShell["environmentId"],
  ) => void,
) {
  const gt = useGT();
  const navigate = useNavigate();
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
  const originLink = (() => {
    if (origin === null) return null;
    if (origin.kind === "workflow") {
      const { environmentId: env, runId: run, workflow, step } = origin.run;
      const title = `${workflow} · ${step}`;
      return {
        kind: origin.kind,
        title,
        description: gt`Open workflow run: ${{ title }}`,
        open: (): void => void navigate({ to: "/workflows", search: { env, run } }),
      };
    }
    const { ref } = origin;
    const isSource = origin.kind === "fork" || origin.kind === "launched";
    const title =
      originTitle || origin.title?.trim() || (isSource ? gt`Source thread` : gt`Parent thread`);
    // Embedded, the parent is the view around it.
    const showsOrigin =
      (parentPanel !== undefined && origin.kind === "side-chat") ||
      (parentPanel !== undefined && scopedThreadKey(parentPanel.hostRef) === scopedThreadKey(ref));
    return {
      kind: origin.kind,
      title,
      description:
        origin.kind === "fork"
          ? gt`Forked from ${{ title }}`
          : origin.kind === "launched"
            ? gt`Started by ${{ title }}`
            : gt`Open parent thread: ${{ title }}`,
      ...(originEnvironmentId !== null
        ? { environmentLabel: originEnvironmentLabel ?? thread?.linkOrigin?.label ?? "" }
        : {}),
      ...(showsOrigin
        ? {}
        : {
            open: (): void => void openRelatedThread(ref.threadId, ref.environmentId),
          }),
    };
  })();
  const openOriginStable = useStableCallback(() => originLink?.open?.());
  // A fork names its source where it branched off, and a launch in its first message.
  const timelineOriginLink =
    originLink === null || originLink.kind === "fork" || originLink.kind === "launched"
      ? null
      : {
          title: originLink.title,
          sideChat: originLink.kind === "side-chat",
          ...("environmentLabel" in originLink
            ? { environmentLabel: originLink.environmentLabel }
            : {}),
          ...(originLink.kind === "workflow"
            ? { relation: { label: gt`Step of the workflow run`, actionLabel: gt`Open run` } }
            : {}),
          ...(originLink.open === undefined ? {} : { open: openOriginStable }),
        };
  return {
    originRef,
    originEnvironmentLabel,
    originLink,
    openOriginStable,
    timelineOriginLink,
    workflowOpening,
    isSubagentThread: thread?.lineage.relationshipToParent === "subagent" || delegatedFrom != null,
  };
}

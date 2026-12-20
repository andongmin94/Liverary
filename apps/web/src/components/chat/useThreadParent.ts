import { useNavigate } from "@tanstack/react-router";
import { scopeThreadRef } from "@liverary/client-runtime/environment";
import type { EnvironmentThreadShell, ThreadStructure } from "@liverary/client-runtime/state/shell";
import {
  resolveWorkflowOpening,
  workflowOpeningParentThreadId,
} from "@liverary/client-runtime/state/subagentRuntime";
import type { ScopedThreadRef } from "@liverary/contracts";
import { useGT, useMessages } from "gt-react";
import { resolveThreadOpenRoute, type SideChatParentPanel } from "../../lib/sideChatPane";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { buildThreadRouteParams } from "../../threadRoutes";

export function useThreadParent(
  thread: EnvironmentThreadShell | undefined,
  projection: ThreadStructure | null,
  panel: SideChatParentPanel | undefined,
) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const view = useOwnerWindow();
  const sideChat = thread?.lineage.sideChat === true;
  const subagent = thread?.lineage.relationshipToParent === "subagent";
  const parentId = thread?.lineage.parentThreadId;
  const localParent =
    thread && parentId && (sideChat || subagent)
      ? scopeThreadRef(thread.environmentId, parentId)
      : null;
  const workflow = thread?.workflowRun;
  const delegated = thread?.delegatedFrom;
  const remoteParent =
    delegated && !localParent && !workflow
      ? scopeThreadRef(delegated.environmentId, delegated.threadId)
      : null;
  const parent = useQuietThreadShell(localParent ?? remoteParent);
  const source = useEnvironment(delegated?.environmentId ?? null);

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

  const openThread = (ref: ScopedThreadRef) => () => {
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  };
  const parentThreadLink = (() => {
    if (localParent) {
      const title = parent?.title ?? gt`Parent thread`;
      const embeddedInParent =
        panel !== undefined &&
        (sideChat ||
          (panel.hostRef.environmentId === localParent.environmentId &&
            panel.hostRef.threadId === localParent.threadId));
      return {
        title,
        ...(sideChat ? { sideChat: true } : {}),
        ...(embeddedInParent
          ? {}
          : {
              open: openThread(
                sideChat
                  ? localParent
                  : resolveThreadOpenRoute(localParent, parent, view !== window),
              ),
            }),
      };
    }
    if (workflow) {
      return {
        title: `${workflow.workflow} · ${workflow.step}`,
        relation: { label: gt`Step of the workflow run`, actionLabel: gt`Open run` },
        open: () => {
          void navigate({
            to: "/workflows",
            search: { env: workflow.environmentId, run: workflow.runId },
          });
        },
      };
    }
    if (!delegated || !remoteParent) return null;
    return {
      title: parent?.title ?? delegated.title,
      environmentLabel: source?.label ?? thread?.linkOrigin?.label ?? "",
      ...(source ? { open: openThread(remoteParent) } : {}),
    };
  })();
  // The header can open a subagent's parent in this environment only.
  const headerParentThreadLink =
    localParent && subagent
      ? { threadId: localParent.threadId, title: parent?.title ?? gt`Parent thread` }
      : null;
  return {
    parentThreadLink,
    headerParentThreadLink,
    workflowOpening,
    delegatedEnvironmentLabel: source?.label,
    isSubagentThread: subagent || delegated != null,
  };
}

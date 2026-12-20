import type {
  OrchestrationV2AppThread,
  CommandId,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import { threadToolOverridesEqual } from "@liverary/shared/agentTools";
import type * as DateTime from "effect/DateTime";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import type { ProviderSwitchPlanV2 } from "./ProviderSwitchService.ts";
import type { ThreadMutationCommand } from "./threadMutation.ts";

export const FRESH_CONTEXT_DETACH_REASON = "Started a fresh session.";
export const SELECTION_DETACH_REASON = "Provider or model selection changed.";

export function threadSessionChangeReason(
  thread: OrchestrationV2AppThread,
  command: ThreadMutationCommand,
  workspaceChanged: boolean,
) {
  switch (command.type) {
    case "thread.archive":
      return "Thread archived.";
    case "thread.settle":
      return "Thread settled.";
    case "thread.workspace.move":
      // A repaired project folder can leave the stored path unchanged while sessions still run in the old folder.
      return "Workspace changed.";
    case "thread.metadata.update":
      return workspaceChanged ? "Workspace changed." : null;
    case "thread.runtime-mode.set":
      return "Runtime mode changed.";
    case "thread.tool-overrides.set":
      return threadToolOverridesEqual(command.toolOverrides, thread.toolOverrides)
        ? null
        : "Tools changed.";
    case "thread.model-selection.set":
    case "provider.switch":
      return SELECTION_DETACH_REASON;
    default:
      return null;
  }
}

export function isLiveSession(session: OrchestrationV2ProviderSession) {
  return session.status !== "stopped" && session.status !== "error";
}

export function sessionsReleasedForTurn(
  sessions: ReadonlyArray<OrchestrationV2ProviderSession>,
  switchPlan: ProviderSwitchPlanV2 | null,
  freshContextThread: OrchestrationV2ProviderThread | undefined,
) {
  const release = sessions.filter(
    (session) =>
      isLiveSession(session) && switchPlan?.releaseProviderSessionIds.includes(session.id),
  );
  // One-thread sessions keep the old conversation alive across a fresh start.
  const freshSessionId = freshContextThread?.providerSessionId;
  if (freshSessionId != null && !switchPlan?.releaseProviderSessionIds.includes(freshSessionId)) {
    const old = sessions.find((session) => session.id === freshSessionId);
    if (
      old &&
      isLiveSession(old) &&
      !old.capabilities.sessions.supportsMultipleProviderThreadsPerSession
    ) {
      release.push(old);
    }
  }
  return release;
}

export function planSessionDetach({
  command: { commandId, threadId },
  session,
  now,
  reason,
  disposition,
}: {
  readonly command: { readonly commandId: CommandId; readonly threadId: ThreadId };
  readonly session: OrchestrationV2ProviderSession;
  readonly now: DateTime.Utc;
  readonly reason: string | undefined;
  readonly disposition?:
    | "revoke-credential"
    | { readonly thread: OrchestrationV2ProviderThread; readonly runId: RunId }
    | undefined;
}) {
  const event = {
    type: "provider-session.detached",
    threadId,
    driver: session.driver,
    providerInstanceId: session.providerInstanceId,
    occurredAt: now,
    payload: {
      providerSessionId: session.id,
      detachedAt: now,
      ...(reason === undefined ? {} : { reason }),
    },
  } satisfies UnallocatedDomainEvent;
  const effect = {
    id: `effect:${commandId}:provider-session.detach:${session.id}`,
    commandId,
    threadId,
    request: {
      type: "provider-session.detach",
      providerSessionId: session.id,
      ...(reason === undefined ? {} : { detail: reason }),
      ...(disposition === "revoke-credential"
        ? { revokeMcpCredential: true }
        : disposition?.thread.providerSessionId === session.id
          ? { handoffProviderThread: disposition.thread, handoffRunId: disposition.runId }
          : {}),
    },
  } satisfies PendingOrchestrationEffectV2;
  return { event, effect };
}

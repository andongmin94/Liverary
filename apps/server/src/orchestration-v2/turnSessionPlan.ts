import type {
  ModelSelection,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ThreadProjection,
  ProviderSessionId,
} from "@liverary/contracts";
import { modelSelectionsEqual } from "@liverary/shared/model";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { sessionsReleasedForTurn } from "./providerSessionDetach.ts";

interface TurnSessionInput {
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "providerThreads" | "providerSessions"
  >;
  readonly activeProviderThread: OrchestrationV2ProviderThread | undefined;
  readonly modelSelection: ModelSelection;
  readonly freshContext: boolean;
  readonly source: "direct" | "scheduled" | "queued";
}

export const makeTurnSessionPlan = Effect.gen(function* () {
  const providerSessions = yield* ProviderSessionManagerV2;
  const providerSwitchService = yield* ProviderSwitchServiceV2;

  // Detaching kills background work running inside the provider process.
  // Probe even with an empty roster: Claude's native subagents never reach
  // pendingBackgroundTasks. Sessions shared across threads probe per thread.
  const sessionHasBackgroundWork = Effect.fn("Orchestrator.sessionHasBackgroundWork")(function* (
    detaching: OrchestrationV2ThreadProjection["providerSessions"][number],
    providerThreads: OrchestrationV2ThreadProjection["providerThreads"],
    options?: { readonly includeDetachedCommands?: boolean },
  ) {
    const session = yield* providerSessions
      .get(detaching.id)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) return false;
    const runtime = session.value;
    const probes =
      !detaching.capabilities.sessions.supportsMultipleProviderThreadsPerSession &&
      runtime.hasPendingBackgroundWork !== undefined
        ? [runtime.hasPendingBackgroundWork]
        : providerThreads.flatMap((providerThread) =>
            providerThread.providerSessionId === detaching.id &&
            runtime.hasPendingBackgroundWorkForThread !== undefined
              ? [runtime.hasPendingBackgroundWorkForThread(providerThread)]
              : [],
          );
    if (options?.includeDetachedCommands && runtime.hasRunningDetachedCommand)
      probes.push(runtime.hasRunningDetachedCommand);
    for (const probe of probes) {
      // A failed probe cannot confirm that the work ended.
      if (yield* probe.pipe(Effect.catchCause(() => Effect.succeed(true)))) return true;
    }
    return false;
  });

  const planTurnSessions = Effect.fn("Orchestrator.planTurnSessions")(function* ({
    projection,
    activeProviderThread,
    modelSelection,
    freshContext,
    source,
  }: TurnSessionInput) {
    // The picker can move ahead of the native conversation. Classify a switch
    // against the account that owns the native thread and its history.
    const isProviderSwitch =
      activeProviderThread !== undefined &&
      activeProviderThread.providerInstanceId !== modelSelection.instanceId;
    const selectionChanged =
      source === "queued" &&
      !modelSelectionsEqual(projection.thread.modelSelection, modelSelection);
    const switchPlan =
      isProviderSwitch || selectionChanged
        ? yield* providerSwitchService.plan({
            projection: isProviderSwitch
              ? {
                  ...projection,
                  thread: {
                    ...projection.thread,
                    modelSelection: {
                      ...projection.thread.modelSelection,
                      instanceId: activeProviderThread.providerInstanceId,
                    },
                  },
                }
              : projection,
            targetModelSelection: modelSelection,
          })
        : null;
    const restart = !freshContext && switchPlan?.transition.type === "restart_and_resume";
    const resumeFrom =
      restart &&
      switchPlan.instanceChanged &&
      activeProviderThread !== undefined &&
      activeProviderThread.nativeThreadRef !== null
        ? activeProviderThread
        : undefined;
    const sessionsToDetach: OrchestrationV2ProviderSession[] = [];
    const blockedSessionIds: ProviderSessionId[] = [];
    for (const session of sessionsReleasedForTurn(
      projection.providerSessions,
      switchPlan,
      freshContext ? activeProviderThread : undefined,
    )) {
      if (!(yield* sessionHasBackgroundWork(session, projection.providerThreads))) {
        sessionsToDetach.push(session);
        continue;
      }
      // A handoff or an automatic fresh start can leave the busy session running.
      // Resuming its native thread must wait. A direct fresh start needs the user's Stop.
      if (restart || (freshContext && source === "direct")) {
        blockedSessionIds.push(session.id);
        if (source !== "queued") break;
      }
    }
    return {
      isProviderSwitch,
      selectionChanged,
      switchPlan,
      resumeFrom,
      sessionsToDetach,
      blockedSessionIds,
    };
  });

  return { sessionHasBackgroundWork, planTurnSessions };
});

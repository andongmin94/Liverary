import type { makeRunStopCommands } from "./runStopCommands.ts";
import { latestRestartContinuation } from "./RestartBackgroundNote.ts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import {
  isOrchestrationV2RunTerminal,
  isOrchestrationV2WorkActive,
  type CommandId,
  type ThreadId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2Subagent,
  isDelegatedAppThread,
  isProviderNativeSubagentThread,
  ORCHESTRATION_V2_ACTIVE_RUN_STATUSES as ACTIVE_RUN_STATUSES,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
} from "@liverary/contracts";

import {
  backgroundWorkHoldsCompletion,
  derivePendingBackgroundWork,
} from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import {
  latestExecutedRun,
  latestRootProviderFailure,
  usageLimitBlockedRun,
  usageLimitRecoveryResetAt,
} from "@liverary/shared/orchestrationV2ThreadError";
import { builtInSourceControlDefinitions } from "@liverary/source-control-definitions/registry";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  threadPullRequestsOf,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import {
  mapDispatchError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorThreadMovedError,
  OrchestratorSubagentThreadReadOnlyError,
} from "./OrchestratorErrors.ts";
import type { ProjectionRecordFilter, ProjectionStoreV2Shape } from "./ProjectionStore.ts";
import type { ThreadMutationCommand } from "./threadMutation.ts";

/** Unfinished runs (including queued) or open requests block moving a thread to another project. */
export function threadHasUnfinishedWork(records: {
  readonly runs: ReadonlyArray<{ readonly status: string }>;
  readonly runtimeRequests: ReadonlyArray<{ readonly status: string }>;
}): boolean {
  return (
    records.runs.some((run) => !isOrchestrationV2RunTerminal(run.status)) ||
    records.runtimeRequests.some((request) => request.status === "pending")
  );
}

export const hasRunningDelegatedTasks = (subagents: ReadonlyArray<OrchestrationV2Subagent>) =>
  subagents.some(
    (task) =>
      task.origin === "app_owned" &&
      task.childThreadId !== null &&
      isOrchestrationV2WorkActive(task.status),
  );

export const refuseMovedThread = Effect.fnUntraced(function* (
  command: { readonly commandId: CommandId; readonly threadId: ThreadId },
  handoff: OrchestrationV2ThreadProjection["thread"]["handoff"],
) {
  if (handoff?.state === "departing" || handoff?.state === "departed") {
    return yield* new OrchestratorThreadMovedError({
      commandId: command.commandId,
      threadId: command.threadId,
      label: handoff.label,
      state: handoff.state,
    });
  }
});

export const unfinishedThreadWork = {
  runStatuses: ["queued", ...ACTIVE_RUN_STATUSES],
  runtimeRequestStatuses: ["pending"],
} as const satisfies ProjectionRecordFilter;

const latestExecution = {
  runStatuses: [],
  includeLatestExecutedRun: true,
} as const satisfies ProjectionRecordFilter;

export function rejectThreadMutation(command: ThreadMutationCommand, cause: string) {
  return new OrchestratorDispatchError({
    commandId: command.commandId,
    commandType: command.type,
    cause,
  });
}

function validateLink(url: string | undefined, command: ThreadMutationCommand) {
  if (url && !builtInSourceControlDefinitions.parseChangeRequestUrl(url)) {
    return rejectThreadMutation(
      command,
      "Only GitHub pull requests and GitLab merge requests can be linked or watched.",
    );
  }
}

export const validateThreadMutation = Effect.fn("Orchestrator.validateThreadMutation")(function* (
  store: ProjectionStoreV2Shape,
  thread: OrchestrationV2AppThread,
  command: ThreadMutationCommand,
) {
  const { threadId } = command;
  const reject = (cause: string) => rejectThreadMutation(command, cause);
  if (thread.deletedAt !== null) return yield* reject(`Thread ${threadId} is deleted.`);
  switch (command.type) {
    case "thread.issue.link":
      if (!builtInSourceControlDefinitions.find(command.tracker)) {
        return yield* reject("Only GitHub and GitLab issues can be linked.");
      }
      return;
    case "thread.pull-request.link": {
      const error = validateLink(command.url, command);
      if (error) return yield* error;
      return;
    }
    case "thread.pull-request.watch": {
      if (!command.watching) return;
      const url =
        command.link?.url ??
        threadPullRequestsOf(thread).find((link) => threadPullRequestKeysEqual(link, command))?.url;
      const error = validateLink(url, command);
      if (error) return yield* error;
      if (isProviderNativeSubagentThread(thread)) {
        return yield* new OrchestratorSubagentThreadReadOnlyError({
          commandId: command.commandId,
          threadId,
        });
      }
      if (
        thread.settledOverride === "settled" ||
        thread.settledAt !== null ||
        thread.archivedAt !== null
      ) {
        return yield* reject(
          `Thread ${threadId} is settled or archived and cannot watch pull requests.`,
        );
      }
      if (thread.lineage.relationshipToParent === "subagent") {
        return yield* reject(
          `Thread ${threadId} is a subagent; its parent thread watches pull requests.`,
        );
      }
      // An agent's watch can race Stop. Users can still opt in after stopping.
      if (command.link?.source === "agent") {
        const { runs } = yield* store
          .getThreadRecords(threadId, ["runs"], latestExecution)
          .pipe(mapDispatchError(command));
        const latest = latestExecutedRun(runs);
        if (
          latest !== null &&
          (yield* store.hasRunInterruptRequest(threadId, latest.id).pipe(mapDispatchError(command)))
        ) {
          return yield* reject(`Thread ${threadId} was stopped.`);
        }
      }
      return;
    }
    case "thread.metadata.update": {
      const error = validateLink(command.linkedPullRequest?.url, command);
      if (error) return yield* error;
      if (
        command.expectedWorktreePath !== undefined &&
        command.expectedWorktreePath !== thread.worktreePath
      ) {
        return yield* reject(
          `Thread ${threadId} worktree changed before the metadata update could be applied.`,
        );
      }
      if (command.expectedBranch !== undefined && command.expectedBranch !== thread.branch) {
        return yield* reject(
          `Thread ${threadId} branch changed before the metadata update could be applied.`,
        );
      }
      if (
        command.expectedEmpty === true &&
        ((yield* store.getMessageCount(threadId).pipe(mapDispatchError(command))) > 0 ||
          (yield* store.getRunCount(threadId).pipe(mapDispatchError(command))) > 0)
      ) {
        return yield* reject(`Thread ${threadId} is no longer empty.`);
      }
      return;
    }
    case "thread.archive":
      if (thread.archivedAt !== null)
        return yield* reject(`Thread ${threadId} is already archived.`);
      return;
    case "thread.unarchive":
      if (thread.archivedAt === null) return yield* reject(`Thread ${threadId} is not archived.`);
      return;
    case "thread.settle":
    case "thread.unsettle":
    case "thread.snooze":
    case "thread.unsnooze":
    case "thread.auto-settle.set":
    case "thread.pin":
    case "thread.unpin":
    case "thread.pin.reorder":
    case "thread.active.reorder":
    case "thread.pull-request.sync":
      if (thread.archivedAt !== null) return yield* reject(`Thread ${threadId} is archived.`);
      // Reordering after an unpin would restore the cleared pin.
      if (command.type === "thread.pin.reorder" && thread.pinnedAt == null) {
        return yield* reject(`Thread ${threadId} is not pinned and cannot be reordered.`);
      }
      if (
        command.type === "thread.active.reorder" &&
        (thread.pinnedAt != null || thread.settledOverride === "settled")
      ) {
        return yield* reject(`Thread ${threadId} is not active and cannot be reordered.`);
      }
  }
});

export const validateLimitRecovery = Effect.fn("Orchestrator.validateLimitRecovery")(function* (
  store: ProjectionStoreV2Shape,
  thread: OrchestrationV2AppThread,
  command: Extract<ThreadMutationCommand, { type: "thread.metadata.update" }>,
  now: DateTime.Utc,
) {
  const { threadId, limitRecovery } = command;
  if (limitRecovery == null) return;
  const resetMs = Date.parse(limitRecovery.resetAt);
  if (limitRecovery.snooze === true && resetMs <= DateTime.toEpochMillis(now)) {
    return yield* rejectThreadMutation(
      command,
      "The reset time has passed. Retry the thread manually.",
    );
  }
  if (thread.settledOverride === "settled") {
    return yield* rejectThreadMutation(
      command,
      "The thread is settled. Un-settle it to resume at the reset.",
    );
  }
  const { runs, turnItems, runtimeRequests } = yield* store
    .getThreadRecords(threadId, ["runs", "runtimeRequests", "turnItems"], {
      ...latestExecution,
      turnItemTypes: ["error"],
      runtimeRequestStatuses: ["pending"],
    })
    .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
  const run = usageLimitBlockedRun(runs, turnItems, null);
  const failureRuns =
    run?.usageLimitContinuationOfRunId === undefined
      ? runs
      : (yield* store
          .getThreadRecords(threadId, ["runs"], { runStatuses: ["failed"] })
          .pipe(mapDispatchError(command))).runs;
  const resetAt = usageLimitRecoveryResetAt(run, failureRuns, turnItems);
  if (
    !Number.isFinite(resetMs) ||
    thread.archivedAt !== null ||
    run?.id !== limitRecovery.runId ||
    resetAt !== limitRecovery.resetAt ||
    runtimeRequests.length > 0
  ) {
    return yield* rejectThreadMutation(
      command,
      "The provider limit changed before recovery could be configured.",
    );
  }
});

/** How long automatic settlement waits for a queued turn to start. */
export const QUEUED_TURN_START_GRACE_MS = 2 * 60 * 1_000;

export const prepareAutomaticSettlement = Effect.fn("Orchestrator.prepareAutomaticSettlement")(
  function* (
    store: ProjectionStoreV2Shape,
    command: Extract<OrchestrationV2Command, { type: "thread.auto-settle" }>,
    serverSettings: Pick<ServerSettingsService["Service"], "getSettings">,
    restartBlocksAutoSettlement: Effect.Success<
      ReturnType<typeof makeRunStopCommands>
    >["restartBlocksAutoSettlement"],
  ) {
    const { threadId } = command;
    // A new event or an explicit override supersedes the sweep snapshot.
    const { thread, runs, runtimeRequests } = yield* store
      .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
        runtimeRequestStatuses: ["pending"],
        // A cancelled continuation can still own a pending restart effect.
        runStatuses: ["queued", "cancelled"],
        includeLatestExecutedRun: true,
      })
      .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    if (
      thread.settledOverride === "settled" ||
      (thread.settledOverride === "active" &&
        (command.settledAt === undefined ||
          thread.snoozedUntil == null ||
          DateTime.isLessThanOrEqualTo(thread.snoozedUntil, yield* DateTime.now))) ||
      DateTime.toEpochMillis(thread.updatedAt) > DateTime.toEpochMillis(command.snapshotAt)
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} changed before automatic settlement.`,
      });
    }
    if (runtimeRequests.length > 0) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The thread is waiting for a runtime request.",
      });
    }
    const latest = latestExecutedRun(runs);
    // latestExecutedRun skips a continuation cancelled by another restart before it started.
    if (
      latest !== null &&
      (yield* restartBlocksAutoSettlement(latestRestartContinuation(runs, latest)).pipe(
        mapDispatchError(command),
      ))
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "The thread is waiting for a restart continuation.",
      });
    }
    if (
      isDelegatedAppThread(thread) &&
      latest?.status === "failed" &&
      latest.providerInstanceId === thread.providerInstanceId
    ) {
      const { turnItems } = yield* store
        .getThreadRecords(thread.id, ["turnItems"], {
          turnItemTypes: ["error"],
          turnItemStatuses: ["failed"],
          turnItemRunId: latest.id,
        })
        .pipe(mapDispatchError(command));
      if (latestRootProviderFailure(latest, turnItems)?.class === "usage_limit") {
        // Arming and settlement share this lock, including commits at the snapshot's timestamp.
        const settings = yield* serverSettings.getSettings.pipe(Effect.orDie);
        const now = yield* DateTime.now;
        const recoveries = yield* store
          .getLimitRecoveryCandidates({
            threadId: thread.id,
            now,
            autoResume: settings.autoResumeLimitedThreads,
            snooze: settings.snoozeLimitedThreads,
            includePendingResumes: true,
          })
          .pipe(mapDispatchError(command));
        const recovery = recoveries[0];
        const arm =
          recovery &&
          limitRecoveryCommand(
            recovery,
            settings.autoResumeLimitedThreads,
            DateTime.toEpochMillis(now),
            settings.snoozeLimitedThreads,
          );
        const armed =
          recovery?.limitRecovery?.autoResume &&
          recovery.limitRecovery.runId === recovery.latestRunId &&
          recovery.limitRecovery.resetAt === recovery.usageLimitResetAt;
        if (
          armed ||
          (arm?.type === "thread.metadata.update" &&
            arm.limitRecovery?.autoResume &&
            !(yield* store
              .hasRunInterruptRequest(thread.id, arm.limitRecovery.runId)
              .pipe(mapDispatchError(command))))
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The delegated thread is waiting for usage-limit recovery.",
          });
        }
      }
    }
    // The completion reaction starts or holds the queue just after a run ends; settling
    // first would cancel an automatic wake it was about to start.
    const endedAt = latest?.completedAt;
    if (
      endedAt != null &&
      runs.some((run) => run.status === "queued") &&
      Math.abs(DateTime.toEpochMillis(yield* DateTime.now) - DateTime.toEpochMillis(endedAt)) <
        QUEUED_TURN_START_GRACE_MS
    ) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `Thread ${command.threadId} has a queued run that may still start.`,
      });
    }
    return {
      type: "thread.settle",
      commandId: command.commandId,
      threadId: command.threadId,
      ...(command.settledAt === undefined ? {} : { settledAt: command.settledAt }),
    } as const;
  },
);

export const planThreadSettlement = Effect.fn("Orchestrator.planThreadSettlement")(function* (
  store: ProjectionStoreV2Shape,
  command: Extract<ThreadMutationCommand, { type: "thread.settle" }>,
) {
  const { threadId, expectedLatestRunId } = command;
  const blocked = (reason: string) => rejectThreadMutation(command, `Thread ${threadId} ${reason}`);
  const readError = (cause: unknown) => new OrchestratorProjectionError({ threadId, cause });
  const { runs, runtimeRequests } = yield* store
    .getThreadRecords(threadId, ["runs", "runtimeRequests"], {
      ...unfinishedThreadWork,
      ...(expectedLatestRunId === undefined ? {} : { latestRunLimit: 1 }),
    })
    .pipe(Effect.mapError(readError));
  if (expectedLatestRunId !== undefined && runs.at(-1)?.id !== expectedLatestRunId) {
    return yield* rejectThreadMutation(
      command,
      "The thread received another run before settlement.",
    );
  }
  if (
    runtimeRequests.some(
      (request) => request.kind !== "user_input" || request.responseCapability.type !== "message",
    )
  ) {
    return yield* blocked("is waiting on an approval or question. Answer it before settling.");
  }
  if (runs.some(isActiveRun)) {
    return yield* blocked("is still running. Stop it before settling.");
  }
  const queuedRuns = runs.filter((run) => run.status === "queued");
  if (queuedRuns.length > 0) {
    const messages = yield* store
      .getMessagesById(
        threadId,
        queuedRuns.map((run) => run.userMessageId),
      )
      .pipe(mapDispatchError(command));
    for (const run of queuedRuns) {
      const message = messages.get(run.userMessageId);
      if (
        message?.role !== "user" ||
        (message.createdBy === "user" &&
          message.scheduledTaskId === undefined &&
          message.notification === undefined &&
          message.delegatedCompletion === undefined)
      ) {
        return yield* blocked(
          "has a queued message. Send it or remove it from the queue before settling.",
        );
      }
    }
  }

  const work = yield* store
    .getThreadRecords(threadId, ["runs", "providerThreads", "turnItems"], {
      // At most the queued runs follow the latest non-queued run. Rewinds hide work on rolled-back runs.
      latestRunLimit: queuedRuns.length + 1,
      runStatuses: ["rolled_back"],
      providerThreadsWithPendingBackgroundTasksOnly: true,
      turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
      turnItemStatuses: ["pending", "running", "waiting"],
    })
    .pipe(Effect.mapError(readError));
  // Detaching ends provider work. App-owned tasks run in separate threads and survive.
  const pending = derivePendingBackgroundWork({
    latestRun: work.runs.findLast((run) => run.status !== "queued"),
    providerThreads: work.providerThreads,
    turnItems: work.turnItems.filter(
      (item) => item.type !== "subagent" || item.origin !== "app_owned",
    ),
    activeProviderThreadId: work.thread.activeProviderThreadId,
    runs: work.runs,
  });
  if (backgroundWorkHoldsCompletion(pending)) {
    return yield* blocked(
      "is still running background agents or commands, and settling would end them. Wait for them to finish, or press Stop, then settle.",
    );
  }
  return { pendingRequests: runtimeRequests, automaticQueuedRuns: queuedRuns };
});

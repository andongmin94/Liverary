import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { BACKGROUND_WORK_REFUSALS } from "./UserFacingErrors.ts";
import { isListedThreadLineage } from "@liverary/contracts";
import { countProjectMonogramGraphemes } from "@liverary/shared/projectMonogram";
import { graphemeSegmenter } from "@liverary/shared/graphemes";
import { sameThreadGroup } from "@liverary/contracts";
import type { ThreadGroup } from "@liverary/contracts";
import { latestExecutedRun } from "@liverary/shared/orchestrationV2ThreadError";
import {
  ORCHESTRATION_V2_ACTIVE_RUN_STATUSES as ACTIVE_RUN_STATUSES,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadProjection,
  ThreadLinkedPullRequest,
  ThreadId,
} from "@liverary/contracts";
import type { makeTurnSessionPlan } from "./turnSessionPlan.ts";
import { planThreadMutation, type ThreadMutationCommand } from "./threadMutation.ts";
import {
  planThreadSettlement,
  rejectThreadMutation,
  unfinishedThreadWork,
  validateLimitRecovery,
  validateThreadMutation,
} from "./threadMutationGuards.ts";
import { isLiveSession, threadSessionChangeReason } from "./providerSessionDetach.ts";
import { backgroundWorkNeedsUserAction } from "@liverary/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ProjectStore from "./ProjectStore.ts";
import { isActiveRun } from "./CommandPolicy.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { isSnoozed, ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import { ProviderSwitchServiceV2 } from "./ProviderSwitchService.ts";
import { usageLimitHoldsQueue } from "./QueuedRunOrder.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
  OrchestratorProviderSelectionBusyError,
  mapDispatchError,
  mapProviderAdapterError,
} from "./OrchestratorErrors.ts";
import {
  refuseMovedThread,
  threadHasUnfinishedWork,
  hasRunningDelegatedTasks,
} from "./threadMutationGuards.ts";

const threadPullRequestLinksEqual = Schema.toEquivalence(Schema.NullOr(ThreadLinkedPullRequest));

export const makeThreadMutationPlanner = Effect.fn("Orchestrator.makeThreadMutationPlanner")(
  function* (
    {
      loadProjectionForCommand,
    }: Pick<Effect.Success<typeof makeCommandRecords>, "loadProjectionForCommand">,
    sessionHasBackgroundWork: Effect.Success<
      typeof makeTurnSessionPlan
    >["sessionHasBackgroundWork"],
    ensureProviderCanChange: (
      command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">,
      thread: OrchestrationV2ThreadProjection["thread"],
    ) => Effect.Effect<void, OrchestratorDispatchError>,
  ) {
    const eventSink = yield* EventSinkV2;
    const worktreeSetupTracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectionStore = yield* ProjectionStoreV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const providerAdapters = yield* ProviderAdapterRegistryV2;
    const providerSwitchService = yield* ProviderSwitchServiceV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const effectOutbox = yield* EffectOutbox.EffectOutboxV2;

    const hasUnsettledCheckpointCapture = Effect.fn("Orchestrator.hasUnsettledCheckpointCapture")(
      (threadId: ThreadId) =>
        effectOutbox
          .hasUnsettledCheckpointCapture(threadId)
          .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause }))),
    );

    const getWorkspaceMoveBlocker = Effect.fn("Orchestrator.getWorkspaceMoveBlocker")(function* (
      records: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
    ) {
      if (
        threadHasUnfinishedWork(records) ||
        (yield* worktreeSetupTracker.workspaceIsHeld(records.thread.id))
      )
        return "unfinished-work" as const;
      return (yield* hasUnsettledCheckpointCapture(records.thread.id))
        ? ("checkpoint-capture" as const)
        : null;
    });

    const validatePullRequestSnapshot = Effect.fn("Orchestrator.validatePullRequestSnapshot")(
      function* (
        thread: OrchestrationV2AppThread,
        command: Extract<ThreadMutationCommand, { type: "thread.pull-request.sync" }>,
      ) {
        const project = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
        const currentSequence = yield* eventSink
          .latestSequence({ threadId: command.threadId })
          .pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorProjectionError({
                  threadId: command.threadId,
                  cause,
                }),
            ),
          );
        if (
          Option.isNone(project) ||
          project.value.deletedAt !== null ||
          project.value.workspaceRoot !== command.expected.workspaceRoot ||
          // A replacement rewrites pullRequests, which the expected fields do not capture.
          (command.linkedPullRequest !== undefined && currentSequence > command.snapshotSequence) ||
          thread.projectId !== command.projectId ||
          thread.branch !== command.expected.branch ||
          thread.worktreePath !== command.expected.worktreePath ||
          !threadPullRequestLinksEqual(
            thread.linkedPullRequest ?? null,
            command.expected.linkedPullRequest,
          ) ||
          !threadPullRequestLinksEqual(
            thread.branchPullRequest ?? null,
            command.expected.branchPullRequest,
          )
        ) {
          return yield* rejectThreadMutation(
            command,
            `Thread ${command.threadId} changed before pull request discovery.`,
          );
        }
      },
    );

    const validateWorkspaceMove = Effect.fn("Orchestrator.validateWorkspaceMove")(function* (
      thread: OrchestrationV2AppThread,
      command: Extract<ThreadMutationCommand, { type: "thread.workspace.move" }>,
    ) {
      yield* refuseMovedThread(command, thread.handoff);
      const reject = (cause: string) => rejectThreadMutation(command, cause);
      if (
        thread.projectId !== command.expectedProjectId ||
        thread.worktreePath !== command.expectedWorktreePath
      ) {
        return yield* reject("The thread's workspace changed. Try again.");
      }
      if (thread.lineage.sideChat && command.projectId !== thread.projectId)
        return yield* reject("Side chats cannot change projects.");
      if (thread.archivedAt !== null || thread.lineage.relationshipToParent === "subagent") {
        return yield* reject(
          "Only active threads outside a subagent session can change workspace.",
        );
      }
      if (thread.handoff?.state === "pending") {
        return yield* reject("Cancel the current machine move before changing workspace.");
      }
      const records = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests"],
        unfinishedThreadWork,
      );
      const blocker = yield* getWorkspaceMoveBlocker(records);
      if (blocker !== null) {
        return yield* reject(
          blocker === "unfinished-work"
            ? "Finish or stop the thread's current work before moving it."
            : "This thread is still saving a checkpoint. Try again after it finishes.",
        );
      }
      const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      if (
        Option.isNone(target) ||
        target.value.deletedAt !== null ||
        target.value.archivedAt != null
      ) {
        return yield* reject("The destination project is unavailable.");
      }
      const cwd = command.worktreePath ?? target.value.workspaceRoot;
      if (
        !(yield* fileSystem.stat(cwd).pipe(
          Effect.map((stat) => stat.type === "Directory"),
          Effect.orElseSucceed(() => false),
        ))
      ) {
        return yield* reject(`The destination directory is unavailable: ${cwd}`);
      }
      return command.projectId !== thread.projectId || command.worktreePath !== thread.worktreePath;
    });

    const planThreadSessions = Effect.fn("Orchestrator.planThreadSessions")(function* (
      thread: OrchestrationV2AppThread,
      command: ThreadMutationCommand,
      workspaceChanged: boolean,
    ) {
      const reason = threadSessionChangeReason(thread, command, workspaceChanged);
      if (reason === null) return null;
      const modelSelection =
        command.type === "thread.model-selection.set" || command.type === "provider.switch"
          ? command.modelSelection
          : undefined;
      const context = yield* projectionStore
        .getThreadProviderContext(command.threadId, modelSelection?.instanceId)
        .pipe(mapDispatchError(command));
      let liveSessions = context.providerSessions.filter(isLiveSession);
      let applyModelSelection = false;
      if (modelSelection !== undefined) {
        yield* providerAdapters
          .get(modelSelection.instanceId)
          .pipe(mapProviderAdapterError(command.commandId, modelSelection.instanceId));
        const plan = yield* providerSwitchService
          .plan({ projection: context, targetModelSelection: modelSelection })
          .pipe(mapDispatchError(command));
        if (plan.instanceChanged || plan.releaseProviderSessionIds.length > 0) {
          yield* ensureProviderCanChange(command, context.thread);
          const { runs } = yield* loadProjectionForCommand(command, ["runs"], {
            runStatuses: ACTIVE_RUN_STATUSES,
          });
          if (runs.some(isActiveRun)) {
            return yield* new OrchestratorProviderSelectionBusyError({
              commandId: command.commandId,
              threadId: command.threadId,
            });
          }
        } else {
          applyModelSelection = command.type === "thread.model-selection.set";
        }
        const release = new Set(plan.releaseProviderSessionIds);
        liveSessions = liveSessions.filter((session) => release.has(session.id));
      } else if (command.type === "thread.runtime-mode.set") {
        liveSessions = liveSessions.filter(
          (session) => !session.capabilities.sessions.supportsRuntimeModeSwitchInSession,
        );
      }
      if (
        command.type !== "thread.archive" &&
        command.type !== "thread.settle" &&
        liveSessions.length > 0
      ) {
        // Detaching ends a started turn, which may never report completion. Only a workspace
        // handoff (compare-and-set or continuation) ends its own caller's turn on purpose.
        const activeTurnBlocks =
          command.type === "thread.runtime-mode.set"
            ? "change the runtime mode"
            : command.type === "thread.metadata.update" &&
                command.expectedWorktreePath === undefined &&
                command.continuation === undefined
              ? "switch worktrees"
              : undefined;
        // A thread can keep another provider's idle session bound; only the active run's own matters.
        if (
          activeTurnBlocks !== undefined &&
          (yield* loadProjectionForCommand(command, ["runs"], {
            runStatuses: ["starting", "running"],
          })).runs.some(
            (run) =>
              command.type !== "thread.runtime-mode.set" ||
              liveSessions.some((session) => session.providerInstanceId === run.providerInstanceId),
          )
        ) {
          return yield* rejectThreadMutation(
            command,
            `Thread ${command.threadId} has an active turn. Stop the current turn to ${activeTurnBlocks}.`,
          );
        }
        // The provider context holds only the active and target provider threads; a session kept
        // busy by an earlier queued hand-off owns neither, so probe every thread of this one.
        const { providerThreads } = yield* projectionStore
          .getThreadRecords(command.threadId, ["providerThreads"], {
            omitSettledSubagentRecords: true,
          })
          .pipe(mapDispatchError(command));
        for (const session of liveSessions) {
          if (yield* sessionHasBackgroundWork(session, providerThreads)) {
            return yield* rejectThreadMutation(command, BACKGROUND_WORK_REFUSALS.sessionChange);
          }
        }
      }
      if (command.type === "thread.tool-overrides.set") {
        const projection = yield* loadProjectionForCommand(
          command,
          ["runs", "runtimeRequests"],
          unfinishedThreadWork,
        );
        // A session's tools are fixed when it opens, and replacing it would end the run.
        if (threadHasUnfinishedWork(projection)) {
          return yield* rejectThreadMutation(
            command,
            "Tools can change once the thread's current work finishes.",
          );
        }
      }
      return { reason, liveSessions, applyModelSelection };
    });

    const snoozeBlocker = Effect.fn("orchestrationV2.snoozeBlocker")(function* (
      command: OrchestrationV2ServerCommand,
      projection: Pick<OrchestrationV2ThreadProjection, "runs" | "runtimeRequests">,
    ) {
      if (
        projection.runtimeRequests.some(
          (request) => request.status === "pending" && request.kind !== "user_input",
        )
      ) {
        return "has a pending approval";
      }
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const queuedMessages =
        queuedRuns.length === 0
          ? []
          : (yield* loadProjectionForCommand(command, ["messages"], {
              messageIds: queuedRuns.map((run) => run.userMessageId),
            })).messages;
      const automaticMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.notification !== undefined ||
              message.delegatedCompletion !== undefined ||
              message.scheduledTaskId !== undefined,
          )
          .map((message) => message.id),
      );
      const userRuns = queuedRuns.filter((run) => !automaticMessageIds.has(run.userMessageId));
      // User work waiting behind a usage limit cannot start until the reset or the user acts.
      const latest = latestExecutedRun(projection.runs);
      const limitRecords =
        userRuns.length === 0 || latest?.status !== "failed"
          ? null
          : yield* loadProjectionForCommand(command, ["turnItems", "providerSessions"], {
              turnItemTypes: ["error"],
              turnItemRunIds: [latest.id],
            });
      const heldBehindLimit =
        limitRecords !== null &&
        userRuns.every((run) =>
          usageLimitHoldsQueue({ ...limitRecords, runs: projection.runs }, run.providerInstanceId),
        );
      if (userRuns.length > 0 && !heldBehindLimit) {
        return "has a queued run";
      }
      return null;
    });

    const resolveThreadMutationTimes = Effect.fn("Orchestrator.resolveThreadMutationTimes")(
      function* (
        command: ThreadMutationCommand,
        thread: OrchestrationV2AppThread,
        now: DateTime.Utc,
      ) {
        let restoredUnsettledAt: DateTime.Utc | null | undefined;
        if (command.type === "thread.unsettle" && command.restoreUnsettledAt !== undefined) {
          const parsed =
            command.restoreUnsettledAt === null
              ? Option.some(null)
              : DateTime.make(command.restoreUnsettledAt);
          if (Option.isNone(parsed)) {
            return yield* rejectThreadMutation(
              command,
              `Thread ${command.threadId} unsettle anchor ${command.restoreUnsettledAt} is not a valid time.`,
            );
          }
          restoredUnsettledAt = parsed.value;
        }
        let snoozedUntil: DateTime.Utc | null = null;
        if (command.type === "thread.snooze") {
          const parsedSnoozedUntil = DateTime.make(command.snoozedUntil);
          if (
            Option.isNone(parsedSnoozedUntil) ||
            DateTime.toEpochMillis(parsedSnoozedUntil.value) <= DateTime.toEpochMillis(now)
          ) {
            return yield* rejectThreadMutation(
              command,
              `Thread ${command.threadId} snooze wake time ${command.snoozedUntil} is not in the future.`,
            );
          }
          const projection = yield* loadProjectionForCommand(command, ["runs", "runtimeRequests"], {
            runStatuses: ["queued"],
            includeLatestExecutedRun: true,
            runtimeRequestStatuses: ["pending"],
          });
          const blocker = yield* snoozeBlocker(command, projection);
          if (blocker)
            return yield* rejectThreadMutation(
              command,
              `Thread ${command.threadId} ${blocker} and cannot be snoozed.`,
            );
          snoozedUntil = parsedSnoozedUntil.value;
        }

        if (
          command.type === "thread.group.set" &&
          command.group !== null &&
          command.group.id !== thread.group?.id &&
          thread.archivedAt === null &&
          thread.pinnedAt == null &&
          thread.settledOverride !== "settled" &&
          thread.settledAt === null &&
          (thread.snoozedUntil == null || DateTime.isLessThanOrEqualTo(thread.snoozedUntil, now))
        ) {
          // Only listed members count: older subagents still carry their parent's group, and
          // nothing snoozes them, a side chat or a workflow step.
          const members = (yield* projectionStore
            .getShellSnapshot({
              location: "active",
              unsettledOnly: true,
              groupId: command.group.id,
            })
            .pipe(mapDispatchError(command))).threads.filter((member) =>
            isListedThreadLineage(member.lineage),
          );
          const nowMs = DateTime.toEpochMillis(now);
          // As the client shows it: a wait marked for the user after the snooze wakes the member.
          const asleep = (member: (typeof members)[number]) =>
            isSnoozed(member, nowMs) &&
            !(member.pendingBackgroundTasks ?? []).some(
              (task) =>
                task.needsUserAction === true &&
                (member.snoozedAt == null ||
                  task.needsUserActionAt === undefined ||
                  DateTime.toEpochMillis(member.snoozedAt) < Date.parse(task.needsUserActionAt)),
            );
          if (members.length > 0 && members.every(asleep)) {
            const projection = yield* loadProjectionForCommand(
              command,
              ["runs", "runtimeRequests"],
              {
                runStatuses: ["queued"],
                includeLatestExecutedRun: true,
                runtimeRequestStatuses: ["pending"],
              },
            );
            const shell = yield* projectionStore
              .getThreadShell(command.threadId)
              .pipe(mapDispatchError(command));
            // Unlike a snooze the user picks, a join never hides a card or a failure.
            const needsUser =
              shell === null ||
              shell.pendingRuntimeRequest !== null ||
              backgroundWorkNeedsUserAction(shell.pendingBackgroundTasks ?? []) ||
              shell.status === "failed";
            if (!needsUser && (yield* snoozeBlocker(command, projection)) === null) {
              snoozedUntil = members.reduce(
                (latest, member) => DateTime.max(latest, member.snoozedUntil!),
                members[0]!.snoozedUntil!,
              );
            }
          }
        }
        let markUnreadVisitedAt: DateTime.Utc | null = null;
        if (command.type === "thread.mark-unread") {
          const shell = yield* projectionStore
            .getThreadShell(command.threadId)
            .pipe(
              Effect.mapError(
                (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
              ),
            );
          const latestRunCompletedAt = shell?.latestRunCompletedAt ?? null;
          if (latestRunCompletedAt === null) {
            return yield* rejectThreadMutation(
              command,
              `Thread ${command.threadId} has no completed run to mark unread.`,
            );
          }
          markUnreadVisitedAt = DateTime.subtract(latestRunCompletedAt, { milliseconds: 1 });
        }
        return { restoredUnsettledAt, snoozedUntil, markUnreadVisitedAt };
      },
    );

    const prepareThreadMutation = Effect.fn("Orchestrator.prepareThreadMutation")(function* (
      command: ThreadMutationCommand,
      origin: "direct" | "side-chat" | "auto-settle",
    ) {
      const thread = yield* projectionStore.getThread(command.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new OrchestratorProjectionError({
              threadId: command.threadId,
              cause,
            }),
        ),
      );
      yield* validateThreadMutation(projectionStore, thread, command);
      if (command.type === "thread.group.set") {
        // Older clients drop the icon, so the membership check reads only id and name.
        const sameGroup = (group: ThreadGroup | null | undefined) =>
          group?.id === thread.group?.id && group?.name === thread.group?.name;
        // Clients hide groups while the setting is off. This refuses one that still writes.
        if (!(yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Thread groups is off on this machine. Turn it on in its Settings → Labs.",
          });
        }
        if (command.expectedGroup !== undefined && !sameGroup(command.expectedGroup)) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The thread group changed. Review its membership and try again.",
          });
        }
        if (
          command.group?.icon?.kind === "monogram" &&
          countProjectMonogramGraphemes(command.group.icon.text, graphemeSegmenter()) > 2
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "Group monograms must contain at most two characters.",
          });
        }
        if (sameThreadGroup(command.group, thread.group)) return;
      }
      const archiveRecords =
        command.type === "thread.archive"
          ? yield* projectionStore
              .getThreadRecords(
                command.threadId,
                ["runs", "attempts", "nodes", "runtimeRequests", "subagents", "turnItems"],
                {
                  archiveWorkOnly: true,
                  omitSettledSubagents: true,
                  runtimeRequestStatuses: ["pending"],
                  turnItemTypes: ["command_execution", "approval_request", "user_input_request"],
                  turnItemStatuses: ["pending", "running", "waiting"],
                },
              )
              .pipe(mapDispatchError(command))
          : undefined;
      if (archiveRecords && hasRunningDelegatedTasks(archiveRecords.subagents)) {
        if (origin === "side-chat") return;
        return yield* rejectThreadMutation(
          command,
          `Thread ${command.threadId} has running delegated tasks. Wait for them or cancel them before archiving.`,
        );
      }
      if (command.type === "thread.pull-request.sync") {
        yield* validatePullRequestSnapshot(thread, command);
      }
      const settlement =
        command.type === "thread.settle"
          ? yield* planThreadSettlement(projectionStore, command)
          : null;
      const workspaceChanged =
        command.type === "thread.workspace.move"
          ? yield* validateWorkspaceMove(thread, command)
          : command.type === "thread.metadata.update" &&
            command.worktreePath !== undefined &&
            command.worktreePath !== thread.worktreePath;
      const sessionPlan = yield* planThreadSessions(thread, command, workspaceChanged);
      const now = yield* DateTime.now;
      if (command.type === "thread.metadata.update") {
        yield* validateLimitRecovery(projectionStore, thread, command, now);
      }
      const times = yield* resolveThreadMutationTimes(command, thread, now);
      const mutation = planThreadMutation(thread, command, {
        now,
        workspaceChanged,
        ...times,
      });
      return { thread, archiveRecords, mutation, sessionPlan, settlement, now };
    });
    return { prepareThreadMutation, hasUnsettledCheckpointCapture, getWorkspaceMoveBlocker };
  },
);

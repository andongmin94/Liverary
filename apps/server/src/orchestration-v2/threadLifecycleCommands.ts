import {
  OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  ProviderInstanceId,
  type ProviderDriverKind,
} from "@liverary/contracts";
import { threadHasUnfinishedWork } from "./threadMutationGuards.ts";
import { unfinishedThreadWork } from "./threadMutationGuards.ts";
import { planSessionDetach } from "./providerSessionDetach.ts";
import { recordThreadOpen } from "@liverary/shared/paletteSearch";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as ProjectStore from "./ProjectStore.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorProjectionError,
  mapDispatchError,
} from "./OrchestratorErrors.ts";

export const makeThreadLifecycleCommands = Effect.fn("Orchestrator.makeThreadLifecycleCommands")(
  function* ({
    emit,
    findThread,
    loadProjectionForCommand,
  }: Pick<
    Effect.Success<typeof makeCommandRecords>,
    "emit" | "findThread" | "loadProjectionForCommand"
  >) {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projectionStore = yield* ProjectionStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;

    const nativeImportProviderThreadId = (
      instanceId: ProviderInstanceId,
      ref: { readonly driver: ProviderDriverKind; readonly nativeId: string },
    ) =>
      idAllocator.derive.providerThread({
        driver: ref.driver,
        providerInstanceId: instanceId,
        nativeThreadId: ref.nativeId,
      });

    const dispatchThreadCreate = Effect.fn("orchestrationV2.dispatch.threadCreate")(function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.create" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.command_id": command.commandId,
        "orchestration_v2.command_type": command.type,
        "orchestration_v2.thread_id": command.threadId,
        "orchestration_v2.driver": command.modelSelection.instanceId,
      });

      // Tombstones reserve their ids too; recreating one would overwrite its history.
      const existing = yield* findThread(command.threadId);
      if (existing !== null) {
        return yield* new OrchestratorThreadAlreadyExistsError({
          commandId: command.commandId,
          threadId: command.threadId,
        });
      }

      const now = yield* DateTime.now;
      const emitEvent = emit(events, command);
      // Clients hide groups while the setting is off. A thread one still asks to group starts ungrouped.
      const group =
        command.group !== undefined &&
        (yield* serverSettings.getSettings.pipe(Effect.orDie)).threadGroupsEnabled
          ? command.group
          : undefined;
      const thread: OrchestrationV2AppThread = {
        createdBy: command.createdBy,
        creationSource: command.creationSource,
        id: command.threadId,
        projectId: command.projectId,
        title: command.title,
        ...(command.titleRenamed === true ? { titleRenamed: true } : {}),
        providerInstanceId: command.modelSelection.instanceId,
        modelSelection: command.modelSelection,
        runtimeMode: command.runtimeMode,
        interactionMode: command.interactionMode,
        branch: command.branch,
        worktreePath: command.worktreePath,
        ...(command.toolOverrides === undefined ? {} : { toolOverrides: command.toolOverrides }),
        ...(group === undefined ? {} : { group }),
        activeProviderThreadId: null,
        pullRequests:
          command.reviewPullRequest === undefined
            ? []
            : [
                {
                  ...command.reviewPullRequest,
                  source: "agent",
                  reviewTarget: true,
                  linkedAt: DateTime.formatIso(now),
                  snapshot: null,
                  stack: null,
                },
              ],
        ...(command.linkOrigin === undefined ? {} : { linkOrigin: command.linkOrigin }),
        // Only stamped work names a remote parent, so a client cannot claim one.
        ...(command.linkOrigin !== undefined && command.delegatedFrom !== undefined
          ? { delegatedFrom: command.delegatedFrom }
          : command.launchedFrom === undefined
            ? {}
            : { launchedFrom: command.launchedFrom }),
        ...(command.workflowRun === undefined ? {} : { workflowRun: command.workflowRun }),
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: command.threadId,
          ...(command.workflowRun === undefined ? {} : { workflowStep: true }),
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };

      yield* emitEvent({
        type: "thread.created",
        threadId: command.threadId,
        providerInstanceId: command.modelSelection.instanceId,
        occurredAt: now,
        payload: thread,
      });
      if (command.importedNativeThread !== undefined) {
        const providerThreadId = nativeImportProviderThreadId(
          command.modelSelection.instanceId,
          command.importedNativeThread.ref,
        );
        // Deleted threads retain provider records referenced by their runs.
        const retained = yield* projectionStore
          .hasProviderThread(command.threadId, providerThreadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          );
        yield* emitEvent({
          type: "provider-thread.updated",
          threadId: command.threadId,
          driver: command.importedNativeThread.ref.driver,
          providerInstanceId: command.modelSelection.instanceId,
          occurredAt: now,
          payload: {
            id: retained
              ? IdAllocator.deriveReimportedProviderThread(providerThreadId, command.threadId)
              : providerThreadId,
            driver: command.importedNativeThread.ref.driver,
            providerInstanceId: command.modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: command.threadId,
            ownerNodeId: null,
            nativeThreadRef: command.importedNativeThread.ref,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            contextUsage: null,
            nativeMetadata: command.importedNativeThread.metadata ?? null,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
    });

    const dispatchThreadVisit = Effect.fn("orchestrationV2.dispatch.threadVisit")(function* (
      command: Extract<OrchestrationV2Command, { readonly type: "thread.visit" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      if (thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is deleted.`,
        });
      }
      const visitedAt = DateTime.make(command.visitedAt);
      if (Option.isNone(visitedAt)) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} visit time ${command.visitedAt} is not a valid timestamp.`,
        });
      }
      const movesForward =
        thread.lastVisitedAt === null ||
        DateTime.toEpochMillis(visitedAt.value) > DateTime.toEpochMillis(thread.lastVisitedAt);
      const occurredAt = yield* DateTime.now;
      // Opens are timed by the server clock so devices with skewed clocks agree.
      const opens = command.opened
        ? recordThreadOpen(
            thread.opens ?? null,
            DateTime.toEpochMillis(occurredAt),
            command.searchQuery,
          )
        : null;
      if (!movesForward && opens === null) return;
      // Viewing a thread changes read state only. Loading its transcript, bumping
      // updatedAt, or copying the thread into the event makes a read receipt scale with it.
      yield* emit(
        events,
        command,
      )({
        type: "thread.visit-recorded",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt,
        payload: {
          lastVisitedAt: movesForward ? visitedAt.value : thread.lastVisitedAt,
          ...(opens ? { opens } : {}),
        },
      });
    });

    const dispatchProviderSessionDetach = Effect.fn(
      "orchestrationV2.dispatch.providerSessionDetach",
    )(function* (
      command: Extract<OrchestrationV2Command, { readonly type: "provider-session.detach" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* projectionStore
        .getThreadRecords(command.threadId, ["providerSessions"])
        .pipe(
          Effect.mapError(
            (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
          ),
        );
      const session = projection.providerSessions.find(
        (candidate) => candidate.id === command.providerSessionId,
      );
      if (session === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider session ${command.providerSessionId} does not belong to thread ${command.threadId}.`,
        });
      }
      const now = yield* DateTime.now;
      const { event, effect } = planSessionDetach({
        command,
        session,
        now,
        reason: command.reason,
      });
      yield* emit(events, command)(event);
      yield* Ref.update(effects, (existing) => [...existing, effect]);
    });

    const dispatchThreadProjectAdoptFolder = Effect.fn(
      "orchestrationV2.dispatch.threadProjectAdoptFolder",
    )(function* (
      command: Extract<
        OrchestrationV2ServerCommand,
        { readonly type: "thread.project.adopt-folder" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const reject = (cause: string) =>
        new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} ${cause}`,
        });
      const projection = yield* loadProjectionForCommand(
        command,
        ["runs", "runtimeRequests"],
        unfinishedThreadWork,
      );
      const thread = projection.thread;
      if (thread.deletedAt !== null) return yield* reject("is deleted.");
      if (threadHasUnfinishedWork(projection)) {
        return yield* reject("still has work in progress. Finish or stop it first.");
      }
      const current = yield* projects.get(thread.projectId).pipe(mapDispatchError(command));
      const target = yield* projects.get(command.projectId).pipe(mapDispatchError(command));
      if (Option.isNone(target) || target.value.deletedAt !== null) {
        return yield* reject(`cannot move to missing project ${command.projectId}.`);
      }
      // The thread always lands in the project root, so the move must not change its cwd.
      const cwd = thread.worktreePath ?? Option.getOrUndefined(current)?.workspaceRoot;
      if (cwd !== target.value.workspaceRoot) {
        return yield* reject(`does not work in ${target.value.workspaceRoot}.`);
      }
      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: thread.providerInstanceId,
        occurredAt: now,
        payload: { ...thread, projectId: command.projectId, worktreePath: null, updatedAt: now },
      });
    });

    return {
      dispatchThreadCreate,
      dispatchThreadVisit,
      dispatchThreadProjectAdoptFolder,
      dispatchProviderSessionDetach,
      nativeImportProviderThreadId,
    };
  },
);

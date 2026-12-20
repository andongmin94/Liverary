import {
  OrchestrationV2Command,
  type OrchestrationV2InternalCommand,
  type OrchestrationV2DomainEvent,
  isIntermediateCheckpointBaseline,
  repositoryRewindCheckpoint,
} from "@liverary/contracts";
import { providerTurnForRun } from "./messageDispatchRecords.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CommandPolicyV2 } from "./CommandPolicy.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type { makeCommandRecords } from "./commandRecords.ts";
import {
  OrchestratorDispatchError,
  mapDispatchError,
  mapProviderAdapterError,
} from "./OrchestratorErrors.ts";

export const makeCheckpointRollbackCommands = Effect.fn(
  "Orchestrator.makeCheckpointRollbackCommands",
)(function* ({
  loadProjectionForCommand,
  emit,
}: Pick<Effect.Success<typeof makeCommandRecords>, "loadProjectionForCommand" | "emit">) {
  const commandPolicy = yield* CommandPolicyV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const taskFolderStore = yield* TaskFolderStore.TaskFolderStore;
  const projectionStore = yield* ProjectionStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const providerAdapters = yield* ProviderAdapterRegistryV2;

  const dispatchCheckpointRollback = Effect.fn("Orchestrator.dispatchCheckpointRollback")(
    function* (
      command: Extract<OrchestrationV2Command, { readonly type: "checkpoint.rollback" }>,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
      effects: Ref.Ref<Array<PendingOrchestrationEffectV2>>,
    ) {
      const projection = yield* loadProjectionForCommand(
        command,
        ["providerThreads", "checkpoints", "checkpointScopes", "runs", "providerTurns", "attempts"],
        { turnItemTypes: [], messageRoles: ["user"] },
      );
      if (projection.thread.deletedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is deleted.`,
        });
      }
      if (projection.thread.archivedAt !== null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Thread ${command.threadId} is archived.`,
        });
      }
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === projection.thread.activeProviderThreadId,
      );
      if (providerThread === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: "No active provider thread exists for rollback.",
        });
      }
      if (providerThread.providerSessionId === null) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Provider thread ${providerThread.id} has no provider session.`,
        });
      }

      const modelSelection = projection.thread.modelSelection;
      const capabilities = yield* providerAdapters.get(modelSelection.instanceId).pipe(
        Effect.flatMap((adapter) => adapter.getCapabilities()),
        mapProviderAdapterError(command.commandId, modelSelection.instanceId),
      );
      yield* mapDispatchError(command)(
        commandPolicy.ensureRollback({
          commandId: command.commandId,
          threadId: command.threadId,
          providerInstanceId: modelSelection.instanceId,
          capabilities,
        }),
      );

      const targetCheckpoint = projection.checkpoints.find(
        (candidate) => candidate.id === command.checkpointId,
      );
      if (targetCheckpoint === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} was not found.`,
        });
      }
      const intermediateBaseline = isIntermediateCheckpointBaseline(targetCheckpoint);
      const targetOrdinal = targetCheckpoint.appRunOrdinal ?? targetCheckpoint.ordinalWithinScope;
      if (intermediateBaseline) {
        if (command.restoreFiles !== false) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause:
              "The preceding run has no file checkpoint. Rewind the conversation and keep file changes.",
          });
        }
        const { rewindHandoff } = yield* mapDispatchError(command)(
          projectionStore.getCheckpointRollbackContext(command.threadId, {
            providerThreadId: providerThread.id,
            scopeId: command.scopeId,
            checkpointId: command.checkpointId,
          }),
        );
        if (rewindHandoff?.delivery?.status !== "inline") {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: "The provider conversation cannot be restored to the start of this handoff.",
          });
        }
      }
      const worktreePath = projection.thread.worktreePath;
      const taskFolder =
        command.restoreFiles === false || worktreePath === null
          ? null
          : yield* taskFolderStore.findContaining(worktreePath).pipe(
              Effect.mapError(
                (cause) =>
                  new OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause,
                  }),
              ),
            );
      // A task folder's linked project folder has no snapshot; its repositories can still restore.
      const restoresRepositories =
        taskFolder !== null &&
        !taskFolder.projectIsWorktree &&
        projection.checkpointScopes.some(
          (scope) =>
            typeof scope.repositoryPath === "string" &&
            repositoryRewindCheckpoint(
              projection.checkpoints.filter((candidate) => candidate.scopeId === scope.id),
              targetOrdinal,
            ) !== null,
        );
      // Missing or failed snapshots otherwise support conversation rewind only.
      if (
        targetCheckpoint.status !== "ready" &&
        !(targetCheckpoint.status === "error" && command.restoreFiles === false) &&
        !(
          targetCheckpoint.status === "missing" &&
          (command.restoreFiles === false || restoresRepositories)
        )
      ) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} is ${targetCheckpoint.status} and cannot be restored.`,
        });
      }
      const targetScope = projection.checkpointScopes.find(
        (candidate) => candidate.id === targetCheckpoint.scopeId,
      );
      if (targetScope === undefined) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint scope ${targetCheckpoint.scopeId} was not found.`,
        });
      }
      if (targetScope.id !== command.scopeId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to scope ${targetScope.id}, not ${command.scopeId}.`,
        });
      }
      // A repository's checkpoints follow the thread's; they are not a place to rewind to.
      if (typeof targetScope.repositoryPath === "string") {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Checkpoint ${command.checkpointId} belongs to a tracked repository; roll back to the thread's own checkpoint instead.`,
        });
      }
      if (command.restoreFiles !== false) {
        const isolated = yield* isCheckpointRestoreIsolated(
          projection.thread,
          targetScope,
          taskFolder,
          {
            projects,
            path,
            fileSystem,
            projections: projectionStore,
          },
        ).pipe(
          Effect.mapError(
            (cause) =>
              new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
                cause,
              }),
          ),
        );
        if (!isolated)
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: SHARED_WORKSPACE_RESTORE_MESSAGE,
          });
      }

      if (!intermediateBaseline && targetOrdinal > 0) {
        const targetRun = projection.runs.find((run) => run.ordinal === targetOrdinal);
        const targetProviderTurn =
          targetRun === undefined ? undefined : providerTurnForRun(projection, targetRun);
        if (
          targetRun === undefined ||
          targetRun.status === "rolled_back" ||
          targetProviderTurn === undefined
        ) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back to checkpoint ${targetCheckpoint.id}: its provider turn is unavailable.`,
          });
        }
        if (targetProviderTurn.providerThreadId !== providerThread.id) {
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause: `Cannot roll back provider thread ${providerThread.id} to checkpoint ${targetCheckpoint.id}: target provider turn ${targetProviderTurn.id} belongs to provider thread ${targetProviderTurn.providerThreadId}.`,
          });
        }
      }

      const now = yield* DateTime.now;
      yield* emit(
        events,
        command,
      )({
        type: "thread.metadata-updated",
        threadId: command.threadId,
        providerInstanceId: projection.thread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...projection.thread,
          rollbackRequestId: command.commandId,
          rollbackFailure: null,
          rollbackUnrestored: null,
          updatedAt: now,
        },
      });
      yield* emit(
        events,
        command,
      )({
        type: "checkpoint.rollback-requested",
        threadId: command.threadId,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: now,
        payload: {
          scopeId: targetScope.id,
          checkpointId: targetCheckpoint.id,
          requestedAt: now,
        },
      });
      yield* Ref.update(effects, (existing) => [
        ...existing,
        {
          id: `effect:${command.commandId}:provider-thread.rollback:${providerThread.id}:${targetCheckpoint.id}`,
          commandId: command.commandId,
          threadId: command.threadId,
          request: {
            type: "provider-thread.rollback",
            ...(command.restoreFiles === undefined ? {} : { restoreFiles: command.restoreFiles }),
            providerThreadId: providerThread.id,
            checkpointId: targetCheckpoint.id,
            scopeId: targetScope.id,
          },
        } satisfies PendingOrchestrationEffectV2,
      ]);
    },
  );

  const dispatchCheckpointRollbackFail = Effect.fn("Orchestrator.dispatchCheckpointRollbackFail")(
    function* (
      command: Extract<
        OrchestrationV2InternalCommand,
        { readonly type: "checkpoint.rollback.fail" }
      >,
      events: Ref.Ref<Array<OrchestrationV2DomainEvent>>,
    ) {
      const thread = yield* projectionStore
        .getThread(command.threadId)
        .pipe(mapDispatchError(command));
      if (thread.deletedAt !== null) return;
      if (thread.rollbackRequestId !== command.requestId) {
        return yield* new OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: `Rollback ${command.requestId} is no longer the thread's current rollback.`,
        });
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
        payload: {
          ...thread,
          rollbackFailure: { requestId: command.requestId, message: command.message },
          updatedAt: now,
        },
      });
    },
  );

  return { dispatchCheckpointRollback, dispatchCheckpointRollbackFail };
});

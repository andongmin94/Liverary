import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";

import { layerTest, driver, modelSelection, Offers } from "./testkit/DelegatedTaskHarness.ts";
import * as Ref from "effect/Ref";

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly parentRunStatus?: "running" | "completed" | "rolled_back";
  readonly siblingTasks?: ReadonlyArray<{
    readonly id: NodeId;
    readonly deliveryState: "delivered" | "claimed";
  }>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: input.parentRunStatus ?? "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: (input.parentRunStatus ?? "running") === "running" ? null : input.now,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        ...[
          { id: input.taskId, deliveryState: input.deliveryState },
          ...(input.siblingTasks ?? []),
        ].map((task) => ({
          id: EventId.make(`event:seed-task:${input.threadId}:${task.id}`),
          type: "subagent.updated" as const,
          threadId: input.threadId,
          runId: input.runId,
          nodeId: task.id,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: task.id,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned" as const,
            createdBy: "agent" as const,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: task.deliveryState,
              observedByRunId: task.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed" as const,
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        })),
      ],
    });
  });

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  readonly runStatus?: "cancelled" | "completed" | "interrupted";
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: input.continuationPending
        ? [
            {
              id: `effect:restart-continuation:${childRunId}`,
              commandId: reconcileCommandId(input.name),
              threadId: childThreadId,
              request: { type: "provider-runtime.continue", sourceRunId: childRunId },
            },
          ]
        : [],
    });
    return { taskId, childThreadId, childRunId };
  });

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  it.effect("acceptance batches pending siblings without acknowledging their results", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-batch");
      const runId = RunId.make("mailbox-parent");
      const taskId = NodeId.make("mailbox-first");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-project"),
        rootNodeId: NodeId.make("mailbox-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const pendingIds = [NodeId.make("mailbox-second"), NodeId.make("mailbox-third")];
      const waitingId = NodeId.make("mailbox-settled-only");
      yield* sink.write({
        events: [
          {
            id: EventId.make("mailbox-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
              role: "user",
              text: "Background task finished",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            },
          },
          ...[...pendingIds, waitingId].map((id) => ({
            id: EventId.make(`event:${id}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              ...(id === waitingId && { completionWake: "settled_only" as const }),
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          })),
        ],
      });
      // The dispatch also offers the next wake after its commit; only the acceptance's own reads count.
      const acceptReads: string[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            const query = span.attributes.get("db.query.text");
            let parent = Option.getOrUndefined(span.parent);
            while (
              parent?._tag === "Span" &&
              parent.name !== "orchestrationV2.notificationAccepted"
            ) {
              parent = Option.getOrUndefined(parent.parent);
            }
            if (typeof query === "string" && parent !== undefined) acceptReads.push(query);
          };
          return span;
        },
      });
      // The post-commit offer must also ignore unrelated, retired runs.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES ('old-mailbox-run', ${threadId}, 0, 'codex', 'completed',
          ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      yield* orchestrator
        .dispatch({
          type: "notification.delivery.accept",
          commandId: CommandId.make("accept-first"),
          threadId,
          messageId,
        })
        .pipe(Effect.withTracer(tracer));
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'old-mailbox-run'`;
      const projectionReads = acceptReads.filter((query) =>
        query.includes("FROM orchestration_v2_projection_"),
      );
      assert.isNotEmpty(projectionReads);
      for (const query of projectionReads) {
        assert.notMatch(
          query,
          /FROM orchestration_v2_projection_(nodes|turn_items|run_attempts)\b/,
        );
        if (query.includes("FROM orchestration_v2_projection_messages")) {
          assert.isTrue(query.includes("message_id IN") || query.includes("COUNT(*)"), query);
        }
        if (/SELECT payload_json\s+FROM orchestration_v2_projection_runs\b/.test(query)) {
          assert.include(query, "run_id IN");
        }
      }
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        accepted.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
        "delivered",
      );
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, pendingIds);
      assert.equal(cohort?.delivery?.generation, 2);
      assert.equal(
        accepted.subagents.find((row) => row.id === waitingId)?.completionDelivery?.state,
        "pending",
      );
      for (const id of pendingIds) {
        assert.deepEqual(accepted.subagents.find((row) => row.id === id)?.completionDelivery, {
          state: "claimed",
          observedByRunId: null,
        });
      }
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("repeat-old-acceptance"),
        threadId,
        messageId,
      });
      const duplicate = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(duplicate.runs.find((row) => row.id === runId)?.delegatedCompletion, cohort);
    }),
  );
  const outcomes = [
    "completed",
    "failed",
    "interrupted",
    "restarted",
    "stopped",
    "overlapping",
    "after-cancel",
    "cancelled",
  ] as const;
  it.effect.each(outcomes)(
    "delivers a follow-up independently of the original task (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const offers = yield* Offers;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make(`thread:followup-${outcome}`);
        const projectId = ProjectId.make(`project:followup-${outcome}`);
        const parentRunId = RunId.make(`run:followup-${outcome}`);
        const rootNodeId = NodeId.make(`node:followup-${outcome}`);
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make(`node:seed-${outcome}`),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: `followup-child-${outcome}`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const firstWake = (yield* Ref.get(offers)).find(
          (request) => request.threadId === parentThreadId,
        );
        assert.isDefined(firstWake);
        assert.equal(firstWake.delegatedCompletion?.parentRunId, parentRunId);
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`command:followup-ack-${outcome}`),
          parentThreadId,
          taskId: child.taskId,
          observedByRunId: parentRunId,
        });
        if (outcome === "after-cancel") {
          // A follow-up is its own task, even after task_cancel reached the original.
          const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )!;
          // The follow-up starts in the same millisecond the cancel was recorded.
          yield* eventSink.write({
            commandId: reconcileCommandId("followup-original-cancelled"),
            events: [
              {
                id: EventId.make("event:followup-original-cancelled"),
                type: "subagent.updated",
                threadId: parentThreadId,
                nodeId: settled.id,
                occurredAt: now,
                payload: { ...settled, cancelledRunId: child.childRunId },
              },
            ],
          });
        }
        const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (task) => task.id === child.taskId,
        )!;
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
          (run) => run.id === parentRunId,
        )!;
        yield* eventSink.write({
          commandId: reconcileCommandId(`followup-parent-finished-${outcome}`),
          events: [
            {
              id: EventId.make(`event:followup-parent-finished-${outcome}`),
              type: "run.updated",
              threadId: parentThreadId,
              runId: parentRunId,
              occurredAt: now,
              payload: { ...parentRun, status: "completed", completedAt: now },
            },
          ],
        });
        const messageId = MessageId.make(`message:followup-${outcome}`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: outcome === "failed" ? "user" : "agent",
          creationSource: outcome === "failed" ? "web" : "mcp",
          commandId: CommandId.make(`command:followup-send-${outcome}`),
          threadId: child.childThreadId,
          // `liverary thread send` and unscoped MCP sessions carry no sender thread.
          ...(outcome === "completed" ? {} : { senderThreadId: parentThreadId }),
          messageId,
          text: "Check the same work again.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
        let run = childProjection.runs.find((row) => row.userMessageId === messageId)!;
        assert.isDefined(run.delegatedTaskId);
        const workingParent = yield* orchestrator.getShellSnapshot();
        const backgroundTask = workingParent.threads
          .find((thread) => thread.id === parentThreadId)
          ?.pendingBackgroundTasks?.find((task) => task.kind === "subagent");
        assert.equal(backgroundTask?.childThreadId, child.childThreadId);
        if (outcome === "overlapping") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make("command:overlapping-followup"),
            threadId: child.childThreadId,
            senderThreadId: parentThreadId,
            messageId: MessageId.make("message:overlapping-followup"),
            text: "Keep working on another follow-up.",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
        }
        if (outcome === "restarted") {
          const cut = { ...run, status: "cancelled" as const, startedAt: now, completedAt: now };
          yield* eventSink.writeWithEffects({
            commandId: reconcileCommandId("followup-restart-cut"),
            events: [
              {
                id: EventId.make("event:followup-restart-cut"),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: cut,
              },
            ],
            effects: [
              {
                id: `effect:restart-continuation:${run.id}`,
                commandId: reconcileCommandId("followup-restart-cut"),
                threadId: child.childThreadId,
                request: { type: "provider-runtime.continue", sourceRunId: run.id },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          assert.isNull(
            (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (task) => task.id === run.delegatedTaskId,
            )!.result,
          );
          const continuationMessageId = MessageId.make("message:followup-restart-continuation");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make("command:followup-restart-continuation"),
            threadId: child.childThreadId,
            restartContinuationOfRunId: run.id,
            messageId: continuationMessageId,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const continuation = (yield* orchestrator.getThreadProjection(
            child.childThreadId,
          )).runs.find((row) => row.userMessageId === continuationMessageId)!;
          assert.equal(continuation.delegatedTaskId, run.delegatedTaskId);
          run = continuation;
        }
        if (outcome === "stopped") {
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId: parentThreadId,
            commandId: CommandId.make(`command:followup-stop-${outcome}`),
          });
        }
        if (outcome === "cancelled") {
          // task_cancel reaches the follow-up after its turn ended, while background work runs.
          yield* eventSink.write({
            commandId: reconcileCommandId("followup-waiting"),
            events: [
              {
                id: EventId.make("event:followup-waiting"),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "waiting", startedAt: now },
              },
            ],
          });
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: run.delegatedTaskId!,
            command: {
              type: "thread.stop",
              commandId: CommandId.make(`cancel-followup-${outcome}`),
              threadId: child.childThreadId,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
        }
        yield* eventSink.write({
          commandId: reconcileCommandId(`followup-finish-${outcome}`),
          events: [
            {
              id: EventId.make(`event:followup-question-${outcome}`),
              type: "runtime-request.updated",
              threadId: child.childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: RuntimeRequestId.make(`request:followup-${outcome}`),
                nodeId: run.rootNodeId!,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make(`event:followup-finish-${outcome}`),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                ...run,
                status:
                  outcome === "stopped"
                    ? "interrupted"
                    : outcome === "restarted" ||
                        outcome === "overlapping" ||
                        outcome === "after-cancel" ||
                        outcome === "cancelled"
                      ? "completed"
                      : outcome,
                startedAt: now,
                completedAt: now,
              },
            },
          ],
        });
        const sql = yield* SqlClient.SqlClient;
        if (outcome === "interrupted") {
          // Answering this run's question must not hydrate unrelated history.
          yield* sql`INSERT INTO orchestration_v2_projection_nodes
              (node_id, thread_id, run_id, root_node_id, kind, status, payload_json)
              VALUES ('old-question', ${child.childThreadId}, 'old-run', 'old-node', 'user_input_request',
                'completed', '{"obsolete":true}')`;
        }
        yield* orchestrator.recoverDelegatedTasks;
        if (outcome === "interrupted") {
          yield* sql`DELETE FROM orchestration_v2_projection_nodes WHERE node_id = 'old-question'`;
        }
        // Only an interrupted or cancelled follow-up ends its question, even after the original
        // was cancelled.
        const ended = outcome === "stopped" || outcome === "interrupted" || outcome === "cancelled";
        const { runtimeRequests } = yield* orchestrator.getThreadProjection(child.childThreadId);
        assert.equal(runtimeRequests[0]?.status, ended ? "resolved" : "pending");
        const finished = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.deepEqual(
          finished.subagents.find((task) => task.id === child.taskId),
          original,
        );
        const followup = finished.subagents.find((task) => task.id === run.delegatedTaskId)!;
        if (outcome === "overlapping") {
          const later = finished.subagents.find(
            (task) =>
              task.childThreadId === child.childThreadId &&
              task.id !== child.taskId &&
              task.id !== followup.id,
          )!;
          assert.equal(later.status, "pending");
          assert.isNull(later.result);
        }
        assert.equal(
          followup.status,
          outcome === "stopped" || outcome === "cancelled"
            ? "interrupted"
            : outcome === "restarted" || outcome === "overlapping" || outcome === "after-cancel"
              ? "completed"
              : outcome,
        );
        assert.equal(
          followup.completionDelivery?.state,
          outcome === "stopped" || outcome === "cancelled" ? "disposed" : "claimed",
        );
        assert.equal(followup.cancelledRunId, outcome === "cancelled" ? run.id : undefined);
        if (outcome !== "stopped" && outcome !== "cancelled") {
          const wake = (yield* Ref.get(offers)).find(
            (request) =>
              request.threadId === parentThreadId &&
              request.delegatedCompletion?.messageId !== firstWake.delegatedCompletion?.messageId,
          );
          assert.isDefined(wake);
          assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
          assert.notEqual(
            wake.delegatedCompletion?.messageId,
            firstWake.delegatedCompletion?.messageId,
          );
        }
        assert.equal(
          finished.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === child.childThreadId,
          ).length,
          2,
        );
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
        assert.equal(recovered.contextTransfers.length, finished.contextTransfers.length);
        if (outcome === "completed") {
          const automaticMessageId = MessageId.make("message:followup-automatic-wake");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make("command:followup-automatic-wake"),
            threadId: child.childThreadId,
            messageId: automaticMessageId,
            text: "A monitor reported new output.",
            attachments: [],
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "Monitor updated",
            },
            dispatchMode: { type: "queue_after_active" },
          });
          const automatic = (yield* orchestrator.getThreadProjection(
            child.childThreadId,
          )).runs.find((run) => run.userMessageId === automaticMessageId)!;
          assert.isUndefined(automatic.delegatedTaskId);
          yield* eventSink.write({
            commandId: reconcileCommandId("followup-automatic-finished"),
            events: [
              {
                id: EventId.make("event:followup-automatic-finished"),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: automatic.id,
                occurredAt: now,
                payload: { ...automatic, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTasks;
          const afterAutomatic = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(afterAutomatic.subagents, recovered.subagents);
          assert.equal(afterAutomatic.contextTransfers.length, recovered.contextTransfers.length);
          const control = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: "followup-control-child",
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;
          const afterControl = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(
            afterControl.subagents.find((task) => task.id === control.taskId)?.completionDelivery
              ?.state,
            "claimed",
          );
          assert.equal(
            afterControl.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === control.childThreadId,
            ).length,
            1,
          );
        }
      }),
  );
});

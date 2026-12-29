import { assert, it } from "@effect/vitest";
import {
  COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS,
  ComposerContextId,
  CommandId,
  EnvironmentId,
  MessageId,
  EventId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
} from "@liverary/contracts";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@liverary/shared/assistantCitations";
import { projectComposerContextForProvider } from "@liverary/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import { checkpointWorkspace } from "@liverary/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");

const runSelection = {
  instanceId,
  model: "test-model",
  options: [{ id: "effort", value: "xhigh" }],
};
const composerSelection = {
  ...runSelection,
  options: [...runSelection.options, { id: "fastMode", value: false }],
};

const nextTurnSelectionHarness = Effect.fn("nextTurnSelectionHarness")(function* (
  name: string,
  canRestart = false,
  canSteer = true,
  interruptTurn: Effect.Effect<void> = Effect.void,
  steeringAcceptsAttachments = true,
  nativeGoals?: boolean,
  onSteer: (
    turn: ProviderAdapter.ProviderAdapterSteerInput,
  ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterError> = () => Effect.void,
  extraAdapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]> = [],
  needsOwnTurn?: ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"],
) {
  const driver = ProviderDriverKind.make(nativeGoals === undefined ? "codex" : "antigravity");
  const cwd = yield* checkpointWorkspace(name);
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const started: ProviderAdapter.ProviderAdapterTurnInput[] = [];
  const steered: string[] = [];
  const steeredSelections: Array<ModelSelection | undefined> = [];
  const interrupted: ProviderTurnId[] = [];
  const capabilities = {
    ...CodexProviderCapabilities,
    turns: {
      ...CodexProviderCapabilities.turns,
      supportsActiveSteering: canSteer,
      supportsSteeringByInterruptRestart: canRestart,
      activeSteeringAcceptsAttachments: steeringAcceptsAttachments,
      ...(nativeGoals === undefined ? {} : { supportsNativeGoals: nativeGoals }),
    },
  };
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    ...(needsOwnTurn === undefined ? {} : { needsOwnTurn }),
    openSession: (input) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const turnUpdated = (
          turn: ProviderAdapter.ProviderAdapterTurnInput,
          status: "running" | "interrupted",
        ) =>
          Queue.offer(events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: {
              id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
              providerThreadId: turn.providerThread.id,
              nodeId: turn.rootNodeId,
              runAttemptId: turn.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native:${turn.attemptId}`,
                strength: "strong",
              },
              ordinal: turn.providerTurnOrdinal,
              status,
              startedAt: now,
              completedAt: status === "running" ? null : now,
            },
          });
        const startTurn = (turn: ProviderAdapter.ProviderAdapterTurnInput) =>
          Effect.gen(function* () {
            started.push(turn);
            yield* turnUpdated(turn, "running");
          });
        return {
          instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: runSelection.model,
            capabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn,
          compactThread: startTurn,
          steerTurn: (turn) =>
            Effect.sync(() => {
              steered.push(turn.message.text);
              steeredSelections.push(turn.modelSelection);
            }).pipe(Effect.andThen(onSteer(turn))),
          interruptTurn: ({ providerTurnId }) =>
            Effect.sync(() => {
              interrupted.push(providerTurnId);
            }).pipe(
              Effect.andThen(interruptTurn),
              Effect.andThen(
                Effect.forEach(
                  started.filter(
                    (turn) =>
                      ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
                  ),
                  (turn) =>
                    turnUpdated(turn, "interrupted").pipe(
                      Effect.andThen(
                        Queue.offer(events, {
                          type: "turn.terminal",
                          driver,
                          providerThreadId: turn.providerThread.id,
                          providerTurnId,
                          runOrdinal: turn.runOrdinal,
                          status: "interrupted",
                          failure: null,
                          threadDisposition: "reusable",
                        }),
                      ),
                    ),
                  { discard: true },
                ),
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const layer = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([adapter, ...extraAdapters]),
    { runEffectWorker: false },
  );
  const startFirstTurn = Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make(`thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make(`project:${name}`),
      title: "Steer with changed options",
      modelSelection: runSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("message:first"),
      text: "first",
      attachments: [],
      modelSelection: runSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(running);
    // Ingestion checks turn ownership under this lock after committing the running turn.
    yield* (yield* ThreadCommandExecutor.ThreadCommandExecutor).withLock(threadId, Effect.void);
    return threadId;
  });
  return { cwd, events, started, steered, steeredSelections, interrupted, layer, startFirstTurn };
});

it.effect.each([
  { notice: "delegated task question", goal: null, steers: true },
  { notice: "delegated task question", goal: null, steers: false, summary: "/review is ready" },
  { notice: "background command", goal: "active", steers: true },
  { notice: "background command", goal: "active", steers: false, outputSchema: { type: "object" } },
  { notice: "background command", goal: null, steers: false },
  { notice: "pull request watch", goal: "active", steers: true },
  { notice: "pull request watch", goal: null, steers: false },
] as const)(
  "a $notice notice steers into the running turn: $steers (goal $goal)",
  ({ notice, goal, steers, ...row }) =>
    Effect.gen(function* () {
      const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(
        `notice-steer-${notice.replaceAll(" ", "-")}-${goal ?? "none"}-${steers}`,
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = yield* startFirstTurn;
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:composer-selection"),
              type: "thread.model-selection-updated",
              threadId,
              providerInstanceId: instanceId,
              occurredAt: yield* DateTime.now,
              payload: { ...thread, modelSelection: composerSelection },
            },
          ],
        });
        if (goal !== null) {
          const providerThread = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads[0]!;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:goal-active"),
                type: "provider-thread.updated",
                threadId,
                occurredAt: yield* DateTime.now,
                payload: { ...providerThread, goal: { objective: "Ship it", status: goal } },
              },
            ],
          });
        }
        const messageId = MessageId.make("message:notice");
        const summary =
          notice === "pull request watch"
            ? "Pull request checks passed"
            : notice === "delegated task question"
              ? "summary" in row
                ? row.summary
                : "Delegated task has a question"
              : "Background command finished";
        const text =
          notice === "pull request watch" ? summary : `${summary}\nexit 0: built 12 files`;
        let notification: NonNullable<OrchestrationV2ConversationMessage["notification"]>;
        if (notice === "pull request watch") {
          const key = { host: "github.com", repository: "example/repo", number: 1 };
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("notice-watch"),
            threadId,
            ...key,
            watching: true,
            link: { url: "https://github.com/example/repo/pull/1", source: "agent" },
          });
          const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
          assert.isDefined(watch);
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make("notice-watch-sync"),
            threadId,
            ...key,
            startedAt: watch.startedAt,
            watch,
            wake: {
              messageId,
              text,
              notification: { source: { kind: "monitor" }, outcome: "updated", summary },
            },
          });
          notification = {
            source: {
              kind: "monitor",
              pullRequest: { ...key, watchStartedAt: watch.startedAt, headSha: watch.headSha },
            },
            outcome: "updated",
            summary,
          };
        } else {
          notification =
            notice === "delegated task question"
              ? {
                  source: {
                    kind: "delegated_task",
                    taskIds: [NodeId.make("task:question")],
                    childThreadId: ThreadId.make("thread:question-child"),
                  },
                  outcome: "updated",
                  summary,
                }
              : { source: { kind: "command" }, outcome: "completed", summary };
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("notice-wake"),
            threadId,
            messageId,
            text,
            notification,
            ...("outputSchema" in row ? { outputSchema: row.outputSchema } : {}),
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
        }
        yield* worker.drain();
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(steered, steers ? [text] : []);
        assert.lengthOf(started, 1);
        assert.equal(
          after.runs.some((run) => run.status === "queued"),
          !steers,
        );
        if ("outputSchema" in row) {
          assert.deepEqual(
            after.runs.find((run) => run.status === "queued")?.outputSchema,
            row.outputSchema,
          );
        }
        const message = after.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.notification, notification);
        if (steers) assert.equal(message?.runId, started[0]?.runId);
        assert.deepEqual(after.thread.modelSelection, composerSelection);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["auto", "deferred", "edit", "promote-edited"] as const)(
  "rejects expanded steering input before commit: %s",
  (delivery) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { started, steered, interrupted, layer, startFirstTurn } =
          yield* nextTurnSelectionHarness(`oversized-steer-${delivery}`, true);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sink = yield* EventSink.EventSinkV2;
          const threadId = yield* startFirstTurn;
          const first = started[0]!;
          const citation = serializeAssistantCitation({
            version: 1,
            environmentId: EnvironmentId.make("env"),
            threadId,
            messageId: MessageId.make("assistant"),
            text: "\u0001".repeat(8_000),
            start: 0,
            end: 8_000,
            prefix: "",
            suffix: "",
          });
          const text = `${"x".repeat(80_000)}${citation}`;
          // Context excerpts are not part of the limit, matching the web composer's check.
          const largeContextText =
            "Read [one](liverary-context://v1/terminal/one) and [two](liverary-context://v1/terminal/two)";
          const context = {
            version: 1 as const,
            records: (["one", "two"] as const).map((id) => ({
              version: 1 as const,
              kind: "terminal" as const,
              contextId: ComposerContextId.make(id),
              label: id,
              terminalId: "terminal",
              terminalLabel: "Terminal",
              lineStart: 1,
              lineEnd: 1,
              text: "y".repeat(COMPOSER_CONTEXT_TERMINAL_TEXT_MAX_CHARS),
            })),
          };
          assert.isBelow(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
          assert.isAbove(
            expandAssistantCitationsForProvider(text).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          assert.isAbove(
            projectComposerContextForProvider({
              text: largeContextText,
              records: context.records,
            }).length,
            PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
          );
          if (delivery === "deferred") {
            const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("turn-not-ready"),
                  type: "provider-turn.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...turn, status: "pending" },
                },
              ],
            });
          }
          const commandId = CommandId.make("oversized-steer");
          let command: Parameters<typeof orchestrator.dispatch>[0] = {
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: MessageId.make("oversized"),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: delivery === "deferred" ? "steer" : "auto",
            createdBy: "user",
            creationSource: "mobile",
          };
          if (delivery === "edit" || delivery === "promote-edited") {
            yield* orchestrator.dispatch({
              ...command,
              commandId: CommandId.make("queue"),
              text: "Initially valid queued message",
              dispatchMode: { type: "queue_after_active" },
              deliveryIntent: undefined,
            });
            const saved = yield* orchestrator.getThreadProjection(threadId);
            const queued = saved.runs.find((run) => run.status === "queued")!;
            if (delivery === "edit") {
              command = { type: "queued-run.edit", commandId, threadId, runId: queued.id, text };
            } else {
              // A previously saved edit can exceed the current input limit.
              const message = saved.messages.find(
                (candidate) => candidate.id === queued.userMessageId,
              )!;
              yield* sink.write({
                events: [
                  {
                    id: EventId.make("oversized-saved-edit"),
                    type: "message.updated",
                    threadId,
                    runId: queued.id,
                    occurredAt: yield* DateTime.now,
                    payload: { ...message, text },
                  },
                ],
              });
              command = {
                type: "queued-message.promote-to-steer",
                commandId,
                threadId,
                queuedRunId: queued.id,
                targetRunId: first.runId,
              };
            }
          }
          const before = yield* orchestrator.getThreadProjection(threadId);
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const error = yield* orchestrator.dispatch(command).pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorCommandRejectedError);
          assert.equal(
            userFacingDispatchErrorMessage(error),
            `Message exceeds 120,000 characters after expanding quotes (it has ${expandAssistantCitationsForProvider(text).length.toLocaleString("en-US")}). Shorten it and try again.`,
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
          assert.deepEqual(yield* sink.readByCommandId({ commandId }).pipe(Stream.runCollect), []);
          yield* worker.drain();
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), before);
          assert.deepEqual(steered, []);
          assert.deepEqual(interrupted, []);
          assert.lengthOf(started, 1);
          if (delivery === "auto") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make("large-context-steer"),
              threadId,
              messageId: MessageId.make("large-context"),
              text: largeContextText,
              context,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              deliveryIntent: "auto",
              createdBy: "user",
              creationSource: "mobile",
            });
            yield* worker.drain();
            assert.lengthOf(steered, 1);
          }
        }).pipe(Effect.provide(layer));
      }),
    ),
);

it.effect("replays an accepted steer after its target turn completes", () =>
  Effect.gen(function* () {
    const name = "steer-retry-after-completion";
    const { events, started, steered, layer, startFirstTurn } =
      yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const input = {
        projectId: ProjectId.make(`project:${name}`),
        commandId: CommandId.make("steer"),
        threadId,
        messageId: MessageId.make("message:steer"),
        text: "Please report the test result",
        attachments: [],
        mode: "steer",
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const accepted = yield* threadManagement.sendToThread(input);
      assert.equal(accepted.delivery, "steered");
      yield* worker.drain();

      const waiting = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === accepted.run.id &&
            event.payload.status === "completed",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      const turn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* Queue.offer(events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: { ...turn, status: "completed", completedAt: yield* DateTime.now },
      });
      yield* Queue.offer(events, {
        type: "turn.terminal",
        driver,
        providerThreadId: turn.providerThreadId,
        providerTurnId: turn.id,
        runOrdinal: accepted.run.ordinal,
        status: "completed",
        failure: null,
        threadDisposition: "reusable",
      });
      yield* Fiber.join(waiting);
      yield* worker.drain();

      const replayed = yield* threadManagement.sendToThread(input);
      assert.equal(replayed.dispatch.replayed, true);
      assert.equal(replayed.delivery, accepted.delivery);
      assert.equal(replayed.message.id, accepted.message.id);
      assert.equal(replayed.run.id, accepted.run.id);
      assert.equal(replayed.run.status, "completed");
      yield* worker.drain();
      assert.lengthOf(started, 1);

      const fresh = yield* threadManagement.sendToThread({
        ...input,
        commandId: CommandId.make("fresh-steer"),
        messageId: MessageId.make("message:fresh-steer"),
      });
      assert.equal(fresh.delivery, "started");
      assert.notEqual(fresh.run.id, accepted.run.id);
      yield* worker.drain();
      assert.deepEqual(steered, [
        `[Liverary: this message came through Liverary's tools, not from the user typing in this chat.]\n\n${input.text}`,
      ]);
      assert.lengthOf(started, 2);
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

it.effect("an agent's auto send steers past its own explicitly queued message", () =>
  Effect.gen(function* () {
    const name = "agent-auto-after-explicit-queue";
    const { started, steered, layer, startFirstTurn } = yield* nextTurnSelectionHarness(name);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const manager = yield* ThreadManagementService.ThreadManagementService;
      const threadId = yield* startFirstTurn;
      const sender = {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:sender"),
      } as const;
      const send = (text: string, mode: "auto" | "queue") =>
        manager.sendToThread({
          projectId: ProjectId.make(`project:${name}`),
          threadId,
          commandId: CommandId.make(text),
          messageId: MessageId.make(text),
          text,
          attachments: [],
          mode,
          ...sender,
        });
      const later = yield* send("later", "queue");
      const now = yield* send("now", "auto");
      yield* worker.drain();

      const projection = yield* orchestrator.getThreadProjection(threadId);
      for (const id of ["later", "now"]) {
        assert.deepInclude(projection.messages.find((message) => message.id === id) ?? {}, sender);
      }
      assert.deepInclude(
        projection.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === "now",
        ) ?? {},
        { ...sender, inputIntent: "steer" },
      );
      assert.deepEqual(
        {
          later: later.delivery,
          now: now.delivery,
          targetsRunningTurn: now.run.id === started[0]?.runId,
          adapterReceived: steered.map((text) => text.split("\n").at(-1)),
          queuedRunIds: projection.runs
            .filter((run) => run.status === "queued")
            .map((run) => run.id),
        },
        {
          later: "queued",
          now: "steered",
          targetsRunningTurn: true,
          adapterReceived: ["now"],
          queuedRunIds: [later.run.id],
        },
      );
    }).pipe(
      Effect.provide(
        ThreadManagementService.layer.pipe(
          Layer.provideMerge(layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            CommandReceiptStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
          ),
        ),
      ),
    );
  }),
);

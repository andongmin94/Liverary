function formatQuestionReplyText(
  question: {
    readonly options: ReadonlyArray<{
      readonly label: string;
      readonly value?: string | undefined;
    }>;
  },
  answer: string | ReadonlyArray<string>,
): string {
  const resolve = (entry: string) =>
    question.options.find((option) => option.value === entry)?.label ?? entry;
  return (typeof answer === "string" ? resolve(answer) : answer.map(resolve).join(", ")).trim();
}
import {
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  TrimmedNonEmptyString,
} from "@liverary/contracts";
import type { IdAllocatorV2 } from "@liverary/provider-core/server/IdAllocator";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CanRememberProjectApproval } from "./CommandPolicy.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";
import {
  mapDispatchError,
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "./OrchestratorErrors.ts";
import type {
  ProjectionRuntimeResponseContext,
  ProjectionStoreV2Shape,
} from "./ProjectionStore.ts";

type ResponseCommand = Extract<OrchestrationV2Command, { type: "runtime-request.respond" }>;
type Request = NonNullable<ProjectionRuntimeResponseContext["request"]>;
type QuestionCard = Extract<OrchestrationV2TurnItem, { type: "user_input_request" }>;

const isMessageQuestionAnswer = Schema.is(
  Schema.Union([TrimmedNonEmptyString, Schema.NonEmptyArray(TrimmedNonEmptyString)]),
);

// Validate before resolving the request: adapters may otherwise coerce unusable answers.
const decodeUserInputAnswers = Schema.decodeUnknownEffect(
  Schema.Record(
    Schema.String,
    Schema.Union([
      Schema.String,
      Schema.Array(Schema.String),
      Schema.Struct({ answers: Schema.Array(Schema.String) }),
    ]),
  ),
);

export const loadResponseContext = Effect.fn("Orchestrator.loadResponseContext")(function* (
  store: ProjectionStoreV2Shape,
  command: Pick<ResponseCommand, "threadId" | "requestId">,
) {
  return yield* store
    .getRuntimeResponseContext(command.threadId, command.requestId)
    .pipe(
      Effect.mapError(
        (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
      ),
    );
});

export const prepareRuntimeResponse = Effect.fn("Orchestrator.prepareRuntimeResponse")(function* (
  command: ResponseCommand,
  context: ProjectionRuntimeResponseContext,
) {
  const runtimeRequest = context.request;
  if (runtimeRequest === undefined) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `Runtime request ${command.requestId} was not found.`,
    });
  }
  if (runtimeRequest.status !== "pending") {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: `Runtime request ${command.requestId} is ${runtimeRequest.status}.`,
    });
  }
  if (runtimeRequest.responseCapability.type === "not_resumable") {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: runtimeRequest.responseCapability.reason,
    });
  }
  if (
    command.feedback !== undefined &&
    (runtimeRequest.responseCapability.type !== "live" ||
      !runtimeRequest.responseCapability.supportsFeedback ||
      runtimeRequest.kind === "user_input" ||
      command.decision !== "decline" ||
      !command.feedback.trim())
  ) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Feedback requires a live approval that supports it and a decline decision.",
    });
  }
  const providerSessionId =
    runtimeRequest.responseCapability.type === "live"
      ? runtimeRequest.responseCapability.providerSessionId
      : null;
  return { runtimeRequest, providerSessionId };
});

export const normalizeRuntimeAnswers = Effect.fn("Orchestrator.normalizeRuntimeAnswers")(function* (
  command: ResponseCommand,
  runtimeRequest: Request,
  approvalTurnItem: ProjectionRuntimeResponseContext["item"],
) {
  let answers = command.answers;
  if (runtimeRequest.kind === "user_input" && answers !== undefined) {
    const decoded = yield* decodeUserInputAnswers(answers).pipe(mapDispatchError(command));
    answers = Object.fromEntries(
      Object.entries(decoded).map(([questionId, answer]) => [
        questionId,
        typeof answer === "object" && "answers" in answer ? answer.answers : answer,
      ]),
    );
  }
  if (
    command.decision === "acceptAlways" &&
    approvalTurnItem?.type === "approval_request" &&
    approvalTurnItem.options?.some(
      (option) => option.decision === "acceptAlways" && option.scope === "project",
    ) &&
    !(yield* CanRememberProjectApproval)
  ) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Changing project tool approvals requires permission to change settings.",
    });
  }
  const resolvedNodeStatus =
    command.decision === "decline" || command.decision === "cancel"
      ? ("cancelled" as const)
      : ("completed" as const);
  const sendMessage =
    runtimeRequest.responseCapability.type === "message" && resolvedNodeStatus !== "cancelled";
  // Unknown IDs lose text or attach unrelated files to the follow-up message.
  if (
    (runtimeRequest.responseCapability.type === "live" || sendMessage) &&
    approvalTurnItem?.type === "user_input_request" &&
    (answers !== undefined || command.attachmentsByQuestionId !== undefined)
  ) {
    const questionIds = new Set(approvalTurnItem.questions.map((question) => question.id));
    const unknownKey = [
      ...Object.keys(answers ?? {}),
      ...Object.keys(command.attachmentsByQuestionId ?? {}),
    ].find((key) => !questionIds.has(key));
    if (unknownKey !== undefined) {
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: `No question has the id "${unknownKey}". Key each answer by a question id.`,
      });
    }
  }
  const messageCard =
    sendMessage && approvalTurnItem?.type === "user_input_request" ? approvalTurnItem : null;
  if (sendMessage && messageCard === null) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "The question for this request was not found.",
    });
  }
  return { answers, resolvedNodeStatus, messageCard };
});

export const questionReplyText = Effect.fn("Orchestrator.questionReplyText")(function* (
  command: ResponseCommand,
  approvalTurnItem: QuestionCard,
  answers: ResponseCommand["answers"],
) {
  const replies: string[] = [];
  for (const question of approvalTurnItem.questions) {
    const answer = answers?.[question.id];
    if (
      question.multiSelect === true &&
      question.required !== true &&
      Array.isArray(answer) &&
      answer.length === 0
    ) {
      replies.push(`${question.question}\nNone selected`);
      continue;
    }
    const answered = isMessageQuestionAnswer(answer);
    // Clients send "" for a skipped optional question or an attachment-only answer.
    if (!answered && !command.attachmentsByQuestionId?.[question.id]?.length) {
      if (question.required === false) continue;
      return yield* new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Answer each question before sending.",
      });
    }
    if (!answered) {
      replies.push(question.question);
      continue;
    }
    replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
  }
  if (replies.length === 0) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Enter an answer before sending.",
    });
  }
  return replies.join("\n\n");
});

export const runtimeResponseEvents = Effect.fn("Orchestrator.runtimeResponseEvents")(function* (
  projectionStore: ProjectionStoreV2Shape,
  idAllocator: IdAllocatorV2["Service"],
  input: {
    readonly command: ResponseCommand;
    readonly context: ProjectionRuntimeResponseContext;
    readonly runtimeRequest: Request;
    readonly answers: ResponseCommand["answers"];
    readonly resolvedNodeStatus: "completed" | "cancelled";
    readonly now: DateTime.Utc;
  },
) {
  const { command, context, runtimeRequest, answers, resolvedNodeStatus, now } = input;
  const { node: requestNode, item: approvalTurnItem, session: providerSession } = context;
  const events: UnallocatedDomainEvent[] = [];
  const provider =
    providerSession === undefined
      ? {}
      : { driver: providerSession.driver, providerInstanceId: providerSession.providerInstanceId };
  const resolvedRequest = {
    ...runtimeRequest,
    status: "resolved" as const,
    resolvedAt: now,
    ...(command.decision === undefined ? {} : { decision: command.decision }),
    ...(command.feedback === undefined ? {} : { feedback: command.feedback }),
    ...(answers === undefined ? {} : { answers }),
  };
  const replies: string[] = [];
  if (
    runtimeRequest.responseCapability.type === "live" &&
    approvalTurnItem?.type === "user_input_request" &&
    resolvedNodeStatus === "completed"
  ) {
    for (const question of approvalTurnItem.questions) {
      const answer = answers?.[question.id];
      if (!isMessageQuestionAnswer(answer)) continue;
      replies.push(`${question.question}\n${formatQuestionReplyText(question, answer)}`);
    }
  }
  // A live answer already reached the agent; clients fold its record into the question card.
  // Without a stamped responder the answer stays only on the question, not as anyone's message.
  const userReply =
    command.feedback !== undefined
      ? {
          messageId: MessageId.make(`approval-feedback:${command.requestId}`),
          text: command.feedback,
          createdBy: "user" as const,
          creationSource: "server" as const,
        }
      : runtimeRequest.responseCapability.type === "live" &&
          replies.length > 0 &&
          command.createdBy !== undefined
        ? {
            messageId: MessageId.make(`async-answer:${command.requestId}`),
            text: replies.join("\n\n"),
            createdBy: command.createdBy,
            creationSource: command.creationSource ?? "server",
          }
        : undefined;
  if (userReply !== undefined) {
    const { messageId } = userReply;
    // Record the reply for every client without dispatching a prompt to the parent agent.
    events.push({
      type: "message.updated",
      threadId: command.threadId,
      ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
      nodeId: runtimeRequest.nodeId,
      occurredAt: now,
      payload: {
        id: messageId,
        threadId: command.threadId,
        runId: requestNode?.runId ?? null,
        nodeId: runtimeRequest.nodeId,
        role: "user",
        text: userReply.text,
        attachments: [],
        streaming: false,
        createdBy: userReply.createdBy,
        creationSource: userReply.creationSource,
        createdAt: now,
        updatedAt: now,
      },
    });
    events.push({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
      nodeId: runtimeRequest.nodeId,
      occurredAt: now,
      payload: {
        id: idAllocator.derive.userTurnItem({ messageId }),
        threadId: command.threadId,
        runId: requestNode?.runId ?? null,
        nodeId: runtimeRequest.nodeId,
        providerThreadId: context.item?.providerThreadId ?? requestNode?.providerThreadId ?? null,
        providerTurnId: runtimeRequest.providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: yield* projectionStore
          .getNextTurnItemOrdinal(command.threadId)
          .pipe(
            Effect.mapError(
              (cause) => new OrchestratorProjectionError({ threadId: command.threadId, cause }),
            ),
          ),
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId,
        inputIntent: "steer",
        text: userReply.text,
        attachments: [],
        createdBy: userReply.createdBy,
        creationSource: userReply.creationSource,
      },
    });
  }
  events.push({
    type: "runtime-request.updated",
    threadId: command.threadId,
    ...(requestNode?.runId == null ? {} : { runId: requestNode.runId }),
    nodeId: runtimeRequest.nodeId,
    ...provider,
    occurredAt: now,
    payload: resolvedRequest,
  });
  if (requestNode !== undefined) {
    events.push({
      type: "node.updated",
      threadId: command.threadId,
      ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
      nodeId: requestNode.id,
      ...provider,
      occurredAt: now,
      payload: {
        ...requestNode,
        status: resolvedNodeStatus,
        completedAt: now,
      },
    });
  }

  if (approvalTurnItem !== undefined) {
    events.push({
      type: "turn-item.updated",
      threadId: command.threadId,
      ...(approvalTurnItem.runId === null ? {} : { runId: approvalTurnItem.runId }),
      ...(approvalTurnItem.nodeId === null ? {} : { nodeId: approvalTurnItem.nodeId }),
      ...provider,
      occurredAt: now,
      payload: {
        ...approvalTurnItem,
        ...(approvalTurnItem.type === "user_input_request" && answers !== undefined
          ? {
              questionAnswer: {
                requestId: command.requestId,
                answers,
                attachmentsByQuestionId: command.attachmentsByQuestionId ?? {},
                questionTextById: Object.fromEntries(
                  approvalTurnItem.questions.map((question) => [question.id, question.question]),
                ),
              },
              ...(command.answeredBy === undefined ? {} : { answeredBy: command.answeredBy }),
            }
          : {}),
        status: resolvedNodeStatus,
        completedAt: now,
        updatedAt: now,
      },
    });
  }
  return events;
});

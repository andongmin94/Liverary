import type { OrchestrationV2ServerCommand, ThreadId } from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { CommandReceiptStoreV2, CommandReceiptV2 } from "./CommandReceiptStore.ts";
import type { EventSinkV2 } from "./EventSink.ts";
import {
  mapDispatchError,
  OrchestratorCommandIdConflictError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandRejectedError,
  OrchestratorDispatchError,
  OrchestratorRuntimeModeAboveCeilingError,
  type OrchestratorV2Error,
} from "./OrchestratorErrors.ts";
import { isRuntimePolicyAboveCeilingError } from "./RuntimePolicy.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";

export function commandThreadId(command: OrchestrationV2ServerCommand): ThreadId {
  switch (command.type) {
    case "delegated_task.request":
    case "delegated_task.remote.request":
    case "delegated_task.remote.complete":
    case "delegated_task.remote.start":
    case "delegated_task.remote.stop":
    case "delegated_task.wake-policy":
    case "delegated_task.completion-delivery.acknowledge":
    case "delegated_task.completion-delivery.dispose":
    case "thread.created.record":
      return command.parentThreadId;
    case "thread.fork":
    case "thread.merge_back":
      return command.targetThreadId;
    default:
      return command.threadId;
  }
}

// Two dispatches can reach the receipt table under different thread locks.
// Check identity before returning either stored events or a rejection.
function receiptConflict(command: OrchestrationV2ServerCommand, receipt: CommandReceiptV2) {
  const threadId = commandThreadId(command);
  if (receipt.threadId === threadId && receipt.commandType === command.type) return undefined;
  return new OrchestratorCommandIdConflictError({
    commandId: command.commandId,
    commandType: command.type,
    receiptCommandType: receipt.commandType,
    receiptThreadId: receipt.threadId,
    commandThreadId: threadId,
  });
}

export function commandReceiptError(
  command: OrchestrationV2ServerCommand,
  receipt: CommandReceiptV2,
) {
  const conflict = receiptConflict(command, receipt);
  if (conflict !== undefined) return conflict;
  if (receipt.status === "rejected") {
    return new OrchestratorCommandPreviouslyRejectedError({
      commandId: command.commandId,
      commandType: command.type,
      detail: receipt.error ?? "Previously rejected.",
    });
  }
  return undefined;
}

// A settle that ended nothing still records a receipt. A replayed Stop must not
// settle work that started after the original command.
export const recordNoOp = Effect.fn("Orchestrator.recordNoOp")(function* (
  command: OrchestrationV2ServerCommand,
  commandReceipts: CommandReceiptStoreV2["Service"],
  eventSink: EventSinkV2["Service"],
) {
  const threadId = commandThreadId(command);
  const resultSequence = yield* eventSink
    .latestSequence({ threadId })
    .pipe(mapDispatchError(command));
  const inserted = yield* commandReceipts
    .insertIfAbsent({
      commandId: command.commandId,
      threadId,
      commandType: command.type,
      acceptedAt: yield* DateTime.now,
      resultSequence,
      status: "accepted",
      error: null,
    })
    .pipe(mapDispatchError(command));
  if (inserted) return { resultSequence, existing: undefined };
  const receipt = yield* commandReceipts
    .getByCommandId(command.commandId)
    .pipe(mapDispatchError(command));
  if (Option.isNone(receipt)) {
    return yield* new OrchestratorDispatchError({
      commandId: command.commandId,
      commandType: command.type,
      cause: "Conflicting receipt is not a thread command receipt.",
    });
  }
  return { resultSequence: receipt.value.resultSequence, existing: receipt.value };
});

const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);

/** The ceiling refusal under however many dispatch errors wrapped it on the way out. */
function runtimePolicyCeilingCause(error: unknown) {
  let current = error;
  while (isOrchestratorDispatchError(current)) current = current.cause;
  return isRuntimePolicyAboveCeilingError(current) ? current : undefined;
}

export const rejectCommand = Effect.fn("Orchestrator.rejectCommand")(function* (
  command: OrchestrationV2ServerCommand,
  eventSink: EventSinkV2["Service"],
  cause: OrchestratorV2Error,
) {
  // Refusals depend on modes the user can change; a recorded rejection would block the retry.
  if (
    cause._tag === "OrchestratorThreadAboveModeLimitError" ||
    cause._tag === "OrchestratorRuntimeModeAboveCeilingError" ||
    cause._tag === "OrchestratorSteerBlockedByQuestionError"
  ) {
    return yield* cause;
  }
  // Resolving a turn's policy refuses the same way, from inside the decision.
  const ceiling = runtimePolicyCeilingCause(cause);
  if (ceiling !== undefined) {
    const { threadId, runtimeMode, maxRuntimeMode, organization } = ceiling;
    return yield* new OrchestratorRuntimeModeAboveCeilingError({
      commandId: command.commandId,
      threadId,
      refused: "turn",
      runtimeMode,
      maxRuntimeMode,
      organization,
    });
  }
  // The steer was already accepted. Its pending message drives recovery until
  // a follow-up commits, so a failed plan must not consume its command ID.
  if (command.type === "message.dispatch" && command.steerFollowUpOfRunId !== undefined) {
    return yield* cause;
  }
  const rejectedAt = yield* DateTime.now;
  const receipt = yield* eventSink
    .commitRejectedCommand({
      commandId: command.commandId,
      threadId: commandThreadId(command),
      commandType: command.type,
      rejectedAt,
      error:
        userFacingDispatchErrorMessage(cause) ??
        (cause instanceof Error ? cause.message : String(cause)),
    })
    .pipe(mapDispatchError(command));
  const conflict = receiptConflict(command, receipt);
  if (conflict !== undefined) return yield* conflict;
  // Intake can release claimed files on a confirmed rejection. A dispatch error
  // alone can also mean we lost the result after committing the message.
  const mayHaveClaimedFiles =
    command.type === "queued-run.edit" ||
    (command.type === "message.dispatch" && command.attachments.length > 0) ||
    (command.type === "runtime-request.respond" &&
      Object.values(command.attachmentsByQuestionId ?? {}).some((files) => files.length > 0));
  if (
    mayHaveClaimedFiles &&
    receipt.status === "rejected" &&
    cause._tag === "OrchestratorDispatchError"
  ) {
    return yield* new OrchestratorCommandRejectedError({
      commandId: cause.commandId,
      commandType: cause.commandType,
      cause: cause.cause,
    });
  }
  return yield* cause;
});

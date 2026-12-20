import {
  CommandId,
  RuntimeRequestId,
  orchestratorMcpQuestionBlocksSend,
  managedRuntimeModeCeilingMessage,
  type OrchestrationV2ServerCommand,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  ThreadId,
} from "@liverary/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class OrchestratorDispatchError extends Schema.TaggedError<
  OrchestratorDispatchError,
  { readonly brand: unique symbol }
>()("OrchestratorDispatchError", {
  commandId: CommandId,
  commandType: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to dispatch orchestration command ${this.commandType} (${this.commandId}).`;
  }
}

export class OrchestratorThreadAlreadyExistsError extends Schema.TaggedError<
  OrchestratorThreadAlreadyExistsError,
  { readonly brand: unique symbol }
>()("OrchestratorThreadAlreadyExistsError", { commandId: CommandId, threadId: ThreadId }) {
  override get message(): string {
    return `Thread ${this.threadId} already exists. Use a new thread id.`;
  }
}

export class OrchestratorCommandRejectedError extends Schema.TaggedError<
  OrchestratorCommandRejectedError,
  { readonly brand: unique symbol }
>()("OrchestratorCommandRejectedError", {
  commandId: CommandId,
  commandType: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Orchestration command ${this.commandType} (${this.commandId}) was rejected before commit.`;
  }
}

export class OrchestratorProjectionError extends Schema.TaggedError<
  OrchestratorProjectionError,
  { readonly brand: unique symbol }
>()("OrchestratorProjectionError", {
  threadId: ThreadId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to load orchestration projection for thread ${this.threadId}.`;
  }
}

export const isOrchestratorProjectionError = Schema.is(OrchestratorProjectionError);

export class OrchestratorDomainEventStreamError extends Schema.TaggedError<
  OrchestratorDomainEventStreamError,
  { readonly brand: unique symbol }
>()("OrchestratorDomainEventStreamError", {
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "Failed while streaming orchestration domain events.";
  }
}

export class OrchestratorProviderAdapterError extends Schema.TaggedError<
  OrchestratorProviderAdapterError,
  { readonly brand: unique symbol }
>()("OrchestratorProviderAdapterError", {
  commandId: CommandId,
  providerInstanceId: ProviderInstanceId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Provider adapter failed while dispatching orchestration command ${this.commandId}.`;
  }
}

export class OrchestratorSubagentThreadReadOnlyError extends Schema.TaggedError<
  OrchestratorSubagentThreadReadOnlyError,
  { readonly brand: unique symbol }
>()("OrchestratorSubagentThreadReadOnlyError", { commandId: CommandId, threadId: ThreadId }) {
  override get message(): string {
    return "This subagent is run by its provider and cannot take messages. Message the parent thread instead.";
  }
}

/** The thread is moving, or has moved, to a linked environment and takes no new turns here. */
export class OrchestratorThreadMovedError extends Schema.TaggedError<
  OrchestratorThreadMovedError,
  { readonly brand: unique symbol }
>()("OrchestratorThreadMovedError", {
  commandId: CommandId,
  threadId: ThreadId,
  label: Schema.String,
  state: Schema.Literals(["departing", "departed"]),
}) {
  override get message(): string {
    return this.state === "departed"
      ? `This thread moved to ${this.label}. Continue it there.`
      : `This thread is moving to ${this.label}.`;
  }
}

export class OrchestratorThreadAboveModeLimitError extends Schema.TaggedError<
  OrchestratorThreadAboveModeLimitError,
  { readonly brand: unique symbol }
>()("OrchestratorThreadAboveModeLimitError", {
  commandId: CommandId,
  threadId: ThreadId,
  mode: Schema.Literals(["runtime", "interaction"]),
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
}) {
  override get message(): string {
    return `Thread ${this.threadId} now runs in ${this.runtimeMode}/${this.interactionMode} mode, above what this caller may change.`;
  }
}

export class OrchestratorProviderSelectionBusyError extends Schema.TaggedError<
  OrchestratorProviderSelectionBusyError,
  { readonly brand: unique symbol }
>()("OrchestratorProviderSelectionBusyError", { commandId: CommandId, threadId: ThreadId }) {
  override get message(): string {
    return `Thread ${this.threadId} has an active turn. Wait for it to finish, then retry the provider selection change.`;
  }
}

export class OrchestratorRuntimeModeAboveCeilingError extends Schema.TaggedError<
  OrchestratorRuntimeModeAboveCeilingError,
  { readonly brand: unique symbol }
>()("OrchestratorRuntimeModeAboveCeilingError", {
  commandId: CommandId,
  threadId: ThreadId,
  refused: Schema.Literals(["mode", "turn"]),
  runtimeMode: RuntimeMode,
  maxRuntimeMode: RuntimeMode,
  organization: Schema.String,
}) {
  override get message(): string {
    const limit = managedRuntimeModeCeilingMessage(this.organization, this.maxRuntimeMode);
    return this.refused === "turn" ? `${limit} Switch this thread's mode to continue.` : limit;
  }
}

export class OrchestratorCommandPreviouslyRejectedError extends Schema.TaggedError<
  OrchestratorCommandPreviouslyRejectedError,
  { readonly brand: unique symbol }
>()("OrchestratorCommandPreviouslyRejectedError", {
  commandId: CommandId,
  commandType: Schema.String,
  detail: Schema.String,
}) {
  override get message(): string {
    return `Command ${this.commandId} was previously rejected: ${this.detail}`;
  }
}

export class OrchestratorCommandIdConflictError extends Schema.TaggedError<
  OrchestratorCommandIdConflictError,
  { readonly brand: unique symbol }
>()("OrchestratorCommandIdConflictError", {
  commandId: CommandId,
  commandType: Schema.String,
  receiptCommandType: Schema.String,
  receiptThreadId: ThreadId,
  commandThreadId: ThreadId,
}) {
  override get message(): string {
    if (this.receiptThreadId === this.commandThreadId) {
      return `Command ${this.commandId} was already handled as ${this.receiptCommandType} and cannot be replayed as ${this.commandType}.`;
    }
    return `Command ${this.commandId} was already handled for thread ${this.receiptThreadId} and cannot be replayed for ${this.commandThreadId}.`;
  }
}

/** An agent's steer into a turn that waits on a live question, which the message never reaches. */
export class OrchestratorSteerBlockedByQuestionError extends Schema.TaggedError<OrchestratorSteerBlockedByQuestionError>()(
  "OrchestratorSteerBlockedByQuestionError",
  { commandId: CommandId, threadId: ThreadId, requestIds: Schema.Array(RuntimeRequestId) },
) {
  override get message(): string {
    return orchestratorMcpQuestionBlocksSend(this.threadId, this.requestIds);
  }
}

export const OrchestratorV2Error = Schema.Union([
  OrchestratorSteerBlockedByQuestionError,
  OrchestratorDispatchError,
  OrchestratorThreadAlreadyExistsError,
  OrchestratorCommandRejectedError,
  OrchestratorProjectionError,
  OrchestratorDomainEventStreamError,
  OrchestratorProviderAdapterError,
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorCommandIdConflictError,
  OrchestratorSubagentThreadReadOnlyError,
  OrchestratorThreadMovedError,
  OrchestratorThreadAboveModeLimitError,
  OrchestratorProviderSelectionBusyError,
  OrchestratorRuntimeModeAboveCeilingError,
]);
export type OrchestratorV2Error = typeof OrchestratorV2Error.Type;

export const mapProviderAdapterError = (
  commandId: CommandId,
  providerInstanceId: ProviderInstanceId,
) =>
  Effect.mapError(
    (cause: unknown) =>
      new OrchestratorProviderAdapterError({ commandId, providerInstanceId, cause }),
  );

export const mapDispatchError =
  (command: Pick<OrchestrationV2ServerCommand, "commandId" | "type">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, OrchestratorDispatchError, R> =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
            cause,
          }),
      ),
    );

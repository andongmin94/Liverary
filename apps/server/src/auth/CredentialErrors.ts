import { DpopFailureReason, EnvironmentAuthCredentialFailureReason } from "@liverary/contracts";
import * as Schema from "effect/Schema";

export const serverAuthInternalErrorContext = {
  cause: Schema.Defect(),
};

export class ServerAuthDpopReplayStateRecordError extends Schema.TaggedError<
  ServerAuthDpopReplayStateRecordError,
  { readonly brand: unique symbol }
>()("ServerAuthDpopReplayStateRecordError", {
  ...serverAuthInternalErrorContext,
}) {
  override get message(): string {
    return "Failed to record DPoP proof replay state.";
  }
}

export class ServerAuthDpopReplayKeyCalculationError extends Schema.TaggedError<
  ServerAuthDpopReplayKeyCalculationError,
  { readonly brand: unique symbol }
>()("ServerAuthDpopReplayKeyCalculationError", {
  ...serverAuthInternalErrorContext,
}) {
  override get message(): string {
    return "Failed to calculate DPoP replay key.";
  }
}

export class ServerAuthInvalidCredentialError extends Schema.TaggedError<
  ServerAuthInvalidCredentialError,
  { readonly brand: unique symbol }
>()("ServerAuthInvalidCredentialError", {
  diagnostic: Schema.optional(Schema.String),
  credentialFailureReason: Schema.optionalKey(EnvironmentAuthCredentialFailureReason),
  dpopFailureReason: Schema.optionalKey(DpopFailureReason),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "Server authentication credential is invalid.";
  }
}

import { ThreadId } from "@liverary/contracts";
import * as Schema from "effect/Schema";

export class ProjectionStoreApplyEventError extends Schema.TaggedError<
  ProjectionStoreApplyEventError,
  { readonly brand: unique symbol }
>()("ProjectionStoreApplyEventError", {
  eventType: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to apply orchestration projection event ${this.eventType}.`;
  }
}

export class ProjectionStoreSetupError extends Schema.TaggedError<
  ProjectionStoreSetupError,
  { readonly brand: unique symbol }
>()("ProjectionStoreSetupError", {
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "Failed to initialize orchestration projection store.";
  }
}

export class ProjectionStoreThreadNotFoundError extends Schema.TaggedError<
  ProjectionStoreThreadNotFoundError,
  { readonly brand: unique symbol }
>()("ProjectionStoreThreadNotFoundError", {
  threadId: ThreadId,
}) {
  override get message(): string {
    return `No orchestration projection exists for thread ${this.threadId}.`;
  }
}

export class ProjectionStoreReadError extends Schema.TaggedError<
  ProjectionStoreReadError,
  { readonly brand: unique symbol }
>()("ProjectionStoreReadError", {
  threadId: ThreadId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to read orchestration projection for thread ${this.threadId}.`;
  }
}

export const ProjectionStoreV2Error = Schema.Union([
  ProjectionStoreSetupError,
  ProjectionStoreApplyEventError,
  ProjectionStoreThreadNotFoundError,
  ProjectionStoreReadError,
]);
export type ProjectionStoreV2Error = typeof ProjectionStoreV2Error.Type;

const isSnapshotReadError = Schema.is(
  Schema.Union([ProjectionStoreReadError, ProjectionStoreThreadNotFoundError]),
);

export const snapshotReadError = (threadId: ThreadId) => (cause: unknown) =>
  isSnapshotReadError(cause) ? cause : new ProjectionStoreReadError({ threadId, cause });

const isProjectionStoreThreadNotFoundError = Schema.is(ProjectionStoreThreadNotFoundError);

export const controlReadError = (threadId: ThreadId) => (cause: unknown) =>
  isProjectionStoreThreadNotFoundError(cause)
    ? cause
    : new ProjectionStoreReadError({ threadId, cause });

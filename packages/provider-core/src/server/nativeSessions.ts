import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

export type NativeSessionState = "active" | "archived" | "deleted";

export interface NativeSessionSummary {
  /** Empty only for a catalog tombstone whose native ID is no longer available. */
  readonly nativeId: string;
  /** Stable desktop/catalog identity when a rewind replaces the native transcript ID. */
  readonly catalogId?: string;
  /** Previous native IDs belonging to the same conversation, for example after a rewind. */
  readonly aliases?: ReadonlyArray<string>;
  readonly cwd: string;
  readonly title: string;
  readonly model?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Provider history revision, when catalog timestamps alone cannot identify an edit. */
  readonly revision?: string;
  readonly state: NativeSessionState;
}

export interface NativeSessionMessage {
  readonly id: string;
  readonly turnId?: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  /** The provider's own record says Liverary ran this turn. */
  readonly fromLiverary?: boolean;
}

export class NativeSessionError extends Schema.TaggedError<NativeSessionError>()(
  "NativeSessionError",
  {
    operation: Schema.String,
    detail: Schema.String,
    notFound: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Native session ${this.operation} failed: ${this.detail}`;
  }
}

export interface NativeSessionAddress {
  readonly nativeId: string;
  readonly cwd: string;
}

/** Operations on the provider's own persistent sessions; never starts a model turn. */
export interface ProviderNativeSessions {
  readonly scope: "global" | "workspace";
  /** This integration uses a separate store from the provider's desktop/IDE application. */
  readonly isolatedStore?: boolean;
  /** False when `read` never reports notFound, so reading a session the catalog omits proves nothing. */
  readonly reportsMissing?: boolean;
  readonly watchPaths?: ReadonlyArray<string>;
  /** The event path is relative to the watched root. */
  readonly isSessionChange?: (event: FileSystem.WatchEvent) => boolean;
  /** Reuse one management connection while refreshing a catalog and its changed histories. */
  readonly withConnection?: <A, E, R>(
    use: (sessions: ProviderNativeSessions) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | NativeSessionError, R>;
  readonly list: (input: { readonly cwd?: string }) => Effect.Effect<
    {
      readonly sessions: ReadonlyArray<NativeSessionSummary>;
      /** Existing transcripts deliberately omitted from the provider's conversation picker. */
      readonly excludedNativeIds?: ReadonlyArray<string>;
      /** True only after every page in this scope was read successfully, including archives.
       * Missing known sessions still require a read that explicitly reports notFound.
       */
      readonly complete: boolean;
      /** What this listing left out although it succeeded, shown as the provider's sync error. */
      readonly warning?: string;
    },
    NativeSessionError
  >;
  readonly read?: (
    input: NativeSessionAddress,
  ) => Effect.Effect<ReadonlyArray<NativeSessionMessage>, NativeSessionError>;
  readonly setArchived?: (
    input: NativeSessionAddress & { readonly archived: boolean },
  ) => Effect.Effect<void, NativeSessionError>;
  /** Whether this store holds the session, for a catalog that leaves sessions out. */
  readonly exists?: (input: NativeSessionAddress) => Effect.Effect<boolean, NativeSessionError>;
  readonly delete?: (input: NativeSessionAddress) => Effect.Effect<void, NativeSessionError>;
  /** A transcript-only deletion does not remove a separate desktop/cloud catalog entry. */
  readonly deletionScope?: "session" | "transcript";
}

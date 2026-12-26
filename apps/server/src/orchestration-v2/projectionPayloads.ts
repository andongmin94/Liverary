import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2TurnItem,
  OrchestrationV2RunAttempt,
} from "@liverary/contracts";
import { isOrchestrationV2WorkActive } from "@liverary/contracts";
import { isStepNodeItem, STEP_NODE_ITEM_TYPES } from "./threadHistoryPaging.ts";
import type * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2CheckpointJson,
  OrchestrationV2CheckpointScopeJson,
  OrchestrationV2ContextHandoffJson,
  OrchestrationV2ContextTransferJson,
  OrchestrationV2ConversationMessageJson,
  OrchestrationV2ExecutionNodeJson,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderSessionJson,
  OrchestrationV2ProviderThreadJson,
  OrchestrationV2ProviderTurnJson,
  OrchestrationV2RunAttemptJson,
  OrchestrationV2RunJson,
  OrchestrationV2RuntimeRequestJson,
  OrchestrationV2SubagentJson,
  OrchestrationV2TurnItemJson,
  type ThreadId,
  RunId,
} from "@liverary/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProjectionStoreReadError } from "./ProjectionStoreErrors.ts";

export const ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION = 2;

export type PayloadRow = {
  readonly payload_json: string;
};

function payloadCodec<S extends Schema.Constraint>(json: S) {
  return {
    encode: Schema.encodeEffect(json),
    decode: Schema.decodeUnknownEffect(json),
  };
}

export const { encode: encodeForkRunIds, decode: decodeForkRunIds } = payloadCodec(
  Schema.fromJsonString(Schema.Array(RunId)),
);

const turnItemJson = Schema.fromJsonString(OrchestrationV2TurnItemJson);
export const { encode: encodeThreadPayload, decode: decodeThreadPayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2AppThreadJson),
);
export const { encode: encodeRunPayload, decode: decodeRunPayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2RunJson),
);
export const { encode: encodeRunAttemptPayload, decode: decodeRunAttemptPayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2RunAttemptJson),
);
export const { encode: encodeNodePayload, decode: decodeNodePayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2ExecutionNodeJson),
);
export const { encode: encodeSubagentPayload, decode: decodeSubagentPayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2SubagentJson),
);
export const { encode: encodeProviderSessionPayload, decode: decodeProviderSessionPayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2ProviderSessionJson));
export const { encode: encodeProviderThreadPayload, decode: decodeProviderThreadPayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2ProviderThreadJson));
export const { encode: encodeProviderTurnPayload, decode: decodeProviderTurnPayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2ProviderTurnJson));
export const { encode: encodeRuntimeRequestPayload, decode: decodeRuntimeRequestPayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2RuntimeRequestJson));
export const { encode: encodeMessagePayload, decode: decodeMessagePayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2ConversationMessageJson),
);
export const { encode: encodePlanPayload, decode: decodePlanJson } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2PlanArtifact),
);
export const { encode: encodeTurnItemPayload, decode: decodeTurnItemPayload } =
  payloadCodec(turnItemJson);
export const { encode: encodeCheckpointScopePayload, decode: decodeCheckpointScopePayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2CheckpointScopeJson));
export const { encode: encodeCheckpointPayload, decode: decodeCheckpointPayload } = payloadCodec(
  Schema.fromJsonString(OrchestrationV2CheckpointJson),
);
export const { encode: encodeContextHandoffPayload, decode: decodeContextHandoffPayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2ContextHandoffJson));
export const { encode: encodeContextTransferPayload, decode: decodeContextTransferPayload } =
  payloadCodec(Schema.fromJsonString(OrchestrationV2ContextTransferJson));

export const decodeTurnItemPayloadSync = Schema.decodeUnknownSync(turnItemJson);
export const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
export const encodeTimelineSources = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Array(Schema.Struct({ threadId: Schema.String, id: Schema.NullOr(Schema.String) })),
  ),
);
export const encodeThreadUpdatedAt = Schema.encodeEffect(
  OrchestrationV2AppThreadJson.fields.updatedAt,
);
export const encodeRestartCancelledBackgroundWork = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJson.fields.restartCancelledBackgroundWork),
);
export const encodeRunOutput = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationV2RunJson.fields.output),
);
// The codec every *Json payload schema uses for timestamps, so index columns match payload_json.
export const encodePayloadTimestamp = Schema.encodeEffect(Schema.DateTimeUtcFromString);

export function parseEncodedPayload(json: string): Record<string, unknown> {
  return JSON.parse(json) as Record<string, unknown>;
}

export function stringField(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  return typeof value === "string" ? value : String(value);
}

export function nullableStringField(
  payload: Record<string, unknown>,
  field: string,
): string | null {
  const value = payload[field];
  if (value === null || value === undefined) {
    return null;
  }
  return typeof value === "string" ? value : String(value);
}

export function booleanInt(value: boolean): 0 | 1 {
  return value ? 1 : 0;
}

export const decodeRows =
  <A, E>(decode: (json: string) => Effect.Effect<A, E>, threadId: ThreadId) =>
  (rows: ReadonlyArray<PayloadRow>): Effect.Effect<Array<A>, ProjectionStoreReadError> =>
    Effect.forEach(rows, (row) => decode(row.payload_json)).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectionStoreReadError({
            threadId,
            cause,
          }),
      ),
    );

export type ThreadPayloadRow = PayloadRow & {
  readonly updated_at: string;
};

export const overlayThreadUpdatedAt = <T extends { readonly updatedAt: DateTime.Utc }>(
  thread: T,
  updatedAtColumn: string,
): T => {
  const updatedAt = Option.getOrElse(DateTime.make(updatedAtColumn), () => thread.updatedAt);
  return DateTime.toEpochMillis(thread.updatedAt) === DateTime.toEpochMillis(updatedAt)
    ? thread
    : { ...thread, updatedAt };
};

export const decodeThreadRow = (row: ThreadPayloadRow) =>
  decodeThreadPayload(row.payload_json).pipe(
    Effect.map((thread) => overlayThreadUpdatedAt(thread, row.updated_at)),
  );

export const withStepNodes = (
  nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
): ReadonlyArray<OrchestrationV2ExecutionNode> => {
  const known = new Set(nodes.map((node) => node.id));
  const latest = new Map<RunId, OrchestrationV2RunAttempt>();
  for (const attempt of attempts) {
    const other = latest.get(attempt.runId);
    if (other === undefined || other.attemptOrdinal < attempt.attemptOrdinal)
      latest.set(attempt.runId, attempt);
  }
  const rebuilt = items.flatMap((item): ReadonlyArray<OrchestrationV2ExecutionNode> => {
    const rootNodeId = item.runId === null ? undefined : latest.get(item.runId)?.rootNodeId;
    if (
      item.nodeId === null ||
      rootNodeId === undefined ||
      known.has(item.nodeId) ||
      !isStepNodeItem(item) ||
      isOrchestrationV2WorkActive(item.status)
    )
      return [];
    known.add(item.nodeId);
    return [
      {
        id: item.nodeId,
        threadId: item.threadId,
        runId: item.runId,
        parentNodeId: rootNodeId,
        rootNodeId,
        kind:
          item.type === "assistant_message" || item.type === "reasoning" ? item.type : "tool_call",
        status: item.status,
        countsForRun: false,
        providerThreadId: item.providerThreadId ?? null,
        providerTurnId: item.providerTurnId,
        nativeItemRef: item.nativeItemRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: item.startedAt,
        completedAt: item.completedAt,
      },
    ];
  });
  return rebuilt.length === 0 ? nodes : [...nodes, ...rebuilt];
};

// Must match orchestration_v2_projection_provider_turns_usage_idx (169_ProviderTurnUsageIndex.ts).
// An index rejects julianday('now'), so that value sorts as NULL.
export const PROVIDER_TURN_USAGE_UPDATED_AT = `(CASE
  WHEN lower(json_extract(payload_json, '$.tokenUsage.updatedAt')) = 'now' THEN NULL
  ELSE julianday(json_extract(payload_json, '$.tokenUsage.updatedAt'))
END)`;

export const stepAttemptId = (sql: SqlClient.SqlClient) => sql`COALESCE((
      SELECT attempt_id FROM orchestration_v2_projection_run_attempts
      WHERE run_id = item.run_id AND root_node_id = COALESCE(node.root_node_id, item.node_id)
      ORDER BY attempt_ordinal DESC LIMIT 1
    ), CASE
      WHEN node.node_id IS NULL AND item.node_id IS NOT NULL
        AND item.type IN ${sql.in(STEP_NODE_ITEM_TYPES)}
      THEN (
        SELECT attempt_id FROM orchestration_v2_projection_run_attempts
        WHERE run_id = item.run_id ORDER BY attempt_ordinal DESC LIMIT 1
      ) END)`;

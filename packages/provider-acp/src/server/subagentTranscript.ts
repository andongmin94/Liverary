import type { MessageId, ProviderThreadId, ThreadId } from "@liverary/contracts/baseSchemas";
import type { ModelSelection } from "@liverary/contracts/modelSelection";
import {
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@liverary/contracts/orchestrationV2";
import type { ProviderDriverKind } from "@liverary/contracts/providerInstance";
import { modelSelectionsEqual } from "@liverary/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import { mcpToolPresentation } from "@liverary/provider-core/server/mcpToolPresentation";
import { extractMcpToolCallIdentity, type AcpToolCallState } from "./runtimeModel.ts";
import { unknownRecord } from "./clientPolicy.ts";
import { stripLiveraryPromptInstructions } from "@liverary/provider-core/server/orchestrationInstructions";
import { makeProviderFailure } from "@liverary/provider-core/server/failure";
import { makeSubagentConversationArtifacts } from "@liverary/provider-core/server/subagentProjection";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import {
  acpMcpToolCallOutput,
  toolStatus,
  completedAtForStatus,
  buildAcpStandardToolTurnItem,
} from "./toolProjection.ts";

export interface AcpToolState {
  readonly tools: Map<string, AcpToolCallState>;
  readonly toolUpdatesSkipped: Map<string, number>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
}
export type AcpSubagentTranscriptReader = (input: {
  readonly sessionId: string;
  readonly nativeTaskId: string;
  readonly childSessionId: string | null;
  readonly launch: { readonly title: string | null; readonly prompt: string };
  readonly siblings: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
    readonly prompt: string;
  }>;
  readonly finalize: boolean;
}) => Effect.Effect<{
  readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
  readonly model?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
}>;
export type AcpSubagentTranscriptEntry = (
  | {
      readonly kind: "reasoning";
      readonly itemId: string;
      readonly text: string;
      readonly status: "running" | "completed";
      readonly title?: string | null | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "tool";
      readonly itemId: string;
      readonly toolCall: AcpToolCallState;
      readonly projectedStatus?: "interrupted" | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "assistant_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "user_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "error";
      readonly itemId: string;
      readonly message: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
) & {
  /** Names the transcript an entry came from when one subagent call runs several children. */
  readonly childKey?: string | undefined;
};
export interface ActiveAcpSubagent {
  task: OrchestrationV2Subagent;
  readonly rootSessionId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  turnItemOrdinal: number;
  providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly parentProviderThreadId: ProviderThreadId;
  childSessionId: string | null;
  /** One swarm launch can share a task across multiple worker sessions. */
  workerIds?: ReadonlyArray<string>;
  wakeTranscript: "pending" | "retry" | undefined;
  assistantText: string;
  readonly assistantMessages: Map<string, string>;
  // Messages whose latest text waits for a delayed flush.
  readonly pendingAssistantMessages: Set<string>;
  readonly childItemOrdinals: Map<string, number>;
  nextChildOrdinal: number;
  terminalStatusProjected: boolean;
  readonly toolState: AcpToolState;
  // ACP has no interrupted tool status; keep forced interruption across late updates.
  readonly interruptedToolIds: Set<string>;
  readonly toolSessionIds: Map<string, string>;
  readonly transcriptEntryFingerprints: Map<string, string>;
  readonly transcriptStartedAt: Map<string, DateTime.Utc>;
  readonly transcriptOpenEntries: Map<string, AcpSubagentTranscriptEntry>;
  readonly lastTranscriptEntryKinds: Map<string, AcpSubagentTranscriptEntry["kind"]>;
  readonly transcriptExecutionEntryIds: Set<string>;
  readonly transcriptDrainPermit: Semaphore.Semaphore;
  /** Set while the transcript follower runs. */
  transcriptFollowerStop: Deferred.Deferred<void> | undefined;
  /** Set while the trailing drain runs. */
  transcriptTrailingDrainStop: Deferred.Deferred<void> | undefined;
  lifecycleEpoch: number;
}
function acpSubagentTranscriptEntryFingerprint(entry: AcpSubagentTranscriptEntry): string {
  switch (entry.kind) {
    case "reasoning":
      return JSON.stringify([entry.kind, entry.status, entry.title ?? null, entry.text]);
    case "assistant_message":
    case "user_message":
      return JSON.stringify([entry.kind, entry.text]);
    case "error":
      return JSON.stringify([entry.kind, entry.message]);
    case "tool":
      return JSON.stringify([
        entry.kind,
        entry.projectedStatus ?? null,
        entry.toolCall.status ?? null,
        entry.toolCall.kind ?? null,
        entry.toolCall.title ?? null,
        entry.toolCall.command ?? null,
        entry.toolCall.data,
      ]);
  }
}
export const resolveSubagentChildOrdinal = (subagent: ActiveAcpSubagent, nativeItemId: string) => {
  const existing = subagent.childItemOrdinals.get(nativeItemId);
  if (existing !== undefined) return existing;
  const ordinal = subagent.nextChildOrdinal++;
  subagent.childItemOrdinals.set(nativeItemId, ordinal);
  return ordinal;
};

export function makeSubagentTranscriptDrain({
  driver,
  readTranscript,
  subagentSiblings,
  emitProviderEvent,
  providerMessageId,
  providerTurnItemId,
  isSearchedFile,
}: {
  readonly driver: ProviderDriverKind;
  readonly readTranscript: AcpSubagentTranscriptReader | undefined;
  readonly subagentSiblings: (
    subagent: ActiveAcpSubagent,
  ) => Effect.Effect<Parameters<AcpSubagentTranscriptReader>[0]["siblings"]>;
  readonly emitProviderEvent: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>;
  readonly providerMessageId: (nativeItemId: string) => MessageId;
  readonly providerTurnItemId: (nativeItemId: string) => OrchestrationV2TurnItem["id"];
  readonly isSearchedFile: (toolCall: AcpToolCallState) => Effect.Effect<boolean>;
}) {
  // One drain can replay the full history. Avoid a span for each unchanged entry.
  const projectSubagentTranscriptEntry = Effect.fnUntraced(function* (
    subagent: ActiveAcpSubagent,
    entry: AcpSubagentTranscriptEntry,
  ) {
    const fingerprint = acpSubagentTranscriptEntryFingerprint(entry);
    if (subagent.transcriptEntryFingerprints.get(entry.itemId) === fingerprint) {
      return false;
    }
    subagent.transcriptEntryFingerprints.set(entry.itemId, fingerprint);
    const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
    const nativeItemId = `${subagent.rootSessionId}:${nativeTaskId}:transcript:${entry.itemId}`;
    const now = yield* DateTime.now;
    const startedAt = subagent.transcriptStartedAt.get(entry.itemId) ?? entry.createdAt ?? now;
    subagent.transcriptStartedAt.set(entry.itemId, startedAt);
    const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
    const nativeItemRef = {
      driver,
      nativeId: nativeItemId,
      strength: "strong" as const,
    };

    switch (entry.kind) {
      case "reasoning": {
        if (entry.status === "running") {
          subagent.transcriptOpenEntries.set(entry.itemId, entry);
        } else {
          subagent.transcriptOpenEntries.delete(entry.itemId);
        }
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            runId: null,
            nodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: entry.status,
            title: entry.title ?? "Thinking",
            startedAt,
            completedAt: entry.status === "completed" ? now : null,
            updatedAt: now,
            type: "reasoning",
            text: entry.text,
            streaming: entry.status === "running",
          },
        });
        return true;
      }
      case "user_message":
      case "assistant_message": {
        const assistant = entry.kind === "assistant_message";
        const artifacts = makeSubagentConversationArtifacts({
          ...(assistant ? {} : { senderThreadId: subagent.task.threadId }),
          messageId: providerMessageId(nativeItemId),
          turnItemId: providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          rootNodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
          role: assistant ? "assistant" : "user",
          text: assistant ? entry.text : stripLiveraryPromptInstructions(entry.text),
          ordinal,
          now: entry.createdAt ?? now,
        });
        if (assistant) {
          subagent.assistantMessages.set(nativeItemId, entry.text);
          subagent.assistantText = entry.text;
        }
        yield* emitProviderEvent({
          type: "message.updated",
          driver,
          message: artifacts.message,
        });
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: artifacts.turnItem,
        });
        return true;
      }

      case "error": {
        yield* emitProviderEvent({
          type: "turn_item.updated",
          driver,
          turnItem: {
            id: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            runId: null,
            nodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "failed",
            title: null,
            startedAt,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: makeProviderFailure({
              class: "provider_error",
              message: entry.message,
            }),
          },
        });
        return true;
      }
      case "tool": {
        const toolCall = entry.toolCall;
        const status = entry.projectedStatus ?? toolStatus(toolCall.status);
        if (status === "running" || status === "pending" || status === "waiting") {
          subagent.transcriptOpenEntries.set(entry.itemId, entry);
        } else {
          subagent.transcriptOpenEntries.delete(entry.itemId);
        }
        const completedAt = completedAtForStatus(status, now);
        const title = toolCall.title ?? null;
        const base = {
          id: providerTurnItemId(nativeItemId),
          threadId: subagent.childThreadId,
          runId: null,
          nodeId: subagent.childRootNodeId,
          providerThreadId: subagent.task.providerThreadId,
          providerTurnId: null,
          nativeItemRef,
          parentItemId: null,
          ordinal,
          status,
          title,
          startedAt,
          completedAt,
          updatedAt: now,
        } as const;
        const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
        const rawInputRecord = unknownRecord(toolCall.data.rawInput);
        const rawOutputRecord = unknownRecord(rawOutput);
        const mcpIdentity = extractMcpToolCallIdentity(toolCall);
        const turnItem: OrchestrationV2TurnItem =
          mcpIdentity !== undefined
            ? {
                ...base,
                ...mcpToolPresentation({
                  serverName: mcpIdentity.server,
                  toolName: mcpIdentity.tool,
                  source: unknownRecord(
                    (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                  )?.source,
                }),
                type: "dynamic_tool",
                toolName: `${mcpIdentity.server}.${mcpIdentity.tool}`,
                input:
                  mcpIdentity.input ??
                  unknownRecord(rawInputRecord?.arguments) ??
                  rawInputRecord ??
                  {},
                ...(rawOutput === undefined ? {} : { output: acpMcpToolCallOutput(rawOutput) }),
              }
            : buildAcpStandardToolTurnItem({
                base,
                toolCall,
                searchedFile: yield* isSearchedFile(toolCall),
              });
        yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
        return true;
      }
    }
  });
  return Effect.fn("AcpSubagentTranscript.drain")(function* (
    subagent: ActiveAcpSubagent,
    finalize: boolean,
    stop?: Deferred.Deferred<void>,
  ) {
    if (readTranscript === undefined) return false;
    return yield* subagent.transcriptDrainPermit.withPermit(
      Effect.gen(function* () {
        if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
        const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
        const siblings = yield* subagentSiblings(subagent);
        const { entries, model, modelSelection } = yield* readTranscript({
          sessionId: subagent.rootSessionId,
          nativeTaskId,
          childSessionId: subagent.childSessionId,
          launch: { title: subagent.task.title, prompt: subagent.task.prompt },
          siblings,
          finalize,
        }).pipe(
          Effect.catchCause(() =>
            Effect.succeed({ entries: [], model: undefined, modelSelection: undefined }),
          ),
        );
        if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
        const previous = subagent.task.modelSelection;
        const selectionChanged =
          previous && modelSelection
            ? !modelSelectionsEqual(previous, modelSelection)
            : previous !== modelSelection;
        if (model !== undefined && (model !== subagent.task.model || selectionChanged)) {
          subagent.task = {
            ...subagent.task,
            model,
            modelSelection,
            updatedAt: yield* DateTime.now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
        }
        const previousReply = subagent.assistantText;
        let changed = false;
        const seenIds = new Set<string>();
        for (const entry of entries) {
          if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
          seenIds.add(entry.itemId);
          if (yield* projectSubagentTranscriptEntry(subagent, entry)) {
            changed = true;
            subagent.transcriptExecutionEntryIds.add(entry.itemId);
          }
          if (subagent.transcriptExecutionEntryIds.has(entry.itemId)) {
            subagent.lastTranscriptEntryKinds.set(entry.childKey ?? "", entry.kind);
          }
        }
        if (finalize && subagent.transcriptOpenEntries.size > 0) {
          // Settle open entries that scrolled out of the transcript tail cap before finishing.
          for (const [itemId, openEntry] of subagent.transcriptOpenEntries) {
            if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
            if (seenIds.has(itemId)) continue;
            const settled: AcpSubagentTranscriptEntry =
              openEntry.kind === "reasoning"
                ? { ...openEntry, status: "completed" }
                : openEntry.kind === "tool"
                  ? {
                      ...openEntry,
                      toolCall: { ...openEntry.toolCall, status: "failed" },
                      projectedStatus: "interrupted",
                    }
                  : openEntry;
            if (yield* projectSubagentTranscriptEntry(subagent, settled)) {
              changed = true;
            }
            subagent.transcriptOpenEntries.delete(itemId);
          }
        }
        if (
          subagent.wakeTranscript === "retry" &&
          subagent.assistantText !== previousReply &&
          subagent.assistantText.length > 0
        ) {
          subagent.task = {
            ...subagent.task,
            result: subagent.assistantText,
            updatedAt: yield* DateTime.now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
            sessionScoped: true,
          });
          subagent.wakeTranscript = undefined;
        }
        return changed;
      }),
    );
  });
}

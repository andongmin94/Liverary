import type { SDKTaskStartedMessage } from "@anthropic-ai/claude-agent-sdk";
import type { WebSearchOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import type {
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderTurn,
  OrchestrationV2TurnItem,
  OrchestrationV2WebSearchResult,
  ProviderRequestKind,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@liverary/contracts";
import type * as IdAllocator from "@liverary/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import { mcpToolPresentation } from "@liverary/provider-core/server/mcpToolPresentation";
import {
  commandDescription,
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@liverary/shared/toolActivity";
import { viewedImagePreviewPath } from "@liverary/shared/mediaPreview";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import { tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";
import { CLAUDE_PROVIDER } from "./ClaudeAdapterSupport.ts";
import {
  type ClaudeNativeToolOutput,
  NO_CLAUDE_NATIVE_TOOL_OUTPUT,
  claudeCommandOutputText,
  claudeFileOperation,
  claudeWebFetchOutputText,
  claudeFileChangeText,
  claudeNativeToolOutputText,
  claudeNativeToolOutputValue,
  jsonStringifyForTool,
} from "./claudeToolResults.ts";

type ClaudeToolItemType = Extract<
  OrchestrationV2TurnItem["type"],
  "command_execution" | "file_change" | "dynamic_tool" | "web_search"
>;

interface ClaudeToolClassification {
  readonly normalizedName: string;
  readonly itemType: ClaudeToolItemType;
  readonly requestKind: ProviderRequestKind;
}

function normalizedClaudeToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
}

const CLAUDE_KNOWN_TOOL_CLASSIFICATIONS: Record<
  string,
  {
    readonly itemType: ClaudeToolItemType;
    readonly requestKind: ProviderRequestKind;
  }
> = {
  agent: { itemType: "dynamic_tool", requestKind: "command" },
  bash: { itemType: "command_execution", requestKind: "command" },
  edit: { itemType: "file_change", requestKind: "file-change" },
  glob: { itemType: "dynamic_tool", requestKind: "file-read" },
  grep: { itemType: "dynamic_tool", requestKind: "file-read" },
  ls: { itemType: "dynamic_tool", requestKind: "file-read" },
  monitor: { itemType: "dynamic_tool", requestKind: "command" },
  multiedit: { itemType: "file_change", requestKind: "file-change" },
  notebookedit: { itemType: "file_change", requestKind: "file-change" },
  powershell: { itemType: "command_execution", requestKind: "command" },
  read: { itemType: "dynamic_tool", requestKind: "file-read" },
  sendmessage: { itemType: "dynamic_tool", requestKind: "command" },
  task: { itemType: "dynamic_tool", requestKind: "command" },
  taskstop: { itemType: "dynamic_tool", requestKind: "command" },
  todowrite: { itemType: "dynamic_tool", requestKind: "command" },
  toolsearch: { itemType: "dynamic_tool", requestKind: "command" },
  webfetch: { itemType: "web_search", requestKind: "command" },
  websearch: { itemType: "web_search", requestKind: "command" },
  write: { itemType: "file_change", requestKind: "file-change" },
};

function classifyClaudeNativeTool(toolName: string): ClaudeToolClassification {
  const normalizedName = normalizedClaudeToolName(toolName);
  const known = CLAUDE_KNOWN_TOOL_CLASSIFICATIONS[normalizedName];
  return known === undefined
    ? {
        normalizedName,
        itemType: "dynamic_tool",
        requestKind: "command",
      }
    : {
        normalizedName,
        ...known,
      };
}

export function providerRequestKindFromClaudeTool(toolName: string): ProviderRequestKind {
  return classifyClaudeNativeTool(toolName).requestKind;
}

function isClaudeWebSearchOutput(output: unknown): output is WebSearchOutput {
  return (
    typeof output === "object" &&
    output !== null &&
    typeof Reflect.get(output, "query") === "string" &&
    Array.isArray(Reflect.get(output, "results")) &&
    typeof Reflect.get(output, "durationSeconds") === "number"
  );
}

const ClaudeNativeToolInputRecord = Schema.Record(Schema.String, Schema.Unknown);
type ClaudeNativeToolInputRecord = typeof ClaudeNativeToolInputRecord.Type;
const isClaudeNativeToolInputRecord = Schema.is(ClaudeNativeToolInputRecord);

export type ClaudeNativeToolInput =
  | {
      readonly type: "record";
      readonly value: ClaudeNativeToolInputRecord;
    }
  | {
      readonly type: "non_record";
      readonly value: unknown;
    };

export const EMPTY_CLAUDE_NATIVE_TOOL_INPUT = {
  type: "record",
  value: {},
} satisfies ClaudeNativeToolInput;

export function claudeNativeToolInputFromUnknown(input: unknown): ClaudeNativeToolInput {
  return isClaudeNativeToolInputRecord(input)
    ? { type: "record", value: input }
    : { type: "non_record", value: input };
}

export function claudeNativeToolInputFromRecord(
  input: Record<string, unknown>,
): ClaudeNativeToolInput {
  return { type: "record", value: input };
}

export function inputRecordValue(input: ClaudeNativeToolInput, key: string): unknown {
  return input.type === "record" ? input.value[key] : undefined;
}

export function firstStringInputField(
  input: ClaudeNativeToolInput,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = inputRecordValue(input, key);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

const isClaudeCommandResult = Schema.is(
  Schema.Struct({
    stdout: Schema.String,
    persistedOutputSize: Schema.optional(Schema.Int),
    persistedOutputPath: Schema.optional(Schema.String),
  }),
);
function claudeSavedOutput(output: ClaudeNativeToolOutput) {
  if (output.type !== "structured_tool_use_result" || !isClaudeCommandResult(output.value)) {
    return {};
  }
  const { stdout, persistedOutputSize: size, persistedOutputPath: path } = output.value;
  if (size !== undefined && size <= Buffer.byteLength(stdout)) return {};
  if (path?.trim()) return { savedOutputPath: path };
  return size !== undefined ? { savedOutputPath: null } : {};
}
const CLAUDE_COMMAND_EXIT_CODE = /^(?:Error: )?Exit code (\d{1,9})(?:\n|$)/;
function claudeCommandExitCode(outputText: string): number | undefined {
  const match = CLAUDE_COMMAND_EXIT_CODE.exec(outputText);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}
function commandInputFromClaudeTool(
  toolName: string,
  input: ClaudeNativeToolInput,
  status?: OrchestrationV2TurnItem["status"],
): string {
  return (
    firstStringInputField(input, ["command", "cmd", "script"]) ??
    (status === "running" && input.type === "record" && Object.keys(input.value).length === 0
      ? ""
      : `${toolName}: ${jsonStringifyForTool(input.value)}`)
  );
}

function fileNameFromClaudeTool(
  toolName: string,
  input: ClaudeNativeToolInput,
  status?: OrchestrationV2TurnItem["status"],
): string {
  return (
    firstStringInputField(input, ["file_path", "notebook_path", "path", "filename", "fileName"]) ??
    (status === "running" && input.type === "record" && Object.keys(input.value).length === 0
      ? "file"
      : `${toolName} result`)
  );
}

const WEB_FETCH_SNIPPET_MAX_CHARS = 8_000;

// A code-unit slice can split a surrogate pair; drop the lone high half it leaves.
export function withoutTrailingHighSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

export function summarizeClaudeToolRequest(toolName: string, input: ClaudeNativeToolInput): string {
  const command = firstStringInputField(input, ["command", "cmd", "script"]);
  if (command !== undefined) {
    return `${toolName}: ${withoutTrailingHighSurrogate(command.slice(0, 400))}`;
  }
  const path = firstStringInputField(input, ["file_path", "path", "filename", "fileName"]);
  if (path !== undefined) {
    return `${toolName}: ${withoutTrailingHighSurrogate(path.slice(0, 400))}`;
  }
  const serialized = jsonStringifyForTool(input.value);
  return serialized.length <= 400
    ? `${toolName}: ${serialized}`
    : `${toolName}: ${withoutTrailingHighSurrogate(serialized.slice(0, 397))}...`;
}

export const claudeMcpPresentationName = (toolName: string) =>
  toolName.replace(/^mcp__claude_ai_/u, "mcp__");
export type ClaudeToolPresentation = ReturnType<typeof mcpToolPresentation>;
export interface ClaudeToolCallStart {
  readonly streamed?: boolean | undefined;
  readonly nativeItemId: string;
  readonly toolName: string;
  readonly toolInput: ClaudeNativeToolInput;
  readonly presentation: ClaudeToolPresentation | undefined;
  readonly startedAt: DateTime.Utc;
}
interface ToolCallTarget {
  readonly threadId: ThreadId;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly ordinal: number;
  readonly runId: RunId | null;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"] | null;
}
export interface ActiveClaudeToolCall extends ToolCallTarget {
  readonly streamed?: boolean | undefined;
  backgrounded?: boolean;
  readonly nativeItemId: string;
  readonly toolName: string;
  readonly input: ClaudeNativeToolInput;
  readonly classification: ClaudeToolClassification;
  readonly startedAt: DateTime.Utc;
  readonly presentation: ClaudeToolPresentation | undefined;
}

type ToolStatus = Extract<
  OrchestrationV2TurnItem["status"],
  "running" | "completed" | "failed" | "interrupted" | "cancelled"
>;

function toolTitle(call: ActiveClaudeToolCall) {
  const name = call.classification.normalizedName;
  const readPath = ["read", "read file"].includes(name)
    ? firstStringInputField(call.input, ["file_path", "path"])
    : undefined;
  const searchTitle = ["grep", "glob", "ls"].includes(name)
    ? formatSearchToolLabel({ input: call.input.type === "record" ? call.input.value : undefined })
    : undefined;
  return {
    readPath,
    title:
      readPath !== undefined
        ? formatReadToolLabel(readPath)
        : (searchTitle ??
          dynamicToolTitle(call.toolName, call.input.value) ??
          call.presentation?.title ??
          mcpToolPresentation({ toolName: claudeMcpPresentationName(call.toolName) }).title ??
          null),
  };
}

function webSearchData(
  input: ClaudeNativeToolInput,
  output: ClaudeNativeToolOutput,
  isFetch: boolean,
  failed: boolean,
) {
  const value = claudeNativeToolOutputValue(output);
  const search = isClaudeWebSearchOutput(value) ? value : undefined;
  const pattern = firstStringInputField(input, ["query", "url", "pattern"]) ?? search?.query;
  const patterns =
    pattern === undefined || pattern.trim().length === 0 ? {} : { patterns: [pattern] };
  const results: OrchestrationV2WebSearchResult[] =
    search?.results.flatMap((result) =>
      typeof result === "string" ? [] : result.content.map(({ title, url }) => ({ title, url })),
    ) ?? [];
  if (results.length === 0 && (isFetch || failed)) {
    const text = isFetch ? claudeWebFetchOutputText(output) : claudeNativeToolOutputText(output);
    if (text.trim().length > 0) {
      const url = firstStringInputField(input, ["url"]);
      results.push({
        ...(url === undefined ? {} : { url }),
        snippet: withoutTrailingHighSurrogate(text.slice(0, WEB_FETCH_SNIPPET_MAX_CHARS)),
      });
    }
  }
  return { ...patterns, ...(results.length === 0 ? {} : { results }) };
}

export function makeClaudeToolCalls(
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  emitProviderEvent: (event: ProviderAdapter.ProviderAdapterEvent) => Effect.Effect<void>,
  sessionScope: Scope.Scope,
) {
  const taskOutputTails = new Map<
    string,
    { readonly fiber: Fiber.Fiber<void>; readonly stop: Deferred.Deferred<void> }
  >();

  // A running command must drain its last output before either terminal event is published.
  const publish = Effect.fnUntraced(function* (
    call: ActiveClaudeToolCall,
    status: ToolStatus,
    updatedAt: DateTime.Utc,
    output: ClaudeNativeToolOutput = NO_CLAUDE_NATIVE_TOOL_OUTPUT,
    toolNonExecutionKind?: string,
  ) {
    if (status !== "running") {
      const tail = taskOutputTails.get(call.nativeItemId);
      if (tail !== undefined) {
        taskOutputTails.delete(call.nativeItemId);
        yield* Deferred.succeed(tail.stop, undefined);
        yield* Fiber.await(tail.fiber);
      }
    }
    const nativeItem = { driver: CLAUDE_PROVIDER, nativeItemId: call.nativeItemId };
    const nodeId = idAllocator.derive.nodeFromProviderItem(nativeItem);
    const common = {
      threadId: call.threadId,
      runId: call.runId,
      providerThreadId: call.providerThreadId,
      providerTurnId: call.providerTurnId,
      nativeItemRef: {
        driver: CLAUDE_PROVIDER,
        nativeId: call.nativeItemId,
        strength: "strong" as const,
      },
      status,
      startedAt: call.startedAt,
      completedAt: status === "running" ? null : updatedAt,
    };
    const node: OrchestrationV2ExecutionNode = {
      ...common,
      id: nodeId,
      parentNodeId: call.rootNodeId,
      rootNodeId: call.rootNodeId,
      kind: "tool_call",
      countsForRun: false,
      runtimeRequestId: null,
      checkpointScopeId: null,
    };
    const { title, readPath } = toolTitle(call);
    const itemBase = {
      ...common,
      id: idAllocator.derive.turnItemFromProviderItem(nativeItem),
      nodeId,
      parentItemId: null,
      ordinal: call.ordinal,
      title,
      updatedAt,
      ...(toolNonExecutionKind === undefined ? {} : { toolNonExecutionKind }),
    };
    let turnItem: OrchestrationV2TurnItem;
    switch (call.classification.itemType) {
      case "command_execution": {
        const text = claudeCommandOutputText(output);
        const exitCode = status === "failed" ? claudeCommandExitCode(text) : undefined;
        turnItem = {
          ...itemBase,
          type: "command_execution",
          input: commandInputFromClaudeTool(call.toolName, call.input, status),
          ...claudeSavedOutput(output),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(text.length === 0 ? {} : { output: text }),
          ...commandDescription(call.input.value),
        };
        break;
      }
      case "file_change": {
        const diff = claudeFileChangeText(output);
        turnItem = {
          ...itemBase,
          type: "file_change",
          fileName: fileNameFromClaudeTool(call.toolName, call.input, status),
          operation: claudeFileOperation(call.classification.normalizedName, output),
          ...(diff.length === 0 ? {} : { diffStr: diff }),
        };
        break;
      }
      case "web_search":
        turnItem = {
          ...itemBase,
          type: "web_search",
          ...webSearchData(
            call.input,
            output,
            call.classification.normalizedName === "webfetch",
            status === "failed",
          ),
        };
        break;
      case "dynamic_tool": {
        const viewedImagePath = viewedImagePreviewPath(readPath);
        const value = claudeNativeToolOutputValue(output);
        const { toolIcon, toolSource } =
          call.presentation ??
          mcpToolPresentation({ toolName: claudeMcpPresentationName(call.toolName) });
        turnItem = {
          ...itemBase,
          type: "dynamic_tool",
          toolName: call.toolName,
          ...(toolIcon === undefined ? {} : { toolIcon }),
          ...(toolSource === undefined ? {} : { toolSource }),
          ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
          input: call.input.value,
          ...(value === undefined ? {} : { output: value }),
        };
        break;
      }
    }
    yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
    yield* emitProviderEvent({ type: "turn_item.updated", driver: CLAUDE_PROVIDER, turnItem });
  });

  type Registry = Map<string, ActiveClaudeToolCall>;
  const start = Effect.fnUntraced(function* (
    registry: Registry,
    source: ClaudeToolCallStart,
    target: ToolCallTarget,
  ) {
    const { toolInput, ...rest } = source;
    const call: ActiveClaudeToolCall = {
      ...target,
      ...rest,
      input: toolInput,
      classification: classifyClaudeNativeTool(source.toolName),
    };
    registry.set(call.nativeItemId, call);
    yield* publish(call, "running", call.startedAt);
    return call;
  });

  // Permission callbacks can start calls before assistant frames provide display names and icons.
  const present = Effect.fnUntraced(function* (
    registry: Registry,
    existing: ActiveClaudeToolCall,
    input: Pick<ClaudeToolCallStart, "toolInput" | "streamed"> & {
      readonly presentation?: ClaudeToolPresentation | undefined;
    },
  ) {
    const incomingPresentation =
      input.presentation !== undefined && Object.keys(input.presentation).length > 0
        ? input.presentation
        : undefined;
    const nextPresentation = existing.presentation ?? incomingPresentation;
    const addsPresentation =
      incomingPresentation !== undefined && existing.presentation === undefined;
    if (!existing.streamed && !addsPresentation) {
      return existing;
    }
    const presented: ActiveClaudeToolCall = {
      ...existing,
      input: input.toolInput,
      ...(nextPresentation === undefined ? {} : { presentation: nextPresentation }),
      streamed: input.streamed === true && existing.streamed === true,
    };
    registry.set(presented.nativeItemId, presented);
    if (
      !addsPresentation &&
      presented.classification.itemType === "file_change" &&
      fileNameFromClaudeTool(existing.toolName, existing.input, "running") ===
        fileNameFromClaudeTool(presented.toolName, presented.input, "running")
    ) {
      return presented;
    }
    const updatedAt = yield* DateTime.now;
    yield* publish(presented, "running", updatedAt);
    return presented;
  });
  const streamOutput = Effect.fnUntraced(function* (
    call: ActiveClaudeToolCall | undefined,
    message: SDKTaskStartedMessage,
    root: string | undefined,
  ) {
    if (
      root === undefined ||
      message.task_type !== "local_bash" ||
      // Older Claude Code builds omit the flag on foreground calls.
      message.is_backgrounded === true ||
      call?.classification.itemType !== "command_execution" ||
      taskOutputTails.has(call.nativeItemId)
    )
      return;
    const itemId = idAllocator.derive.turnItemFromProviderItem({
      driver: CLAUDE_PROVIDER,
      nativeItemId: call.nativeItemId,
    });
    const stop = yield* Deferred.make<void>();
    const fiber = yield* tailClaudeTaskOutput({
      root,
      sessionId: message.session_id,
      taskId: message.task_id,
      stop,
      onChunk: (chunk) =>
        emitProviderEvent({
          type: "command_output.delta",
          driver: CLAUDE_PROVIDER,
          threadId: call.threadId,
          itemId,
          chunk,
        }),
    }).pipe(Effect.forkIn(sessionScope));
    taskOutputTails.set(call.nativeItemId, { fiber, stop });
  });

  const settle = Effect.fnUntraced(function* (
    registry: Registry,
    call: ActiveClaudeToolCall,
    result: {
      readonly output: ClaudeNativeToolOutput;
      readonly completedAt: DateTime.Utc;
      readonly failed: boolean;
      readonly stopped: boolean;
      readonly nonExecutionKind: string | undefined;
    },
  ) {
    const { nonExecutionKind, failed, stopped, completedAt, output } = result;
    const status =
      nonExecutionKind === "cancelled" || nonExecutionKind === "interrupted"
        ? nonExecutionKind
        : failed
          ? stopped
            ? "interrupted"
            : "failed"
          : "completed";
    yield* publish(call, status, completedAt, output, nonExecutionKind);
    registry.delete(call.nativeItemId);
  });

  const end = Effect.fnUntraced(function* (input: {
    readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
    readonly status: "interrupted" | "failed" | "cancelled";
    readonly completedAt: DateTime.Utc;
  }) {
    for (const call of input.toolCalls) yield* publish(call, input.status, input.completedAt);
  });

  return { start, present, streamOutput, settle, end };
}

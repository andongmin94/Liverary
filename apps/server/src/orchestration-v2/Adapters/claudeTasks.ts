import {
  TrimmedNonEmptyString,
  type OrchestrationV2PlanStep,
  type ThreadId,
} from "@liverary/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { field, text } from "../unknownField.ts";

export function claudeTaskListId(environment: NodeJS.ProcessEnv, threadId: ThreadId): string {
  return environment.CLAUDE_CODE_TASK_LIST_ID?.trim() || threadId;
}

export type ClaudeTaskList = ReadonlyMap<string, Omit<OrchestrationV2PlanStep, "id">>;

export function claudeTodoSteps(todos: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((todo, index) => {
    const content = text(field(todo, "content"));
    return content === undefined
      ? []
      : [
          {
            id: `todo-${index}`,
            text: content,
            status: claudeTaskStatus(field(todo, "status")) ?? "pending",
          },
        ];
  });
}

function claudeTaskStatus(value: unknown): OrchestrationV2PlanStep["status"] | undefined {
  switch (value) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

function applyClaudeTaskTool(
  tasks: ClaudeTaskList,
  toolName: string,
  input: unknown,
  result: unknown,
): ClaudeTaskList | undefined {
  if (toolName === "TaskList") {
    const listed = field(result, "tasks");
    if (!Array.isArray(listed)) return undefined;
    const next = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    for (const task of listed) {
      const id = text(field(task, "id"));
      const subject = text(field(task, "subject"));
      const status = claudeTaskStatus(field(task, "status"));
      if (id !== undefined && subject !== undefined && status !== undefined) {
        next.set(id, { text: subject, status });
      }
    }
    return next.size === 0 && tasks.size === 0 ? undefined : next;
  }
  if (toolName === "TaskCreate") {
    const created = field(result, "task");
    const fromText = claudeCreatedTaskFromText(result);
    const id = text(field(created, "id")) ?? fromText?.id;
    const subject =
      text(field(created, "subject")) ?? fromText?.subject ?? text(field(input, "subject"));
    if (id === undefined || subject === undefined) return undefined;
    return new Map(tasks).set(id, { text: subject, status: "pending" });
  }
  if (
    toolName !== "TaskUpdate" ||
    field(result, "success") === false ||
    (typeof result === "string" && !result.startsWith("Updated task #"))
  ) {
    return undefined;
  }
  const id = text(field(input, "taskId")) ?? text(field(result, "taskId"));
  const task = id === undefined ? undefined : tasks.get(id);
  if (id === undefined || task === undefined) return undefined;
  const nativeStatus = field(input, "status");
  if (nativeStatus === "deleted") {
    const next = new Map(tasks);
    next.delete(id);
    return next;
  }
  const subject = text(field(input, "subject")) ?? task.text;
  const status = claudeTaskStatus(nativeStatus) ?? task.status;
  if (subject === task.text && status === task.status) return undefined;
  return new Map(tasks).set(id, { text: subject, status });
}

// Subagent results carry no structured `tool_use_result`, only the text
// "Task #3 created successfully: <subject>".
function claudeCreatedTaskFromText(
  result: unknown,
): { readonly id: string; readonly subject: string } | undefined {
  const match =
    typeof result === "string" ? /^Task #(\S+) created successfully: (.+)$/s.exec(result) : null;
  return match === null ? undefined : { id: match[1]!, subject: match[2]!.trim() };
}
export const CLAUDE_TASK_TOOL_NAMES = new Set(["TaskCreate", "TaskUpdate", "TaskList"]);
// A forked skill's or stopped agent's notification summary only repeats its title.
export function claudeNotificationResult(
  summary: string | undefined,
  title: string | null | undefined,
): string | undefined {
  return summary === title ? undefined : summary;
}

// A background fork's Skill result only acknowledges the launch; its notification settles it.
export const decodeClaudeForkedSkillResult = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literal("forked"),
    background: Schema.optional(Schema.Literal(false)),
    agentId: Schema.String,
    result: Schema.String,
  }),
);
const decodeClaudeTaskFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      subject: TrimmedNonEmptyString,
      status: Schema.Literals(["pending", "in_progress", "completed"]),
      metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

// The caller owns the disk read or session migration span.
const claudeTaskListDirectory = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
  listId: string,
) {
  const path = yield* Path.Path;
  const configDirOverride = environment.CLAUDE_CONFIG_DIR?.trim();
  const configDir = configDirOverride
    ? path.resolve(cwd ?? ".", configDirOverride)
    : yield* resolveClaudeHomePath({ homePath: "" });
  return path.join(configDir, "tasks", listId.replace(/[^a-zA-Z0-9_-]/g, "-"));
});

// Sessions started before Liverary set CLAUDE_CODE_TASK_LIST_ID keep their tasks under the session id.
export const adoptClaudeSessionTaskList = Effect.fn("ClaudeAdapter.adoptSessionTaskList")(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly threadId: ThreadId;
    readonly resumedSessionId: string;
  }) {
    if (input.environment.CLAUDE_CODE_TASK_LIST_ID?.trim()) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const target = yield* claudeTaskListDirectory(input.environment, input.cwd, input.threadId);
    if (yield* fileSystem.exists(target)) return;
    const source = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      input.resumedSessionId,
    );
    if (!(yield* fileSystem.exists(source))) return;
    yield* fileSystem.copy(source, target);
  },
  (effect) => Effect.ignore(effect),
);

const readClaudeTaskList = Effect.fn("ClaudeAdapter.readTaskList")(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly threadId: ThreadId;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      claudeTaskListId(input.environment, input.threadId),
    );
    const tasks = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    const names = (yield* fileSystem.readDirectory(directory))
      .filter((name) => /^\d+\.json$/.test(name))
      .toSorted((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
    for (const name of names) {
      const contents = yield* fileSystem
        .readFileString(path.join(directory, name))
        .pipe(Effect.orElseSucceed(() => ""));
      const task = Option.getOrUndefined(decodeClaudeTaskFile(contents));
      if (task === undefined || task.metadata?._internal) continue;
      tasks.set(task.id, {
        text: task.subject,
        status: task.status === "in_progress" ? "running" : task.status,
      });
    }
    return tasks;
  },
  Effect.orElseSucceed((): ClaudeTaskList | undefined => undefined),
);

export function claudeTaskSteps(tasks: ClaudeTaskList): ReadonlyArray<OrchestrationV2PlanStep> {
  return [...tasks].map(([id, task]) => ({ id: `task-${id}`, ...task }));
}

export const updateClaudeTaskList = Effect.fn("ClaudeAdapter.updateTaskList")(function* (input: {
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string | null | undefined;
  readonly threadId: ThreadId;
  readonly nativeThreadId: string;
  readonly taskLists: Map<string, ClaudeTaskList | undefined>;
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly result: unknown;
}) {
  const { taskLists, nativeThreadId, toolName, result } = input;
  const known = taskLists.get(nativeThreadId);
  // A structured TaskList is a snapshot. For text-only results read the store once per session.
  const stored =
    !taskLists.has(nativeThreadId) &&
    !(toolName === "TaskList" && Array.isArray(field(result, "tasks")))
      ? yield* readClaudeTaskList(input)
      : undefined;
  const updated =
    applyClaudeTaskTool(known ?? stored ?? new Map(), toolName, input.toolInput, result) ?? stored;
  taskLists.set(nativeThreadId, updated ?? known);
  return updated;
});

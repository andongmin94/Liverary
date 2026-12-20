import { getSubagentMessages } from "@anthropic-ai/claude-agent-sdk";
import {
  deleteSession,
  forkSession,
  getSessionMessages,
  listSessions,
} from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

// Bundled import.meta.main is always true; imports must have no side effects.
const decodeHistoryOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      includeSystemMessages: Schema.optionalKey(Schema.Boolean),
      upToMessageId: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Schema.Number),
      offset: Schema.optionalKey(Schema.Number),
      includeWorktrees: Schema.optionalKey(Schema.Boolean),
      includeProgrammatic: Schema.optionalKey(Schema.Boolean),
      title: Schema.optionalKey(Schema.String),
      agentId: Schema.optionalKey(Schema.String),
    }),
  ),
);

export async function runClaudeHistoryWorker(
  method: string | undefined,
  sessionId: string | undefined,
  rawOptions: string | undefined,
): Promise<void> {
  const { agentId, ...options } = decodeHistoryOptions(rawOptions ?? "{}");
  if (method === "listSessions") {
    process.stdout.write(JSON.stringify(await listSessions(options)));
    return;
  }
  if (!sessionId) throw new Error("Claude history session id is required.");
  const result =
    method === "deleteSession"
      ? await deleteSession(sessionId, options).then(() => null)
      : method === "getSessionMessages"
        ? await getSessionMessages(sessionId, options)
        : method === "forkSession"
          ? await forkSession(sessionId, options).then(async (forked) => {
              const headMessageId = await getSessionMessages(forked.sessionId, options)
                .then((messages) => messages.at(-1)?.uuid)
                .catch(() => undefined);
              return headMessageId === undefined ? forked : { ...forked, headMessageId };
            })
          : method === "getSubagentMessages" && agentId !== undefined
            ? await getSubagentMessages(sessionId, agentId, options)
            : (() => {
                throw new Error("Unknown Claude history operation.");
              })();
  process.stdout.write(JSON.stringify(result));
}

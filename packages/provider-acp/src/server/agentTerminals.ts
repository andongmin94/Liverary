import type * as EffectAcpSchema from "effect-acp/compat";
import { applyAcpAgentTerminalUpdate, type AcpAgentTerminalState } from "./runtimeModel.ts";

const historyLimit = 256;

export function makeAgentTerminals(readClientCommand?: (id: string) => string | undefined) {
  const sessionScopedId = (sessionId: string, nativeId: string): string =>
    JSON.stringify([sessionId, nativeId]);
  const embeddedTerminalsByToolCallId = new Map<
    string,
    {
      readonly sessionId: string;
      readonly terminalIds: ReadonlyArray<string>;
      readonly toolCallId: string;
    }
  >();
  const toolCallIdsByAgentTerminalId = new Map<string, Set<string>>();
  const agentTerminalsById = new Map<string, AcpAgentTerminalState>();
  const rememberEmbeddedTerminals = (
    input: {
      readonly sessionId: string;
      readonly toolCallId: string;
      readonly terminalIds: ReadonlyArray<string>;
    },
    background: readonly EffectAcpSchema.BackgroundWork[] | null = null,
  ): void => {
    const toolCallKey = sessionScopedId(input.sessionId, input.toolCallId);
    for (const terminalId of embeddedTerminalsByToolCallId.get(toolCallKey)?.terminalIds ?? []) {
      const terminalKey = sessionScopedId(input.sessionId, terminalId);
      const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
      toolCallIds?.delete(input.toolCallId);
      if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
    }
    embeddedTerminalsByToolCallId.delete(toolCallKey);
    embeddedTerminalsByToolCallId.set(toolCallKey, {
      sessionId: input.sessionId,
      terminalIds: input.terminalIds,
      toolCallId: input.toolCallId,
    });
    for (const terminalId of input.terminalIds) {
      const terminalKey = sessionScopedId(input.sessionId, terminalId);
      const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey) ?? new Set<string>();
      toolCallIds.add(input.toolCallId);
      toolCallIdsByAgentTerminalId.set(terminalKey, toolCallIds);
    }
    pruneLinks(background, toolCallKey);
  };
  const pruneLinks = (
    background: readonly EffectAcpSchema.BackgroundWork[] | null,
    added?: string,
  ) => {
    for (const oldest of embeddedTerminalsByToolCallId.keys()) {
      if (embeddedTerminalsByToolCallId.size <= historyLimit) break;
      const remembered = embeddedTerminalsByToolCallId.get(oldest);
      if (!remembered || oldest === added) continue;
      if (
        remembered.terminalIds.some((id) => {
          const terminal = agentTerminalsById.get(sessionScopedId(remembered.sessionId, id));
          // A tool can reference a listed terminal before the first output or status frame.
          return terminal
            ? terminal.exitStatus === undefined
            : background?.some((work) => work.type === "terminal" && work.terminalId === id);
        })
      )
        continue;
      for (const terminalId of remembered.terminalIds) {
        const terminalKey = sessionScopedId(remembered.sessionId, terminalId);
        const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
        toolCallIds?.delete(remembered.toolCallId);
        if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
      }
      embeddedTerminalsByToolCallId.delete(oldest);
    }
  };
  const embeddedTerminalCommands = (sessionId: string, toolCallId: string): ReadonlyArray<string> =>
    (
      embeddedTerminalsByToolCallId.get(sessionScopedId(sessionId, toolCallId))?.terminalIds ?? []
    ).flatMap((terminalId) => {
      const command =
        readClientCommand?.(terminalId) ??
        agentTerminalsById.get(sessionScopedId(sessionId, terminalId))?.command;
      return command === undefined ? [] : [command];
    });
  const finished = new Map<string, string>();
  const read = (sessionId: string, terminalId: string) =>
    agentTerminalsById.get(sessionScopedId(sessionId, terminalId));

  function update(
    sessionId: string,
    frame: Parameters<typeof applyAcpAgentTerminalUpdate>[1],
    background: readonly EffectAcpSchema.BackgroundWork[] | null,
  ) {
    const key = sessionScopedId(sessionId, frame.terminalId);
    const previous = agentTerminalsById.get(key);
    const state = applyAcpAgentTerminalUpdate(previous, frame);
    let toolCallIds = toolCallIdsByAgentTerminalId.get(key);
    finished.delete(key);
    if (state.exitStatus === undefined) {
      agentTerminalsById.set(key, state);
    } else {
      // The caller projects the final output. Only command and exit metadata are needed later.
      agentTerminalsById.set(key, { ...state, output: "", outputBytes: 0 });
      finished.set(key, frame.terminalId);
      if (embeddedTerminalsByToolCallId.size > historyLimit) {
        // The final frame must still reach its tool even if this exit frees the oldest slot.
        if (toolCallIds) toolCallIds = new Set(toolCallIds);
        pruneLinks(background);
      }
      for (const [oldest, id] of finished) {
        if (finished.size <= historyLimit) break;
        if (
          toolCallIdsByAgentTerminalId.has(oldest) ||
          background?.some((work) => work.type === "terminal" && work.terminalId === id)
        )
          continue;
        finished.delete(oldest);
        agentTerminalsById.delete(oldest);
      }
    }
    return {
      state,
      toolCallIds,
      // A repeated exit notification must not erase the result already on the timeline.
      keepOutput:
        previous?.exitStatus !== undefined &&
        frame.sessionUpdate === "terminal_update" &&
        frame.output === undefined &&
        frame.exitStatus !== null,
    };
  }
  return { rememberEmbeddedTerminals, embeddedTerminalCommands, read, update };
}

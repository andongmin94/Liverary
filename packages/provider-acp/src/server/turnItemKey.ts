// Provider IDs can recur in later turns. Keep them unchanged on the wire.
export function acpTurnItemKey(
  turn: { readonly nativeTurnId: string; readonly nativeThreadId: string },
  kind: "tool" | "approval" | "question" | "elicitation",
  id: string,
  sessionId = turn.nativeThreadId,
) {
  const scope =
    sessionId === turn.nativeThreadId
      ? turn.nativeTurnId
      : `${turn.nativeTurnId}:session:${encodeURIComponent(sessionId)}`;
  return `${scope}:${kind}:${id}`;
}

import { type OrchestrationV2ConversationMessage } from "@liverary/contracts/orchestrationV2";
import { boundedContentText } from "./runtimeModel.ts";
import {
  startsWithLiveraryPromptInstructions,
  stripLiveraryPromptInstructions,
  liveraryRuntimeSuffixStart,
} from "@liverary/provider-core/server/orchestrationInstructions";

interface SnapshotMessageState {
  readonly order: Array<string>;
  readonly messages: Map<string, OrchestrationV2ConversationMessage>;
  /** Messages loaded from thought chunks; `messages` stores them as assistant text. */
  readonly reasoningIds: ReadonlySet<OrchestrationV2ConversationMessage["id"]>;
  /** Uncut text of user messages whose display cut may have split Liverary's instructions. */
  readonly uncutUserText: Map<string, UncutUserText>;
  loadingRole: "user" | "assistant" | "thought" | null;
  loadingMessageId: string | null;
  loadingIndex: number;
}

/** Each part's shown text is a prefix of its uncut text; `parts` holds both lengths. */
export interface UncutUserText {
  readonly text: string;
  readonly parts: ReadonlyArray<readonly [shown: number, uncut: number]>;
}

const shownOffset = (parts: UncutUserText["parts"], uncutOffset: number): number => {
  let shown = 0;
  let uncut = 0;
  for (const [shownLength, uncutLength] of parts) {
    if (uncutOffset <= uncut + uncutLength)
      return shown + Math.min(uncutOffset - uncut, shownLength);
    shown += shownLength;
    uncut += uncutLength;
  }
  return shown;
};

/** Keep the display text's own unwrap when the cut left the envelope intact. */
export const unwrapLoadedUserText = (text: string, uncut: UncutUserText | undefined): string => {
  if (uncut === undefined) return stripLiveraryPromptInstructions(text);
  if (!startsWithLiveraryPromptInstructions(uncut.text)) {
    // The cut can clip a quoted block or split a real one: judge on the uncut text, cut only the block.
    const end = liveraryRuntimeSuffixStart(uncut.text);
    return end === -1 ? text : text.slice(0, shownOffset(uncut.parts, end));
  }
  const shown = stripLiveraryPromptInstructions(text);
  if (shown !== text) return shown;
  const recovered = stripLiveraryPromptInstructions(uncut.text);
  return recovered === uncut.text ? shown : boundedContentText(recovered);
};

export const emptySnapshotState = (): SnapshotMessageState => ({
  order: [],
  messages: new Map(),
  reasoningIds: new Set(),
  uncutUserText: new Map(),
  loadingRole: null,
  loadingMessageId: null,
  loadingIndex: 0,
});

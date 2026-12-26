import type { ThreadOutline } from "@liverary/client-runtime/state/shell";
import { runAtomCommand } from "@liverary/client-runtime/state/runtime";
import {
  isCompleteTurnItemRow,
  shouldShowLoadEarlierControl,
} from "@liverary/client-runtime/state/threads";
import {
  isOrchestrationV2RunTerminal,
  type MessageId,
  type ScopedThreadRef,
} from "@liverary/contracts";
import { useGT } from "gt-react";
import { useState } from "react";
import { useIncrementalTimelineEntries } from "../../hooks/useIncrementalTimelineEntries";
import { useStableCallback } from "../../hooks/useStableCallback";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { deriveTimelineEntriesFromVisibleTurnItems, type TimelineEntry } from "../../session-logic";
import {
  selectConversationRows,
  selectCompactionRows,
  selectHasDeferredTurnWork,
} from "./threadSelections";
import {
  useQuietThreadVisibleTurnItems,
  useQuietThreadVisibleTurnItemsValue,
  useThreadHistory,
  useThreadNodes,
} from "../../state/entities";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import type { useComposerFeedback } from "./ComposerFeedback";
import type { MessagesTimelineHistoryControls } from "./MessagesTimeline";
import {
  buildComposerPromptHistoryEntries,
  type ComposerPromptHistory,
} from "./composerPromptHistory";
import { useOptimisticUserMessages } from "./useOptimisticUserMessages";

function createPromptHistoryReader(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly entries: ReadonlyArray<TimelineEntry>;
  readonly renderedRows: ReturnType<typeof selectConversationRows>;
}) {
  const { threadRef, entries, renderedRows } = input;
  return (): ComposerPromptHistory => {
    const history =
      threadRef && appAtomRegistry.get(environmentThreadDetails.historyAtom(threadRef));
    const rows =
      threadRef &&
      appAtomRegistry.get(
        environmentThreadDetails.quietVisibleTurnItemsValueAtom(threadRef, selectConversationRows),
      );
    // A completed page can reach the store before React commits its timeline entries.
    const currentEntries =
      rows === null || rows === renderedRows
        ? entries
        : deriveTimelineEntriesFromVisibleTurnItems({
            visibleTurnItems: rows.filter(isCompleteTurnItemRow),
            optimisticMessages: [],
            anchoredMessages: entries.flatMap((entry) =>
              entry.kind === "message" && entry.projectedItem === undefined ? [entry.message] : [],
            ),
          });
    // Recall stops at the newest gap until it has loaded the prompts inside it.
    const gap = history?.gaps?.at(-1);
    const cursor = gap?.cursor ?? (history?.hasMoreHistory ? history.historyCursor : null);
    return {
      entries: buildComposerPromptHistoryEntries(
        currentEntries.flatMap((entry) =>
          entry.kind === "message" &&
          (gap === undefined ||
            entry.projectedItem === undefined ||
            entry.projectedItem.item.ordinal >= gap.ordinal)
            ? [entry.message]
            : [],
        ),
      ),
      earlier:
        threadRef && cursor !== null
          ? {
              cursor,
              load: async () => {
                await runAtomCommand(
                  appAtomRegistry,
                  threadEnvironment.loadEarlierHistory,
                  {
                    environmentId: threadRef.environmentId,
                    input: {
                      threadId: threadRef.threadId,
                      ...(gap === undefined ? {} : { gapSeamItemId: gap.seamItemId }),
                    },
                  },
                  { reportFailure: false },
                );
              },
            }
          : null,
    };
  };
}

function useTimelineHistory(routeThreadDetailRef: ScopedThreadRef | null) {
  const gt = useGT();
  const loadEarlierThreadHistory = useAtomCommand(threadEnvironment.loadEarlierHistory, {
    label: gt`load earlier thread history`,
    reportFailure: false,
  });
  const serverConversationRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectConversationRows,
  );
  const serverCompactionRows = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectCompactionRows,
  );
  const serverThreadHistory = useThreadHistory(routeThreadDetailRef);
  const loadOldestTimelineHistory = (signal: AbortSignal) => {
    if (routeThreadDetailRef === null) return;
    return loadEarlierThreadHistory(
      {
        environmentId: routeThreadDetailRef.environmentId,
        input: { threadId: routeThreadDetailRef.threadId, throughStart: true },
      },
      { signal },
    );
  };
  const hasDeferredTurnWork = useQuietThreadVisibleTurnItemsValue(
    routeThreadDetailRef,
    selectHasDeferredTurnWork,
  );
  const threadHistoryControls = ((): MessagesTimelineHistoryControls | undefined => {
    const historyGaps = serverThreadHistory.gaps ?? [];
    if (
      routeThreadDetailRef === null ||
      (!shouldShowLoadEarlierControl(serverThreadHistory) &&
        historyGaps.length === 0 &&
        !hasDeferredTurnWork)
    ) {
      return undefined;
    }
    return {
      hasMoreHistory: serverThreadHistory.hasMoreHistory,
      loading: serverThreadHistory.loading,
      error: serverThreadHistory.error,
      gaps: historyGaps,
      onLoadEarlier: (throughEntryId, runId) => {
        void loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: {
            threadId: routeThreadDetailRef.threadId,
            // This timeline draws gaps, so a target far back loads as the page around it.
            ...(throughEntryId === undefined ? {} : { throughEntryId, detach: true }),
            ...(runId === undefined ? {} : { runId }),
          },
        });
      },
      onLoadGap: (gapSeamItemId) =>
        loadEarlierThreadHistory({
          environmentId: routeThreadDetailRef.environmentId,
          input: { threadId: routeThreadDetailRef.threadId, gapSeamItemId },
        }),
    };
  })();
  return {
    serverConversationRows,
    serverCompactionRows,
    threadHistoryControls,
    loadOldestTimelineHistory,
    hasMoreHistory: serverThreadHistory.hasMoreHistory,
  };
}

export function useChatTimeline({
  routeThreadRef,
  routeThreadDetailRef,
  activeThreadKey,
  serverProjection,
  isServerThread,
  anchoredTimelineMessages,
}: {
  readonly routeThreadRef: ScopedThreadRef;
  readonly routeThreadDetailRef: ScopedThreadRef | null;
  readonly activeThreadKey: string | null;
  readonly serverProjection: ThreadOutline | null;
  readonly isServerThread: boolean;
  readonly anchoredTimelineMessages: ReturnType<
    typeof useComposerFeedback
  >["anchoredTimelineMessages"];
}) {
  const { environmentId, threadId } = routeThreadRef;
  const {
    loadOldestTimelineHistory,
    serverConversationRows,
    serverCompactionRows,
    threadHistoryControls,
    hasMoreHistory,
  } = useTimelineHistory(routeThreadDetailRef);
  // Turn items can lag projection hydration; keep the environment locked through that gap.
  const hasMessages =
    isServerThread &&
    ((serverProjection?.messages.length ?? 0) > 0 ||
      serverConversationRows.some(({ item }) => item.type === "user_message"));
  const { optimisticUserMessages, updateOptimisticMessage, timelineAttachmentUrlById } =
    useOptimisticUserMessages({
      environmentId,
      threadId,
      visibleItems: serverConversationRows,
      serverMessages: serverProjection?.messages,
    });
  const [timelineAnchor, setTimelineAnchor] = useState<{
    readonly threadKey: string | null;
    readonly messageId: MessageId | null;
  }>({ threadKey: activeThreadKey, messageId: null });
  const timelineAnchorMessageId = timelineAnchor.messageId;
  // LegendList keeps its anchored end space until the anchor is released.
  const anchorRun =
    timelineAnchorMessageId === null
      ? undefined
      : serverProjection?.runs.find((run) => run.userMessageId === timelineAnchorMessageId);
  const anchorSettled = anchorRun !== undefined && isOrchestrationV2RunTerminal(anchorRun.status);
  if (timelineAnchor.threadKey !== activeThreadKey || anchorSettled) {
    setTimelineAnchor({ threadKey: activeThreadKey, messageId: null });
  }
  const timelineEntriesInput = {
    optimisticMessages: optimisticUserMessages,
    anchoredMessages: anchoredTimelineMessages,
    attachmentUrlById: timelineAttachmentUrlById,
    ...(serverProjection === null
      ? {}
      : {
          attempts: serverProjection.attempts,
          plans: serverProjection.plans,
        }),
  };
  const needsChatViewWorkEntries =
    timelineAnchorMessageId !== null || anchoredTimelineMessages.length > 0;
  // ThreadTimeline derives the full work log. ChatView only needs work rows for scroll
  // anchoring and feedback placement; otherwise keep user messages and question cards (for answer folding).
  const workRowsRef = needsChatViewWorkEntries ? routeThreadDetailRef : null;
  const serverWorkRows = useQuietThreadVisibleTurnItems(workRowsRef);
  const serverWorkNodes = useThreadNodes(workRowsRef);
  const serverTimelineRows = needsChatViewWorkEntries
    ? serverWorkRows.filter(isCompleteTurnItemRow)
    : serverConversationRows;
  const serverTimelineEntries = useIncrementalTimelineEntries(activeThreadKey, {
    ...timelineEntriesInput,
    ...(serverProjection === null ? {} : { nodes: serverWorkNodes }),
    visibleTurnItems: serverTimelineRows,
  });
  const draftTimelineEntries = optimisticUserMessages.map(
    (message) =>
      ({
        id: message.id,
        kind: "message",
        createdAt: message.createdAt,
        message,
      }) as const,
  );
  const timelineEntries = isServerThread ? serverTimelineEntries : draftTimelineEntries;
  const readPromptHistory = useStableCallback(
    createPromptHistoryReader({
      threadRef: isServerThread ? routeThreadDetailRef : null,
      entries: timelineEntries,
      renderedRows: serverConversationRows,
    }),
  );
  const timelineMessages = timelineEntries.flatMap((entry) =>
    entry.kind === "message" ? [entry.message] : [],
  );
  return {
    serverConversationRows,
    serverCompactionRows,
    serverWorkRows,
    hasMessages,
    loadOldestTimelineHistory,
    hasMoreHistory,
    threadHistoryControls,
    optimisticUserMessages,
    updateOptimisticMessage,
    timelineAnchorMessageId,
    setTimelineAnchor,
    timelineEntriesInput,
    draftTimelineEntries,
    timelineEntries,
    readPromptHistory,
    timelineMessages,
  };
}

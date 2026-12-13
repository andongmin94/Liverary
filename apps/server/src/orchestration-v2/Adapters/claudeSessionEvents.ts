import {
  ProviderDriverKind,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { makeClaudeAttachmentBudget } from "./claudeAttachmentBudget.ts";

export const CLAUDE_PROVIDER = ProviderDriverKind.make("claudeAgent");

export function normalizeClaudeSessionTitle(title: string | null | undefined): string | null {
  if (title === null || title === undefined) return null;
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export const adoptProviderThread = (
  providerThread: OrchestrationV2ProviderThread,
  nativeId: string,
): OrchestrationV2ProviderThread => ({
  ...providerThread,
  nativeThreadRef: { driver: CLAUDE_PROVIDER, nativeId, strength: "strong" },
  nativeConversationHeadRef: null,
});

interface NativeSessionMetadata {
  attachmentBudget?: ReturnType<typeof makeClaudeAttachmentBudget>;
  // A present, empty map means compaction cleared even the persisted digests.
  deliveredAppContext?: ReadonlyMap<string, string>;
  appliedTitle?: string;
}

// Session allocation is already traced by ClaudeAdapterV2.openSession.
export const makeClaudeSessionEvents = Effect.fnUntraced(function* (
  session: OrchestrationV2ProviderSession,
  nextTurnLaunches: () => boolean,
) {
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  const lastProviderThreadByNativeThread = yield* Ref.make(
    new Map<string, OrchestrationV2ProviderThread>(),
  );
  const metadata = new Map<string, NativeSessionMetadata>();
  const nativeSession = (nativeThreadId: string): NativeSessionMetadata => {
    const existing = metadata.get(nativeThreadId);
    if (existing !== undefined) return existing;
    const state: NativeSessionMetadata = {};
    metadata.set(nativeThreadId, state);
    return state;
  };

  const restoreNativeMetadata = (
    nativeThreadId: string,
    recorded: OrchestrationV2ProviderThread["nativeMetadata"],
  ) => {
    const state = nativeSession(nativeThreadId);
    // Older sessions carry no budget. Keep their existing native-image allowance.
    state.attachmentBudget ??= makeClaudeAttachmentBudget(recorded?.claudeAttachmentBudget);
    if (recorded?.claudeDeliveredAppContext !== undefined) {
      state.deliveredAppContext ??= new Map(Object.entries(recorded.claudeDeliveredAppContext));
    }
    if (recorded?.title != null) state.appliedTitle ??= recorded.title;
    return state.attachmentBudget;
  };
  // /clear or a start-up retry moves a live process to a new native session id; keep the
  // old -> current mapping so stale snapshots and racing calls still resolve to it.
  const clearedNativeSessions = new Map<string, string>();
  const resolveAdoptedNativeThreadId = (nativeThreadId: string): string =>
    clearedNativeSessions.get(nativeThreadId) ?? nativeThreadId;
  const adoptNativeMetadata = (fromId: string, toId: string) => {
    for (const [originId, adoptedId] of clearedNativeSessions) {
      if (adoptedId === fromId) clearedNativeSessions.set(originId, toId);
    }
    clearedNativeSessions.set(fromId, toId);
    const state = metadata.get(fromId);
    if (state !== undefined) {
      metadata.delete(fromId);
      metadata.set(toId, { ...metadata.get(toId), ...state });
    }
  };
  const forgetSessionAliases = (
    nativeThreadId: string,
    closedExistingNativeThreadId: string | null,
  ) => {
    for (const [originId, adoptedId] of clearedNativeSessions) {
      if (
        originId === nativeThreadId ||
        adoptedId === nativeThreadId ||
        (closedExistingNativeThreadId !== null &&
          (originId === closedExistingNativeThreadId || adoptedId === closedExistingNativeThreadId))
      ) {
        clearedNativeSessions.delete(originId);
      }
    }
  };

  const adoptRememberedThread = (fromId: string, toId: string) =>
    Ref.modify(lastProviderThreadByNativeThread, (current) => {
      const existing = current.get(fromId);
      if (existing === undefined) return [undefined, current] as const;
      const moved = adoptProviderThread(existing, toId);
      const updated = new Map(current);
      updated.delete(fromId);
      updated.set(toId, moved);
      return [moved, updated] as const;
    });
  const lastProviderThread = (nativeThreadId: string) =>
    Ref.get(lastProviderThreadByNativeThread).pipe(
      Effect.map((current) => current.get(nativeThreadId)),
    );

  // Overlays state the adapter owns per native session onto persisted provider metadata.
  const withAdapterNativeMetadata = (
    providerThread: OrchestrationV2ProviderThread,
    nativeThreadId: string,
  ): OrchestrationV2ProviderThread => {
    const state = metadata.get(nativeThreadId);
    const budget = state?.attachmentBudget;
    const appliedTitle = state?.appliedTitle;
    const recordedTitle = providerThread.nativeMetadata?.title;
    const delivered = state?.deliveredAppContext;
    if (
      budget === undefined &&
      appliedTitle === undefined &&
      recordedTitle === undefined &&
      delivered === undefined
    ) {
      return providerThread;
    }
    const { claudeDeliveredAppContext: _recorded, ...nativeMetadata } =
      providerThread.nativeMetadata ?? {};
    return {
      ...providerThread,
      nativeMetadata: {
        ...(delivered === undefined ? providerThread.nativeMetadata : nativeMetadata),
        ...(delivered === undefined || delivered.size === 0
          ? {}
          : { claudeDeliveredAppContext: Object.fromEntries(delivered) }),
        ...(budget === undefined
          ? {}
          : {
              claudeAttachmentBudget: {
                bytesUsed: budget.committed.bytes,
                pagesUsed: budget.committed.pages,
              },
            }),
        // A cleared title makes the next turn after a restart retry a rename that failed.
        ...(appliedTitle !== undefined
          ? { title: normalizeClaudeSessionTitle(appliedTitle) }
          : recordedTitle === undefined
            ? {}
            : { title: null }),
      },
    };
  };

  const rememberProviderThread =
    /* Provider events include streaming deltas; avoid a span for each update. */
    Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId === undefined || nativeThreadId === null) {
        return;
      }
      const enriched = withAdapterNativeMetadata(providerThread, nativeThreadId);
      yield* Ref.update(lastProviderThreadByNativeThread, (current) =>
        new Map(current).set(nativeThreadId, enriched),
      );
    });

  const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) => {
    if (event.type === "provider_thread.updated") {
      const { providerThread } = event;
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId ?? "";
      const adopted = clearedNativeSessions.get(nativeThreadId);
      event = {
        ...event,
        providerThread: withAdapterNativeMetadata(
          adopted === undefined ? providerThread : adoptProviderThread(providerThread, adopted),
          adopted ?? nativeThreadId,
        ),
      };
    }
    return Queue.offer(events, event).pipe(Effect.asVoid);
  };

  const startupPhase = (requested: string | undefined) =>
    requested ?? (nextTurnLaunches() ? "launch" : undefined);
  const sessionAtPhase = (phase: string | undefined) =>
    phase === undefined ? session : { ...session, startupPhase: phase };

  let reportedStartupPhase: string | undefined;
  const reportStartupPhase = Effect.fn("ClaudeAdapterV2.reportStartupPhase")(function* (
    requested: string | undefined,
  ) {
    const phase = startupPhase(requested);
    if (phase === reportedStartupPhase) return;
    reportedStartupPhase = phase;
    yield* emitProviderEvent({
      type: "provider_session.updated",
      driver: CLAUDE_PROVIDER,
      providerSession: {
        ...sessionAtPhase(phase),
        updatedAt: yield* DateTime.now,
      },
    });
  });
  // Keeps a step a replacement CLI's open is reporting.
  const reportCliGone = Effect.suspend(() =>
    reportedStartupPhase === undefined ? reportStartupPhase(undefined) : Effect.void,
  );

  return {
    events: Stream.fromEffectRepeat(Queue.take(events)),
    emitProviderEvent,
    rememberProviderThread,
    lastProviderThread,
    resolveAdoptedNativeThreadId,
    adoptNativeMetadata,
    adoptRememberedThread,
    forgetSessionAliases,
    nativeSession,
    restoreNativeMetadata,
    reportStartupPhase,
    reportCliGone,
    get hasStartupPhase() {
      return reportedStartupPhase !== undefined;
    },
    get providerSession() {
      return sessionAtPhase(startupPhase(reportedStartupPhase));
    },
  };
});

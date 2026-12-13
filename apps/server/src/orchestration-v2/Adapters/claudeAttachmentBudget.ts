import * as Effect from "effect/Effect";

const CLAUDE_ATTACHMENT_MAX_BYTES = 28 * 1024 * 1024;
export const CLAUDE_ATTACHMENT_MAX_PAGES = 100;

export const makeClaudeAttachmentBudget = (used?: { pagesUsed: number; bytesUsed: number }) => ({
  committed: { pages: used?.pagesUsed ?? 0, bytes: used?.bytesUsed ?? 0 },
  pending: { pages: 0, bytes: 0 },
  compacting: null as { pages: number; bytes: number } | null,

  beginCompaction() {
    // Offers and reservations made after compaction starts survive its boundary.
    this.compacting = { ...this.committed };
  },
  finishCompaction(history: "discard" | "preserve") {
    // Aggregate usage cannot identify files retained by a partial compact.
    if (history === "discard") {
      const compacted = this.compacting ?? { ...this.committed };
      this.committed.pages -= compacted.pages;
      this.committed.bytes -= compacted.bytes;
    }
    this.compacting = null;
  },
  get remainingPages() {
    return CLAUDE_ATTACHMENT_MAX_PAGES - this.committed.pages - this.pending.pages;
  },
  get remainingBytes() {
    return CLAUDE_ATTACHMENT_MAX_BYTES - this.committed.bytes - this.pending.bytes;
  },
});

export const exhaustedClaudeAttachmentBudget = () =>
  makeClaudeAttachmentBudget({
    pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
    bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
  });

export type ClaudeAttachmentReservation = Effect.Success<
  ReturnType<typeof reserveClaudeAttachmentBudget>
>;

export const reserveClaudeAttachmentBudget = (
  budget: ReturnType<typeof makeClaudeAttachmentBudget>,
  persist: Effect.Effect<void>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => ({
      budget,
      pages: 0,
      bytes: 0,
      delivered: false,
      refunded: false,
      charge(bytes: number, pages = 0) {
        this.bytes += bytes;
        this.pages += pages;
        budget.pending.bytes += bytes;
        budget.pending.pages += pages;
      },
      commit() {
        if (this.delivered) return;
        this.delivered = true;
        budget.pending.pages -= this.pages;
        budget.pending.bytes -= this.bytes;
        budget.committed.pages += this.pages;
        budget.committed.bytes += this.bytes;
      },
      // Claude dropped the message unread, so its files never entered the session.
      refund() {
        if (!this.delivered || this.refunded) return;
        this.refunded = true;
        budget.committed.pages -= this.pages;
        budget.committed.bytes -= this.bytes;
      },
    })),
    (reservation) =>
      Effect.sync(() => {
        if (reservation.delivered) return;
        budget.pending.pages -= reservation.pages;
        budget.pending.bytes -= reservation.bytes;
      }).pipe(Effect.andThen(persist)),
  );

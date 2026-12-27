import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { EnvironmentId, ProjectId } from "@liverary/contracts";

import {
  type PendingReviewComment,
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {}, commentBodies: {} });
  });

  it("removes only the line comments included in a submitted snapshot", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const submittedIds =
      usePullRequestReviewStore.getState().drafts["review-a"]?.map((entry) => entry.id) ?? [];

    usePullRequestReviewStore.getState().addComment("review-a", comment("added-in-flight"));
    usePullRequestReviewStore.getState().removeComments("review-a", submittedIds);

    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
      comment("added-in-flight"),
    ]);
  });

  it("keeps drafts on different hosts and environments separate for the same project and pull request", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const otherEnvironmentId = EnvironmentId.make("environment-b");
    const reference = {
      projectId: ProjectId.make("project-a"),
      repository: "owner/repo",
      number: 7,
    };
    const publicKey = pullRequestReviewKey({ ...reference, host: "github.com" }, environmentId);
    const enterpriseKey = pullRequestReviewKey(
      { ...reference, host: "github.example.com" },
      environmentId,
    );
    const otherEnvironmentKey = pullRequestReviewKey(
      { ...reference, host: "github.com" },
      otherEnvironmentId,
    );
    const store = usePullRequestReviewStore.getState();
    store.addComment(publicKey, comment("public"));
    store.setSummary(publicKey, "Public review");

    expect(usePullRequestReviewStore.getState().drafts[enterpriseKey]).toBeUndefined();
    expect(usePullRequestReviewStore.getState().summaries[enterpriseKey]).toBeUndefined();
    expect(usePullRequestReviewStore.getState().drafts[otherEnvironmentKey]).toBeUndefined();
    expect(usePullRequestReviewStore.getState().summaries[otherEnvironmentKey]).toBeUndefined();

    store.addComment(enterpriseKey, comment("enterprise"));
    store.setSummary(enterpriseKey, "Enterprise review");
    store.clear(enterpriseKey);
    store.clearSummary(enterpriseKey, "Enterprise review");

    store.addComment(otherEnvironmentKey, comment("other-environment-submitted"));
    store.setSummary(otherEnvironmentKey, "Other environment review");
    store.removeComments(otherEnvironmentKey, ["other-environment-submitted"]);
    store.clearSummary(otherEnvironmentKey, "Other environment review");
    store.addComment(otherEnvironmentKey, comment("other-environment-discarded"));
    store.clear(otherEnvironmentKey);

    expect(usePullRequestReviewStore.getState().drafts[publicKey]).toEqual([comment("public")]);
    expect(usePullRequestReviewStore.getState().summaries[publicKey]).toBe("Public review");
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    usePullRequestReviewStore.getState().setSummary("review-a", "Revised body");
    usePullRequestReviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(usePullRequestReviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  // regression: #42078 line comments and the summary were lost when the window reloaded
  it("keeps unsubmitted line comments, the summary and a comment across a reload", async () => {
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const before = await import("./pullRequestReviewStore");
      before.usePullRequestReviewStore.getState().addComment("review-a", comment("drafted"));
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Drafted summary");
      before.usePullRequestReviewStore.getState().setCommentBody("review-a", "Drafted comment");
      await vi.runAllTimersAsync();

      vi.resetModules();
      const after = await import("./pullRequestReviewStore");
      await vi.runAllTimersAsync();

      expect(after.usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
        comment("drafted"),
      ]);
      expect(after.usePullRequestReviewStore.getState().summaries["review-a"]).toBe(
        "Drafted summary",
      );
      expect(after.usePullRequestReviewStore.getState().commentBodies["review-a"]).toBe(
        "Drafted comment",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it.each([true, false])(
    "syncs review drafts without overwriting another tab (event delivered: %s)",
    async (delivered) => {
      const storageKey = "liverary:pull-request-review-drafts:v1";
      const sharedStorage = createMemoryStorage();
      vi.stubGlobal("localStorage", sharedStorage);
      vi.stubGlobal("window", new EventTarget());
      vi.resetModules();
      try {
        const thisTab = await import("./pullRequestReviewStore");
        vi.resetModules();
        const otherTab = await import("./pullRequestReviewStore");

        otherTab.usePullRequestReviewStore.getState().addComment("review-b", comment("from-b"));
        otherTab.usePullRequestReviewStore.getState().setSummary("review-b", "Summary B");
        otherTab.usePullRequestReviewStore.getState().setCommentBody("review-b", "Comment B");
        if (delivered)
          window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));

        thisTab.usePullRequestReviewStore.getState().setCommentBody("review-a", "Comment A");

        const saved = JSON.parse(String(sharedStorage.getItem(storageKey))) as {
          state: unknown;
        };
        expect(saved.state).toEqual({
          drafts: { "review-b": [comment("from-b")] },
          summaries: { "review-b": "Summary B" },
          commentBodies: { "review-b": "Comment B", "review-a": "Comment A" },
        });

        window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));
        otherTab.usePullRequestReviewStore.getState().clearSummary("review-b", "Summary B");
        thisTab.usePullRequestReviewStore.getState().setSummary("review-a", "New");
        expect(JSON.parse(String(sharedStorage.getItem(storageKey))).state.summaries).toEqual({
          "review-a": "New",
        });

        otherTab.usePullRequestReviewStore.getState().addComment("same", comment("one"));
        thisTab.usePullRequestReviewStore.getState().addComment("same", comment("two"));
        expect(JSON.parse(String(sharedStorage.getItem(storageKey))).state.drafts.same).toEqual([
          comment("one"),
          comment("two"),
        ]);

        otherTab.usePullRequestReviewStore.getState().setSummary("review-a", "Revised summary");
        otherTab.usePullRequestReviewStore.getState().setCommentBody("review-a", "Revised comment");
        thisTab.usePullRequestReviewStore.getState().clearSummary("review-a", "New");
        thisTab.usePullRequestReviewStore.getState().clearCommentBody("review-a", "Comment A");
        expect(JSON.parse(String(sharedStorage.getItem(storageKey))).state).toMatchObject({
          summaries: { "review-a": "Revised summary" },
          commentBodies: { "review-a": "Revised comment" },
        });

        const local = thisTab.usePullRequestReviewStore.getState();
        const quota = vi.spyOn(sharedStorage, "setItem").mockImplementation(() => {
          throw new DOMException("storage full", "QuotaExceededError");
        });
        local.setSummary("pending", "Local summary");
        local.setCommentBody("pending", "Local draft");
        local.addComment("pending", comment("local"));
        quota.mockRestore();
        otherTab.usePullRequestReviewStore.getState().addComment("pending", comment("remote"));
        window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));
        expect(thisTab.usePullRequestReviewStore.getState()).toMatchObject({
          summaries: { pending: "Local summary" },
          drafts: { pending: [comment("remote"), comment("local")] },
          commentBodies: { pending: "Local draft" },
        });
        local.setSummary("other", "next");
        expect(JSON.parse(String(sharedStorage.getItem(storageKey))).state).toMatchObject({
          summaries: { pending: "Local summary", other: "next" },
          drafts: { pending: [comment("remote"), comment("local")] },
          commentBodies: { pending: "Local draft" },
        });

        sharedStorage.removeItem(storageKey);
        window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
        const cleared = thisTab.usePullRequestReviewStore.getState();
        expect({
          drafts: cleared.drafts,
          summaries: cleared.summaries,
          commentBodies: cleared.commentBodies,
        }).toEqual({ drafts: {}, summaries: {}, commentBodies: {} });
        expect(sharedStorage.getItem(storageKey)).toBeNull();
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    },
  );

  const storageKey = "liverary:pull-request-review-drafts:v1";
  const unknownComment = { ...comment("unknown"), position: { kind: "added", newLine: null } };
  const partlyRestorable = JSON.stringify({
    state: {
      drafts: { "review-a": [comment("kept"), unknownComment] },
      summaries: { "review-a": "Summary A" },
      commentBodies: {},
    },
    version: 0,
  });
  const malformedCollection = JSON.stringify({
    state: { drafts: null, summaries: { "review-a": "Summary A" }, commentBodies: {} },
    version: 0,
  });
  const unreadableSummary = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": { text: "unsent" } }, commentBodies: {} },
    version: 0,
  });
  const versionless = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": "Summary A" }, commentBodies: {} },
  });
  const otherVersion = JSON.stringify({ state: { reviews: [] }, version: 2 });

  it.each([
    {
      name: "writes back a comment it could not restore",
      stored: partlyRestorable,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: { "review-a": [comment("kept")] },
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: { "review-a": [unknownComment] } }],
        },
        version: 0,
      },
    },
    {
      name: "keeps a summary it could not restore when that pull request is edited",
      stored: unreadableSummary,
      edit: "review-a",
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary B" },
          commentBodies: {},
          unrestored: [{ summaries: { "review-a": { text: "unsent" } } }],
        },
        version: 0,
      },
    },
    {
      name: "restores a value stored without a version",
      stored: versionless,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
        },
        version: 0,
      },
    },
    {
      name: "keeps the drafts beside a collection it could not restore",
      stored: malformedCollection,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: null }],
        },
        version: 0,
      },
    },
    {
      name: "writes back a value of another version",
      stored: otherVersion,
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [otherVersion],
        },
        version: 0,
      },
    },
    {
      name: "leaves the stored value alone when storage has no room for both",
      stored: partlyRestorable,
      room: 10,
      restored: { "review-a": "Summary A" },
      saved: JSON.parse(partlyRestorable) as unknown,
    },
  ])("saving a draft $name", async ({ stored, edit = "review-b", room, restored, saved }) => {
    const values = new Map([[storageKey, stored]]);
    const quota = stored.length + room;
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (value.length > quota) throw new Error("QuotaExceededError");
        values.set(name, value);
      },
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
      expect(store.getState().summaries).toEqual(restored);
      store.getState().setSummary(edit, "Summary B");

      expect(store.getState().summaries[edit]).toBe("Summary B");
      expect([...values.keys()]).toEqual([storageKey]);
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);

      vi.resetModules();
      const { usePullRequestReviewStore: reloaded } = await import("./pullRequestReviewStore");
      const kept = room > 100 ? { ...restored, [edit]: "Summary B" } : restored;
      expect(reloaded.getState().summaries).toEqual(kept);
      reloaded.getState().setSummary(edit, "Summary B");
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

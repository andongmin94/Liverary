import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  threadIssueKeysEqual,
} from "@liverary/contracts";
import * as DateTime from "effect/DateTime";
import {
  threadPullRequestsOf,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import {
  endPullRequestWatch,
  replaceLegacyPullRequest,
  updatePullRequestLink,
  updatePullRequestWatch,
} from "./threadPullRequestState.ts";
import type { UnallocatedDomainEvent } from "./EventSink.ts";

export type ThreadMutationCommand = Extract<
  OrchestrationV2ServerCommand,
  {
    readonly type:
      | "thread.archive"
      | "thread.unarchive"
      | "thread.settle"
      | "thread.unsettle"
      | "thread.snooze"
      | "thread.unsnooze"
      | "thread.auto-settle.set"
      | "thread.pin"
      | "thread.unpin"
      | "thread.pin.reorder"
      | "thread.tag.set"
      | "thread.group.set"
      | "thread.tool-overrides.set"
      | "thread.active.reorder"
      | "thread.mark-unread"
      | "thread.metadata.update"
      | "thread.workspace.move"
      | "thread.pull-request.link"
      | "thread.pull-request.unlink"
      | "thread.pull-request-link.sync"
      | "thread.issue.link"
      | "thread.issue.unlink"
      | "thread.pull-request.watch"
      | "thread.pull-request-watch.sync"
      | "thread.pull-request-watch.checks-reopen"
      | "thread.pull-request.sync"
      | "thread.title.regeneration.complete"
      | "thread.runtime-mode.set"
      | "thread.interaction-mode.set"
      | "thread.model-selection.set"
      | "provider.switch";
  }
>;

type ThreadUpdate = Extract<UnallocatedDomainEvent, { payload: OrchestrationV2AppThread }>;
type LinkUpdate = Extract<UnallocatedDomainEvent, { type: "thread.pull-request-link-updated" }>;

function wakeThread(thread: OrchestrationV2AppThread, now: DateTime.Utc) {
  return {
    snoozedUntil: null,
    snoozedAt: null,
    lastSnoozeWakeAt: thread.snoozedUntil == null ? thread.lastSnoozeWakeAt : now,
    // A later auto-resume patch inherits the recovery's snooze choice.
    ...(thread.limitRecovery?.snooze
      ? { limitRecovery: { ...thread.limitRecovery, snooze: false } }
      : {}),
  };
}

export function planThreadMutation(
  thread: OrchestrationV2AppThread,
  command: ThreadMutationCommand,
  {
    now,
    workspaceChanged,
    restoredUnsettledAt,
    snoozedUntil,
    markUnreadVisitedAt,
  }: {
    now: DateTime.Utc;
    workspaceChanged: boolean;
    restoredUnsettledAt: DateTime.Utc | null | undefined;
    snoozedUntil: DateTime.Utc | null;
    markUnreadVisitedAt: DateTime.Utc | null;
  },
): ThreadUpdate | LinkUpdate | null {
  const update = (type: ThreadUpdate["type"], payload: OrchestrationV2AppThread): ThreadUpdate => ({
    type,
    threadId: command.threadId,
    providerInstanceId: payload.providerInstanceId,
    occurredAt: now,
    payload,
  });
  switch (command.type) {
    case "thread.archive":
      return update("thread.archived", {
        ...thread,
        archivedAt: now,
        guestShare: null,
        titleRegeneration: null,
        pullRequests: thread.pullRequests?.map(endPullRequestWatch),
        updatedAt: now,
      });
    case "thread.unarchive":
      return update("thread.unarchived", { ...thread, archivedAt: null, updatedAt: now });
    case "thread.settle": {
      const wasPinned = thread.pinnedAt != null;
      const alreadySettled =
        thread.settledOverride === "settled" && thread.settledAt !== null && !wasPinned;
      return update("thread.settled", {
        ...thread,
        settledOverride: "settled",
        settledAt: alreadySettled ? thread.settledAt : (command.settledAt ?? now),
        // Settled threads refuse recovery, so an armed resume would stay hidden until un-settled.
        limitRecovery: thread.limitRecovery
          ? { ...thread.limitRecovery, autoResume: false, snooze: false }
          : thread.limitRecovery,
        pullRequests: thread.pullRequests?.map(endPullRequestWatch),
        // A settled group origin keeps anchoring its group by its reopen time, unless a later
        // drag placed it instead: then the reopen time would lift the group above that drop.
        unsettledAt: thread.activeOrderKey == null ? (thread.unsettledAt ?? null) : null,
        pinnedAt: null,
        pinOrderKey: null,
        activeOrderKey: null,
        activeOrderAt: null,
        snoozedUntil: null,
        snoozedAt: null,
        updatedAt:
          alreadySettled && thread.snoozedUntil == null && thread.snoozedAt == null
            ? thread.updatedAt
            : now,
      });
    }
    case "thread.unsettle": {
      const alreadyPinnedActive = thread.settledOverride === "active";
      return update("thread.unsettled", {
        ...thread,
        settledOverride: "active",
        settledAt: null,
        unsettledAt: alreadyPinnedActive
          ? (thread.unsettledAt ?? null)
          : restoredUnsettledAt === undefined
            ? now
            : restoredUnsettledAt,
        updatedAt: alreadyPinnedActive ? thread.updatedAt : now,
      });
    }
    case "thread.snooze": {
      // Re-snoozing acknowledges the latest wake even at the same time; commandId deduplicates retries.
      return update("thread.snoozed", {
        ...thread,
        snoozedUntil,
        limitRecovery: thread.limitRecovery ? { ...thread.limitRecovery, snooze: false } : null,
        snoozedAt: now,
        updatedAt: now,
      });
    }
    case "thread.unsnooze": {
      const alreadyAwake = thread.snoozedUntil == null;
      return update("thread.unsnoozed", {
        ...thread,
        ...wakeThread(thread, now),
        updatedAt: alreadyAwake ? thread.updatedAt : now,
      });
    }
    case "thread.auto-settle.set": {
      const unchanged = command.enabled === (thread.autoSettleDisabledAt == null);
      return update("thread.auto-settle-set", {
        ...thread,
        autoSettleDisabledAt: command.enabled ? null : (thread.autoSettleDisabledAt ?? now),
        updatedAt: unchanged ? thread.updatedAt : now,
      });
    }
    case "thread.pin": {
      const alreadyPinned = thread.pinnedAt != null;
      const promotes = thread.settledOverride === "settled" || thread.snoozedUntil != null;
      return update("thread.pinned", {
        ...thread,
        pinnedAt: alreadyPinned ? thread.pinnedAt : now,
        ...(alreadyPinned || command.orderKey === undefined
          ? {}
          : { pinOrderKey: command.orderKey }),
        settledOverride: thread.settledOverride === "settled" ? "active" : thread.settledOverride,
        settledAt: thread.settledOverride === "settled" ? null : thread.settledAt,
        ...(thread.settledOverride === "settled" ? { unsettledAt: now } : {}),
        ...wakeThread(thread, now),
        updatedAt: alreadyPinned && !promotes ? thread.updatedAt : now,
      });
    }
    case "thread.unpin": {
      const alreadyUnpinned = thread.pinnedAt == null;
      return update("thread.unpinned", {
        ...thread,
        pinnedAt: null,
        pinOrderKey: null,
        updatedAt: alreadyUnpinned ? thread.updatedAt : now,
      });
    }
    case "thread.pin.reorder": {
      const keyUnchanged = thread.pinOrderKey === command.orderKey;
      return update("thread.pin-reordered", {
        ...thread,
        pinOrderKey: command.orderKey,
        updatedAt: keyUnchanged ? thread.updatedAt : now,
      });
    }
    case "thread.active.reorder": {
      return update("thread.active-reordered", {
        ...thread,
        activeOrderKey: command.orderKey,
        activeOrderAt: now,
        updatedAt: thread.updatedAt,
      });
    }
    case "thread.tool-overrides.set":
      return update("thread.tool-overrides-updated", {
        ...thread,
        toolOverrides: command.toolOverrides,
      });
    case "thread.group.set":
      return update(
        "thread.tags-updated",
        snoozedUntil === null
          ? { ...thread, group: command.group }
          : {
              ...thread,
              group: command.group,
              snoozedUntil,
              limitRecovery: thread.limitRecovery
                ? { ...thread.limitRecovery, snooze: false }
                : null,
              snoozedAt: now,
              updatedAt: now,
            },
      );
    case "thread.tag.set": {
      const current = thread.tags ?? [];
      return update("thread.tags-updated", {
        ...thread,
        tags: command.tagged
          ? current.includes(command.tag)
            ? current
            : [...current, command.tag]
          : current.filter((tag) => tag !== command.tag),
      });
    }
    case "thread.mark-unread": {
      // Retire the wake before rewinding the visit, preserving its settlement timer.
      const snoozeExpired =
        thread.snoozedUntil != null &&
        DateTime.toEpochMillis(thread.snoozedUntil) <= DateTime.toEpochMillis(now);
      return update("thread.marked-unread", {
        ...thread,
        lastVisitedAt: markUnreadVisitedAt,
        ...(snoozeExpired
          ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: thread.snoozedUntil }
          : {}),
      });
    }
    case "thread.workspace.move":
      return update("thread.metadata-updated", {
        ...thread,
        projectId: command.projectId,
        worktreePath: command.worktreePath,
        ...(workspaceChanged ? { branch: null, branchPullRequest: null, updatedAt: now } : {}),
      });
    case "thread.metadata.update": {
      const previousRecovery =
        thread.limitRecovery?.runId === command.limitRecovery?.runId &&
        thread.limitRecovery?.resetAt === command.limitRecovery?.resetAt
          ? thread.limitRecovery
          : null;
      const limitRecovery =
        command.limitRecovery === undefined
          ? thread.limitRecovery
          : command.limitRecovery === null
            ? null
            : {
                ...command.limitRecovery,
                autoResume:
                  command.limitRecovery.autoResume ?? previousRecovery?.autoResume ?? false,
                snooze: command.limitRecovery.snooze ?? previousRecovery?.snooze ?? false,
                requestId: command.commandId,
              };
      return update("thread.metadata-updated", {
        ...thread,
        ...(command.title === undefined ? {} : { title: command.title, titleRenamed: true }),
        ...(command.limitRecovery === undefined ? {} : { limitRecovery }),
        ...(command.limitRecovery !== undefined &&
        limitRecovery?.snooze === true &&
        Date.parse(limitRecovery.resetAt) > DateTime.toEpochMillis(now)
          ? {
              snoozedUntil: DateTime.makeUnsafe(limitRecovery.resetAt),
              // Recovery updates acknowledge the same stopped run; their timestamps must not trigger fresh failure wakes.
              snoozedAt: now,
            }
          : command.limitRecovery !== undefined &&
              thread.limitRecovery?.snooze &&
              thread.snoozedUntil != null &&
              DateTime.toEpochMillis(thread.snoozedUntil) ===
                Date.parse(thread.limitRecovery.resetAt)
            ? { snoozedUntil: null, snoozedAt: null, lastSnoozeWakeAt: now }
            : {}),
        ...(command.branch === undefined ? {} : { branch: command.branch }),
        ...(command.worktreePath === undefined ? {} : { worktreePath: command.worktreePath }),
        ...replaceLegacyPullRequest(thread, command.linkedPullRequest, now),
        ...(command.regenerateTitle === true
          ? { titleRegeneration: { requestId: command.commandId, startedAt: now } }
          : command.regenerateTitle === false || command.title !== undefined
            ? { titleRegeneration: null }
            : {}),
        updatedAt: now,
      });
    }
    case "thread.pull-request.link":
    case "thread.pull-request.unlink":
      return update("thread.pull-request-synced", updatePullRequestLink(thread, command, now));
    case "thread.issue.link":
    case "thread.issue.unlink": {
      const links = thread.issues ?? [];
      const existing = links.find((link) => threadIssueKeysEqual(link, command));
      if (command.type === "thread.issue.unlink") {
        if (!existing) return update("thread.issue-synced", thread);
        return update("thread.issue-synced", {
          ...thread,
          issues: links.filter((link) => link !== existing),
          updatedAt: now,
        });
      }
      if (existing) return update("thread.issue-synced", thread);
      return update("thread.issue-synced", {
        ...thread,
        issues: [
          ...links,
          {
            tracker: command.tracker,
            host: command.host.trim().toLowerCase(),
            scope: command.scope.trim(),
            key: command.key.trim(),
            projectId: command.projectId,
            url: command.url,
            displayKey: command.displayKey,
            title: command.title,
            source: command.source,
            linkedAt: DateTime.formatIso(now),
          },
        ],
        updatedAt: now,
      });
    }
    case "thread.pull-request-link.sync":
    case "thread.pull-request-watch.sync": {
      const next =
        command.type === "thread.pull-request-link.sync"
          ? updatePullRequestLink(thread, command, now)
          : updatePullRequestWatch(thread, command, now);
      if (next === thread) return null;
      const link = threadPullRequestsOf(next).find((candidate) =>
        threadPullRequestKeysEqual(candidate, command),
      );
      if (!link) return null;
      return {
        type: "thread.pull-request-link-updated",
        threadId: command.threadId,
        providerInstanceId: next.providerInstanceId,
        occurredAt: now,
        payload: link,
      };
    }
    case "thread.pull-request-watch.checks-reopen":
    case "thread.pull-request.watch": {
      const next = updatePullRequestWatch(thread, command, now);
      if (command.type === "thread.pull-request-watch.checks-reopen" && next === thread)
        return null;
      return update("thread.pull-request-synced", next);
    }
    case "thread.pull-request.sync":
      return update("thread.pull-request-synced", {
        ...thread,
        branchPullRequest: command.branchPullRequest,
        ...replaceLegacyPullRequest(thread, command.linkedPullRequest, now),
      });
    case "thread.title.regeneration.complete":
      return update(
        "thread.metadata-updated",
        thread.titleRegeneration?.requestId === command.requestId
          ? {
              ...thread,
              ...(command.title === undefined
                ? thread.titleRenamed === true
                  ? {}
                  : { titleRenamed: false }
                : { title: command.title, titleRenamed: false }),
              ...(command.outcome === undefined
                ? {}
                : {
                    lastTitleRegeneration: {
                      ...command.outcome,
                      requestId: command.requestId,
                      completedAt: now,
                    },
                  }),
              titleRegeneration: null,
              updatedAt: now,
            }
          : thread,
      );
    case "thread.runtime-mode.set":
      return update("thread.runtime-mode-updated", {
        ...thread,
        runtimeMode: command.runtimeMode,
        updatedAt: now,
      });
    case "thread.interaction-mode.set":
      return update("thread.interaction-mode-updated", {
        ...thread,
        interactionMode: command.interactionMode,
        updatedAt: now,
      });
    case "thread.model-selection.set":
    case "provider.switch":
      return update(
        command.type === "thread.model-selection.set" &&
          thread.providerInstanceId === command.modelSelection.instanceId
          ? "thread.model-selection-updated"
          : "thread.provider-switched",
        {
          ...thread,
          providerInstanceId: command.modelSelection.instanceId,
          modelSelection: command.modelSelection,
          updatedAt: now,
        },
      );
  }
}

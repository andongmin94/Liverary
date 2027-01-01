import { ProviderInstanceId } from "@liverary/contracts";
import {
  collectComposerContextReferences,
  toKindScopedComposerContextId,
} from "@liverary/shared/composerContextReferences";
import {
  ensureInlineContextReferences,
  removeInlineContextReference,
} from "@liverary/client-runtime/composer-editor/inline-context-references";
import * as Equal from "effect/Equal";
import { mergeTabItems, mergeTabRecord } from "./lib/storage";
import type {
  PersistedComposerDraftStoreState,
  PersistedComposerDraftFileAttachment,
  PersistedComposerImageAttachment,
  PersistedComposerThreadDraftState,
} from "./composerDraftStorage";

const emptyDraft: PersistedComposerThreadDraftState = { prompt: "", attachments: [] };

const contextKinds = {
  terminalContexts: "terminal",
  previewAnnotations: "preview-annotation",
  reviewComments: "review-comment",
  threadContexts: "thread",
  environmentContexts: "environment",
} as const;

// Compare the text around chips without folding whitespace in the rest of the draft.
function draftBody(prompt: string, baseline?: string) {
  let cursor = 0;
  let body = "";
  for (const { start, end } of collectComposerContextReferences(prompt)) {
    body += prompt.slice(cursor, start);
    // Inside a word the editor adds a separator on both sides. Keep an existing space.
    if (
      baseline !== undefined &&
      start > cursor &&
      body.endsWith(" ") &&
      baseline[body.length - 1] !== " "
    )
      body = body.slice(0, -1);
    cursor = prompt[end] === " " ? end + 1 : end;
  }
  return (body + prompt.slice(cursor)).trimEnd();
}

// Match lines directly when their positions are stable. For insertions and removals,
// splice only disjoint changed regions, keeping both tabs' original whitespace.
function mergePromptLines(previous: string, local: string, saved: string) {
  const before = previous.split("\n");
  const here = local.split("\n");
  const other = saved.split("\n");
  if (here.length === before.length && other.length === before.length) {
    for (let i = 0; i < before.length; i++) {
      if (here[i] === before[i]) here[i] = other[i]!;
      else if (other[i] !== before[i] && other[i] !== here[i]) return null;
    }
    return here.join("\n");
  }
  const change = (lines: string[]) => {
    let start = 0;
    while (start < before.length && before[start] === lines[start]) start++;
    let end = before.length;
    let next = lines.length;
    while (end > start && next > start && before[end - 1] === lines[next - 1]) {
      end--;
      next--;
    }
    return { start, end, lines: lines.slice(start, next) };
  };
  const a = change(here);
  const b = change(other);
  const [first, last] = a.start < b.start ? [a, b] : [b, a];
  if (first.start === last.start || first.end > last.start) return null;
  return [
    ...before.slice(0, first.start),
    ...first.lines,
    ...before.slice(first.end, last.start),
    ...last.lines,
    ...before.slice(last.end),
  ].join("\n");
}

function mergeDraftContexts(
  local: PersistedComposerThreadDraftState,
  previous: PersistedComposerThreadDraftState,
  saved: PersistedComposerThreadDraftState,
  fields: Record<string, unknown>,
  files: readonly PersistedComposerDraftFileAttachment[],
  attachments: readonly PersistedComposerImageAttachment[],
) {
  type Field = keyof typeof contextKinds;
  type Item = NonNullable<PersistedComposerThreadDraftState[Field]>[number];
  const retained = new Set<string>();
  const removed = new Set<string>();
  for (const [kind, merged, before] of [
    ["file", files, previous.files ?? []],
    ["image", attachments, previous.attachments],
  ] as const) {
    for (const item of merged) retained.add(toKindScopedComposerContextId(kind, item.id));
    for (const item of before) {
      const id = toKindScopedComposerContextId(kind, item.id);
      if (!retained.has(id)) removed.add(id);
    }
  }
  for (const field of Object.keys(contextKinds) as Field[]) {
    if (!local[field] && !previous[field] && !saved[field]) continue;
    const id = (item: Item) =>
      "contextId" in item
        ? item.contextId
        : toKindScopedComposerContextId(contextKinds[field], item.id);
    const merged = mergeTabItems<Item>(saved[field], local[field], previous[field]);
    if (merged.length) fields[field] = merged;
    else delete fields[field];
    for (const item of merged) retained.add(id(item));
    for (const item of previous[field] ?? []) if (!retained.has(id(item))) removed.add(id(item));
  }
  // An insertion in one tab must not undo typing in the other. Only bring back links
  // that were present in a prompt and still have a record after both tabs' removals.
  let merged: string | null = null;
  let useSaved = local.prompt === previous.prompt;
  if (!useSaved && saved.prompt !== previous.prompt) {
    const baseline = draftBody(previous.prompt);
    const here = draftBody(local.prompt, baseline);
    const other = draftBody(saved.prompt, baseline);
    useSaved = here === baseline;
    if (!useSaved && other !== baseline && here !== other) {
      merged = mergePromptLines(previous.prompt, local.prompt, saved.prompt);
      if (merged === null) return null;
    }
  }
  let prompt = merged ?? (useSaved ? saved.prompt : local.prompt);
  // Image references can reach storage before the corresponding bytes finish encoding.
  if (retained.size === 0 && removed.size === 0) return prompt;
  for (const id of removed) prompt = removeInlineContextReference(prompt, id).prompt;
  const additions = collectComposerContextReferences(useSaved ? local.prompt : saved.prompt).filter(
    (ref) => retained.has(ref.contextId),
  );
  return ensureInlineContextReferences(prompt, additions);
}

// Hydration appends missing references for existing attachments. That repair alone
// is not an edit from a second tab.
function savedPromptChanged(saved: string, previous = "") {
  if (saved === previous) return false;
  if (!previous.startsWith(saved)) return true;
  return (
    ensureInlineContextReferences(saved, collectComposerContextReferences(previous)) !== previous
  );
}

function mergeDraftContent(
  draft: PersistedComposerThreadDraftState | undefined,
  previous: PersistedComposerThreadDraftState | undefined,
  saved: PersistedComposerThreadDraftState | undefined,
  clearedHere: boolean,
  overwrite: boolean,
  mergedFileIds: readonly string[] | undefined,
): PersistedComposerThreadDraftState | undefined | null {
  // A send starts a new message. It must not inherit the previous message's files.
  if (Equal.equals(saved, previous)) return draft;
  if (clearedHere) {
    if (overwrite || Equal.equals(saved, draft)) return draft;
    if (
      saved &&
      persistedComposerDraftHasUserContent(saved) &&
      (savedPromptChanged(saved.prompt, previous?.prompt) ||
        !Equal.equals(saved.attachments, previous?.attachments ?? []) ||
        !Equal.equals(
          saved.files?.map((item) => item.id),
          mergedFileIds ?? previous?.files?.map((item) => item.id),
        ) ||
        !Equal.equals(saved.terminalContexts, previous?.terminalContexts) ||
        !Equal.equals(saved.previewAnnotations, previous?.previewAnnotations) ||
        !Equal.equals(saved.reviewComments, previous?.reviewComments) ||
        !Equal.equals(saved.threadContexts, previous?.threadContexts) ||
        !Equal.equals(saved.environmentContexts, previous?.environmentContexts) ||
        !Equal.equals(saved.replyTo, previous?.replyTo))
    ) {
      // A send and the next edit can both precede this tab's first deferred write.
      return draft && persistedComposerDraftHasUserContent(draft) ? null : saved;
    }
    return draft;
  }
  const local = draft ?? emptyDraft;
  const before = previous ?? emptyDraft;
  const other = saved ?? emptyDraft;
  const fields = mergeTabRecord<unknown>(other, local, before);
  const files = mergeTabItems(other.files, local.files, before.files);
  const attachments = mergeTabItems(other.attachments, local.attachments, before.attachments);
  const prompt = mergeDraftContexts(local, before, other, fields, files, attachments);
  if (prompt === null) return null;
  if (files.length === 0) delete fields.files;
  const merged = {
    ...fields,
    prompt,
    attachments,
    ...(files.length > 0 && { files }),
  };
  return Equal.equals(merged, emptyDraft) ? undefined : merged;
}

/** Writes only what this tab changed since its last write over what other tabs saved since. */
export function mergeComposerDraftStates(
  stored: PersistedComposerDraftStoreState,
  local: PersistedComposerDraftStoreState,
  baseline: PersistedComposerDraftStoreState,
  cleared: ReadonlySet<string>,
  conflicts: Map<string, string>,
  override: { key: string; prompt: string } | undefined,
  mergedFileIds: Map<string, readonly string[]>,
): PersistedComposerDraftStoreState {
  // A provider can first appear in two tabs with different models. Merge at the
  // model key even when neither tab had an entry for this provider at load.
  const options = { ...stored.stickyOptionsByModelByProvider };
  const providers = new Set([
    ...Object.keys(local.stickyOptionsByModelByProvider ?? {}),
    ...Object.keys(baseline.stickyOptionsByModelByProvider ?? {}),
  ]);
  for (const key of providers) {
    const id = ProviderInstanceId.make(key);
    const models = mergeTabRecord(
      options[id],
      local.stickyOptionsByModelByProvider?.[id] ?? {},
      baseline.stickyOptionsByModelByProvider?.[id] ?? {},
    );
    if (Object.keys(models).length === 0) delete options[id];
    else options[id] = models;
  }
  const active =
    local.stickyActiveProvider === baseline.stickyActiveProvider
      ? stored.stickyActiveProvider
      : local.stickyActiveProvider;
  return {
    draftsByThreadKey: mergeTabRecord(
      stored.draftsByThreadKey,
      local.draftsByThreadKey,
      baseline.draftsByThreadKey,
      (draft, previous, saved, key) => {
        const overwrite = override?.key === key && override.prompt === (saved?.prompt ?? "");
        const current = overwrite
          ? { ...(saved ?? emptyDraft), prompt: previous?.prompt ?? "" }
          : saved;
        const merged = mergeDraftContent(
          draft,
          previous,
          current,
          cleared.has(key),
          overwrite,
          mergedFileIds.get(key),
        );
        if (merged !== null) {
          // Only a successful edit of this draft accepts files merged into its text.
          // Writing another thread must not acknowledge an unseen attachment.
          if (
            merged?.files &&
            merged.prompt === draft?.prompt &&
            !Equal.equals(merged.files, draft.files)
          ) {
            mergedFileIds.set(
              key,
              merged.files.map((file) => file.id),
            );
          } else mergedFileIds.delete(key);
          return merged;
        }
        conflicts.set(key, saved?.prompt ?? "");
        return saved;
      },
    ),
    draftThreadsByThreadKey: mergeTabRecord(
      stored.draftThreadsByThreadKey,
      local.draftThreadsByThreadKey,
      baseline.draftThreadsByThreadKey,
    ),
    logicalProjectDraftThreadKeyByLogicalProjectKey: mergeTabRecord(
      stored.logicalProjectDraftThreadKeyByLogicalProjectKey,
      local.logicalProjectDraftThreadKeyByLogicalProjectKey,
      baseline.logicalProjectDraftThreadKeyByLogicalProjectKey,
    ),
    stickyModelSelectionByProvider: mergeTabRecord(
      stored.stickyModelSelectionByProvider,
      local.stickyModelSelectionByProvider ?? {},
      baseline.stickyModelSelectionByProvider ?? {},
    ),
    stickyOptionsByModelByProvider: options,
    ...(active !== undefined ? { stickyActiveProvider: active } : {}),
  };
}

export function persistedComposerDraftHasUserContent(
  draft: PersistedComposerThreadDraftState,
): boolean {
  return (
    draft.prompt.trim().length > 0 ||
    draft.attachments.length > 0 ||
    (draft.files?.length ?? 0) > 0 ||
    (draft.terminalContexts?.length ?? 0) > 0 ||
    (draft.previewAnnotations?.length ?? 0) > 0 ||
    (draft.reviewComments?.length ?? 0) > 0 ||
    (draft.threadContexts?.length ?? 0) > 0 ||
    (draft.environmentContexts?.length ?? 0) > 0 ||
    draft.replyTo !== undefined
  );
}

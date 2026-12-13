import * as Equal from "effect/Equal";
import type {
  ComposerFileAttachment,
  ComposerImageAttachment,
  ComposerThreadDraftState,
  DraftThreadState,
} from "../composerDraftStore";

function sameItems<T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>) {
  return (
    left === right ||
    (left.length === right.length && left.every((item, index) => item === right[index]))
  );
}

type Attachment = ComposerImageAttachment | ComposerFileAttachment;

function sameAttachments(left: ReadonlyArray<Attachment>, right: ReadonlyArray<Attachment>) {
  // Uploads replace entries with server metadata while edits replace the file itself.
  return (
    left === right ||
    (left.length === right.length &&
      left.every((item, index) => item.id === right[index]?.id && item.file === right[index]?.file))
  );
}

export function composerDraftContentChanged(
  before: ComposerThreadDraftState | null | undefined,
  after: ComposerThreadDraftState | null | undefined,
): boolean {
  if (before === after) return false;
  if (!before || !after) return !!before !== !!after;
  return (
    before.prompt !== after.prompt ||
    before.replyTo !== after.replyTo ||
    !sameAttachments(before.images, after.images) ||
    !sameAttachments(before.files, after.files) ||
    !sameItems(before.terminalContexts, after.terminalContexts) ||
    !sameItems(before.previewAnnotations, after.previewAnnotations) ||
    !sameItems(before.reviewComments, after.reviewComments) ||
    !sameItems(before.threadContexts, after.threadContexts) ||
    !sameItems(before.environmentContexts, after.environmentContexts)
  );
}

export function composerSendSettingsChanged(
  before: ComposerThreadDraftState | null,
  after: ComposerThreadDraftState | null,
): boolean {
  const modelsChanged =
    before && after
      ? !Equal.equals(before.modelSelectionByProvider, after.modelSelectionByProvider)
      : Object.keys((before ?? after)?.modelSelectionByProvider ?? {}).length > 0;
  return (
    modelsChanged ||
    (before?.activeProvider ?? null) !== (after?.activeProvider ?? null) ||
    (before?.runtimeMode ?? null) !== (after?.runtimeMode ?? null) ||
    (before?.interactionMode ?? null) !== (after?.interactionMode ?? null)
  );
}

export function sameDraftWorkspace(
  left: DraftThreadState | null,
  right: DraftThreadState | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.environmentId === right.environmentId &&
    left.projectId === right.projectId &&
    left.branch === right.branch &&
    left.worktreePath === right.worktreePath &&
    left.envMode === right.envMode &&
    left.startFromOrigin === right.startFromOrigin &&
    left.checkoutPullRequest?.url === right.checkoutPullRequest?.url &&
    left.checkoutPullRequest?.branch === right.checkoutPullRequest?.branch &&
    (left.worktreeRepositories === right.worktreeRepositories ||
      (left.worktreeRepositories !== undefined &&
        right.worktreeRepositories !== undefined &&
        sameItems(left.worktreeRepositories, right.worktreeRepositories)))
  );
}

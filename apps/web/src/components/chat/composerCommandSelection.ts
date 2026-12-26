import { formatComposerModelMention } from "@liverary/client-runtime/composer-model-mentions";
import { serializeComposerFileLink } from "@liverary/shared/composerTrigger";
import { USAGE_LIMITS_COMMAND } from "@liverary/shared/usageLimits";
import type { EnvironmentId } from "@liverary/contracts";

import {
  type ComposerTrigger,
  extendReplacementRangeForTrailingSpace,
  isPathSuggestionCurrent,
} from "../../composer-logic";
import {
  type ComposerThreadTarget,
  composerDraftHasNonPromptContent,
  readComposerDraft,
  useComposerDraftStore,
} from "../../composerDraftStore";
import {
  environmentContextReference,
  reviewCommentContextReference,
  threadContextReference,
} from "../../lib/composerContextRecords";
import {
  environmentContextRecord,
  threadContextRecord,
} from "@liverary/shared/composerContextReferences";
import { formatInlineContextReference } from "@liverary/client-runtime/composer-editor/inline-context-references";
import { readThreadShell } from "../../state/entities";
import { buildPullRequestReferenceContext } from "../pullRequest/pullRequestDetail.logic";
import type { ComposerCommandItem } from "./ComposerCommandMenu";

/** Both pointer and keyboard selection must replace the live trigger before committing any action. */
export function applyComposerCommand(input: {
  item: ComposerCommandItem;
  trigger: ComposerTrigger;
  prompt: string;
  menuItems: ReadonlyArray<ComposerCommandItem>;
  environmentId: EnvironmentId;
  cwd: string | null;
  draftTarget: ComposerThreadTarget;
  attachmentTarget: ComposerThreadTarget;
  sideChatDisabled: boolean;
  openModelPicker: () => void;
  forkLatest?: (consume: () => boolean) => void;
  onFreshSession: (() => void) | undefined;
  onUsageLimitsCommand: (() => void) | undefined;
  replace: (
    start: number,
    end: number,
    text: string,
    options: {
      expectedText: string;
      focusEditorAfterReplace: boolean;
    },
  ) => boolean;
}) {
  const { item, trigger, prompt } = input;
  const replace = (text: string, focusEditorAfterReplace = true) => {
    // /side and /btw leave the rest of the prompt intact. A completion supplies its own space.
    const end =
      item.type === "slash-command"
        ? trigger.rangeEnd
        : extendReplacementRangeForTrailingSpace(prompt, trigger.rangeEnd, text);
    return input.replace(trigger.rangeStart, end, text, {
      expectedText: prompt.slice(trigger.rangeStart, end),
      focusEditorAfterReplace,
    });
  };

  switch (item.type) {
    case "slash-command":
      if (item.command === "model") {
        if (replace("", false)) input.openModelPicker();
      } else if (item.command === "clear") {
        if (replace("")) input.onFreshSession?.();
      } else if (item.command === "fork") {
        input.forkLatest?.(
          () =>
            !composerDraftHasNonPromptContent(readComposerDraft(input.draftTarget)) && replace(""),
        );
      } else if (!input.sideChatDisabled) {
        replace(`/${item.command} `);
      }
      return;
    case "provider-slash-command":
      if (
        item.command.name === USAGE_LIMITS_COMMAND.name &&
        input.onUsageLimitsCommand &&
        !composerDraftHasNonPromptContent(readComposerDraft(input.draftTarget))
      ) {
        if (replace("", false)) input.onUsageLimitsCommand();
      } else {
        replace(`/${item.command.name} `);
      }
      return;
    case "skill":
      replace(`$${item.skill.name} `);
      return;
    case "path":
      if (isPathSuggestionCurrent(item.searchTarget, trigger, input.environmentId, input.cwd)) {
        replace(`${serializeComposerFileLink(item.path)} `);
      }
      return;
    case "model":
      if (trigger.kind === "path")
        replace(`${formatComposerModelMention(item.instanceId, item.model)} `);
      return;
    case "pull-request": {
      if (
        trigger.kind !== "pull-request" ||
        !input.menuItems.some((candidate) => candidate.id === item.id)
      )
        return;
      const comment = buildPullRequestReferenceContext(item.pullRequest);
      if (replace(`${formatInlineContextReference(reviewCommentContextReference(comment))} `)) {
        useComposerDraftStore
          .getState()
          .addReviewComment(input.draftTarget, comment, { appendReference: false });
      }
      return;
    }
    case "thread": {
      if (trigger.kind !== "path") return;
      const shell = readThreadShell(item.thread);
      if (!shell) return;
      const record = threadContextRecord(item.thread, shell.title);
      if (replace(`${formatInlineContextReference(threadContextReference(record))} `)) {
        useComposerDraftStore
          .getState()
          .addThreadContexts(input.attachmentTarget, [record], { appendReference: false });
      }
      return;
    }
    case "environment": {
      if (trigger.kind !== "path") return;
      const record = environmentContextRecord(item.environmentId, item.label);
      if (replace(`${formatInlineContextReference(environmentContextReference(record))} `)) {
        useComposerDraftStore
          .getState()
          .addEnvironmentContexts(input.draftTarget, [record], { appendReference: false });
      }
      return;
    }
  }
}

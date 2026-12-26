import { EDITORS, type EditorId } from "@liverary/contracts/editor";

import { getLocalFileManagerName } from "~/lib/utils";
import { msg } from "gt-react";
import { m as koreanMessages } from "~/i18n/messages";

import type { MessageResolver } from "./i18n/messages";

const editorLabels = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

export function editorLabelForPlatform(
  editorId: EditorId,
  platform: string,
  resolve: MessageResolver = koreanMessages,
): string {
  if (editorId === "file-manager") {
    return getLocalFileManagerName(platform, resolve);
  }

  return editorLabels.get(editorId) ?? resolve(msg({ context: "noun, a code editor app" })`Editor`);
}

export function openInEditorMenuLabel(
  editorId: EditorId | null,
  resolve: MessageResolver = koreanMessages,
): string {
  return editorId === null || editorId === "file-manager"
    ? resolve(msg("Open in editor"))
    : resolve(
        msg`Open in ${{
          editor:
            editorLabels.get(editorId) ??
            resolve(msg({ context: "noun, a code editor app" })`Editor`),
        }}`,
      );
}

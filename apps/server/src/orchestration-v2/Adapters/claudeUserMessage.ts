import * as DocumentText from "../../provider/DocumentText.ts";
import { imageMimeTypeFromBytes } from "@liverary/shared/image";
import { type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  parseGoalCommand,
} from "@liverary/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure note filter.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import {
  planClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "../../provider/Drivers/ClaudeSkillDispatch.ts";
import { providerMessageTextWithAttachmentPaths } from "@liverary/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import {
  CLAUDE_ATTACHMENT_MAX_PAGES,
  type ClaudeAttachmentReservation,
} from "./claudeAttachmentBudget.ts";
import { field } from "../unknownField.ts";
import { CLAUDE_PROVIDER } from "./ClaudeAdapterSupport.ts";

const encodeClaudeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type ClaudeUserContent = SDKUserMessage["message"]["content"];
type ClaudeUserContentBlock = Exclude<ClaudeUserContent, string>[number];

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
type SupportedClaudeImageMimeType = (typeof SUPPORTED_CLAUDE_IMAGE_MIME_TYPES)[number];
const supportedClaudeImageMimeTypes = new Set<string>(SUPPORTED_CLAUDE_IMAGE_MIME_TYPES);

function isSupportedClaudeImageMimeType(
  mimeType: string,
): mimeType is SupportedClaudeImageMimeType {
  return supportedClaudeImageMimeTypes.has(mimeType);
}

export function makeClaudeUserMessage(input: {
  readonly text: string;
  readonly priority?: SDKUserMessage["priority"];
  readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
  readonly skillMentionsFrom?: number;
  readonly uuid?: SDKUserMessage["uuid"];
}): SDKUserMessage {
  // Claude expands a skill only when `/name` starts the last text block.
  // Keep the whole request before that block; see ClaudeSkillDispatch.
  const dispatch =
    input.skills === undefined
      ? undefined
      : planClaudeSkillDispatch(input.text, input.skills, input.skillMentionsFrom);
  // Claude runs `/goal` only when it opens the prompt, so a goal stays one block.
  const isGoalCommand = parseGoalCommand({ text: input.text }) !== null;
  return {
    type: "user",
    message: {
      role: "user",
      content: isGoalCommand
        ? (dispatch?.leadingText ?? input.text)
        : dispatch
          ? [
              ...(dispatch.leadingText === undefined
                ? []
                : [{ type: "text" as const, text: dispatch.leadingText }]),
              { type: "text" as const, text: dispatch.commandText },
            ]
          : input.text,
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  };
}

// Never decode streams just to enforce a provider limit. Only accept an explicit,
// uncompressed page tree whose /Count agrees with the visible page objects.
export function claudeRetainedBudget(entries: ReadonlyArray<object>) {
  let bytesUsed = 0;
  let pagesUsed = 0;
  for (const entry of entries) {
    const attachment = field(entry, "attachment");
    const content =
      field(attachment, "type") === "queued_command"
        ? field(attachment, "prompt")
        : field(entry, "type") === "user"
          ? field(field(entry, "message"), "content")
          : undefined;
    if (typeof content === "string") bytesUsed += Buffer.byteLength(encodeClaudeJson(content));
    if (!Array.isArray(content)) continue;
    const blocks = content.filter((block) => field(block, "type") !== "tool_result");
    if (blocks.length === 0) continue;
    bytesUsed += Buffer.byteLength(encodeClaudeJson(blocks));
    for (const block of blocks) {
      if (field(block, "type") !== "document") continue;
      const data = field(field(block, "source"), "data");
      const pages =
        typeof data === "string" ? estimateClaudePdfPages(Buffer.from(data, "base64")) : null;
      pagesUsed += pages ?? CLAUDE_ATTACHMENT_MAX_PAGES;
    }
  }
  return { bytesUsed, pagesUsed };
}

const estimateClaudePdfPages = (bytes: Buffer): number | null => {
  if (bytes.length > 20 * 1024 * 1024 || bytes.subarray(0, 5).toString() !== "%PDF-") return null;
  if (!bytes.subarray(-1024).includes("%%EOF")) return null;
  let pages = 0;
  let count = 0;
  let catalog = false;
  let pageTree = false;
  let previous = "";
  const delimiter = (byte: number) =>
    byte <= 32 || "()<>[]{}/%".includes(String.fromCharCode(byte));
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i]!;
    if (byte === 37) {
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (byte <= 32) {
      i++;
      continue;
    }
    if (previous === "/Type" && byte !== 47) return null;
    if (previous === "/Kids") {
      if (byte !== 91) return null;
      previous = "";
    }
    if (byte === 40) {
      let depth = 1;
      for (i++; i < bytes.length && depth > 0; i++) {
        if (bytes[i] === 92) i++;
        else if (bytes[i] === 40) depth++;
        else if (bytes[i] === 41) depth--;
      }
      if (depth !== 0) return null;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] !== 60) {
      i = bytes.indexOf(62, i + 1);
      if (i < 0) return null;
      i++;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] === 60) {
      i += 2;
      previous = "";
      continue;
    }
    if (delimiter(byte) && byte !== 47) {
      i++;
      continue;
    }
    const start = i++;
    while (i < bytes.length && !delimiter(bytes[i]!)) i++;
    if (i - start > 64) return null;
    const token = bytes.toString("latin1", start, i);
    if (token.includes("#") || ["/ObjStm", "/XRef", "/Encrypt", "/Prev"].includes(token))
      return null;
    if (token === "stream") {
      i = bytes.indexOf("endstream", i);
      if (i < 0) return null;
      i += 9;
      previous = "";
      continue;
    }
    if (previous === "/Type") {
      if (token === "/Page") pages++;
      if (token === "/Catalog") catalog = true;
      if (token === "/Pages") pageTree = true;
    }
    if (previous === "/Count") {
      if (!/^[1-9]\d{0,8}$/.test(token)) return null;
      let next = i;
      while (next < bytes.length) {
        if (bytes[next]! <= 32) next++;
        else if (bytes[next] === 37) {
          while (next < bytes.length && bytes[next] !== 10 && bytes[next] !== 13) next++;
        } else break;
      }
      // A second scalar is an indirect reference, not a direct page count.
      if (next < bytes.length && !delimiter(bytes[next]!)) return null;
      count = Math.max(count, Number(token));
    }
    previous = token;
  }
  return catalog && pageTree && pages > 0 && count === pages ? pages : null;
};

type ClaudeAppContext = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

// Digests keep the persisted record of delivered notes small; notes can be 16 KiB each.
const claudeAppContextDigests = (appContext: ClaudeAppContext): ReadonlyMap<string, string> =>
  new Map(
    appContext.map((entry) => [
      entry.key,
      NodeCrypto.createHash("sha256").update(entry.text).digest("base64url"),
    ]),
  );

// A slash command must open a plain-text prompt. Defer notes until the next regular turn.
export function withClaudeAppContext(
  message: SDKUserMessage,
  appContext: ClaudeAppContext,
  seen: ReadonlyMap<string, string> | undefined,
  reservation: ClaudeAttachmentReservation,
): {
  readonly message: SDKUserMessage;
  readonly appContextOffered: ReadonlyMap<string, string> | undefined;
} {
  const content = message.message.content;
  if (
    appContext.length === 0 ||
    (!message.client_composed && typeof content === "string" && /^\/[^\s/]*(?:\s|$)/u.test(content))
  ) {
    return { message, appContextOffered: undefined };
  }
  const digests = claudeAppContextDigests(appContext);
  const unseen = appContext.filter((entry) => seen?.get(entry.key) !== digests.get(entry.key));
  if (unseen.length === 0) return { message, appContextOffered: undefined };

  // MCP app notes are app-written, so quote them as untrusted input.
  const contextBlocks = unseen.map((entry) => {
    const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
    return {
      type: "text" as const,
      text: `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`,
    };
  });
  reservation.charge(Buffer.byteLength(encodeClaudeJson(contextBlocks)));
  return {
    appContextOffered: digests,
    message: {
      ...message,
      message: {
        ...message.message,
        content: [
          ...contextBlocks,
          ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
        ],
      },
    },
  };
}

export const makeClaudeUserMessageWithAttachments = Effect.fn("ClaudeUserMessage.withAttachments")(
  function* (input: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly priority?: SDKUserMessage["priority"];
    readonly uuid?: SDKUserMessage["uuid"];
    readonly attachmentsDir: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentReservation: ClaudeAttachmentReservation;
    readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
    readonly skillMentionsFrom?: number;
  }) {
    if (input.attachments.length === 0) {
      const message = makeClaudeUserMessage({
        text: input.text,
        ...(input.skills === undefined ? {} : { skills: input.skills }),
        ...(input.skillMentionsFrom === undefined
          ? {}
          : { skillMentionsFrom: input.skillMentionsFrom }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
        ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
      });
      const bytes = Buffer.byteLength(encodeClaudeJson(message.message.content));
      input.attachmentReservation.charge(bytes);
      return message;
    }

    const textWithAttachmentPaths = yield* providerMessageTextWithAttachmentPaths({
      text: input.text,
      attachments: input.attachments,
      resolveExtractedTextPath: (path) =>
        DocumentText.resolveExtractedTextPath(path).pipe(
          Effect.provideService(FileSystem.FileSystem, input.fileSystem),
        ),
      resolveAttachmentPath: (attachment) =>
        resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment }),
    });

    const dispatch =
      input.skills === undefined
        ? undefined
        : planClaudeSkillDispatch(textWithAttachmentPaths, input.skills, input.skillMentionsFrom);
    const content: Array<ClaudeUserContentBlock> = [];
    // Base64 adds a third to the payload. Leave room below Anthropic's 32 MB
    // request limit for text, instructions, and SDK framing. The SDK does not
    // expose document/context-window capabilities, so use the 100-page limit
    // that also applies to models with less than a 1M-token context window.
    if (dispatch?.leadingText !== undefined) {
      content.push({ type: "text", text: dispatch.leadingText });
    }

    // Reserve all text and actual image bytes before considering any document,
    // including images that follow it in attachment order.
    const images = new Map<number, ClaudeUserContentBlock>();
    const textBytes = Buffer.byteLength(
      encodeClaudeJson(
        dispatch
          ? [
              ...(dispatch.leadingText === undefined
                ? []
                : [{ type: "text", text: dispatch.leadingText }]),
              { type: "text", text: dispatch.commandText },
            ]
          : [{ type: "text", text: textWithAttachmentPaths }],
      ),
    );
    input.attachmentReservation.charge(textBytes);
    for (const [index, attachment] of input.attachments.entries()) {
      if (attachment.type !== "image") continue;
      if (!isSupportedClaudeImageMimeType(attachment.mimeType)) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Unsupported Claude image attachment type '${attachment.mimeType}'`,
        });
      }
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: input.attachmentsDir,
        attachment,
      });
      if (attachmentPath === null) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: CLAUDE_PROVIDER,
          detail: `Invalid attachment id '${attachment.id}'`,
        });
      }
      const bytes = yield* input.fileSystem.readFile(attachmentPath).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Failed to read attachment '${attachment.id}'`,
              reason: "attachment_unreadable",
              payload: cause,
            }),
        ),
      );
      const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
      if (retainedBytes > input.attachmentReservation.budget.remainingBytes) continue;
      input.attachmentReservation.charge(retainedBytes);
      const sniffedMimeType = imageMimeTypeFromBytes(bytes);
      const block: ClaudeUserContentBlock = {
        type: "image",
        source: {
          type: "base64",
          media_type:
            sniffedMimeType !== null && isSupportedClaudeImageMimeType(sniffedMimeType)
              ? sniffedMimeType
              : attachment.mimeType,
          data: Buffer.from(bytes).toString("base64"),
        },
      };
      images.set(index, block);
    }
    for (const [index, attachment] of input.attachments.entries()) {
      if (attachment.type === "file") {
        if (
          input.attachmentReservation.budget.remainingPages <= 0 ||
          attachment.mimeType.toLowerCase().split(";", 1)[0]?.trim() !== "application/pdf" ||
          ("source" in attachment && attachment.source?._tag === "pasted-text")
        )
          continue;
        const attachmentPath = resolveAttachmentPath({
          attachmentsDir: input.attachmentsDir,
          attachment,
        });
        if (attachmentPath === null) continue;
        const remainingBytes = Math.min(
          PROVIDER_SEND_TURN_MAX_FILE_BYTES,
          20 * 1024 * 1024,
          Math.floor(((input.attachmentReservation.budget.remainingBytes - 1024) * 3) / 4),
        );
        const info = yield* input.fileSystem
          .stat(attachmentPath)
          .pipe(Effect.orElseSucceed(() => null));
        if (info?.type !== "File" || Number(info.size) > remainingBytes || remainingBytes <= 0)
          continue;
        const bytes = yield* input.fileSystem
          .stream(attachmentPath, { bytesToRead: remainingBytes + 1 })
          .pipe(
            Stream.runCollect,
            Effect.map((chunks) => Buffer.concat(chunks)),
            Effect.orElseSucceed(() => null),
          );
        if (bytes === null || bytes.length > remainingBytes) continue;
        const pageCount = estimateClaudePdfPages(bytes);
        if (pageCount === null) {
          yield* Effect.logDebug("Claude PDF page count is unknown; keeping attachment path-only.");
          continue;
        }
        const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
        if (
          pageCount <= 0 ||
          pageCount > input.attachmentReservation.budget.remainingPages ||
          retainedBytes > input.attachmentReservation.budget.remainingBytes
        )
          continue;
        const block: ClaudeUserContentBlock = {
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") },
        };
        input.attachmentReservation.charge(retainedBytes, pageCount);
        content.push(block);
        continue;
      }
      const image = images.get(index);
      if (image !== undefined) content.push(image);
    }

    // Images must precede the command block for skill expansion.
    if (dispatch) {
      content.push({ type: "text", text: dispatch.commandText });
    } else if (textWithAttachmentPaths.length > 0) {
      content.push({ type: "text", text: textWithAttachmentPaths });
    }

    return {
      type: "user",
      message: {
        role: "user",
        content,
      },
      parent_tool_use_id: null,
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
    } satisfies SDKUserMessage;
  },
);

export function isClaudePromptUuid(value: string): value is NonNullable<SDKUserMessage["uuid"]> {
  return /^[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/.test(value);
}

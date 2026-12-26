import type { MessageId, ThreadId } from "@liverary/contracts/baseSchemas";
import { parseUrl } from "@liverary/shared/url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type ChatMessage, isImageAttachment } from "../../types";
import { collectUserMessageBlobPreviewUrls } from "../ChatView.logic";
import type { EnvironmentId } from "@liverary/contracts";

/**
 * Messages shown before the server echoes them. An acknowledged message leaves `messages` in the
 * render its ack arrives, so it never reappears even if the server later drops its row. Its blob
 * previews stay in `handoff` until the server's images load or the message is removed.
 */
export interface OptimisticUserMessages {
  readonly threadId: ThreadId;
  readonly environmentId: EnvironmentId;
  readonly messages: ChatMessage[];
  readonly handoff: ReadonlyMap<MessageId, ReadonlyArray<string | null>>;
}

export function emptyOptimisticUserMessages(
  threadId: ThreadId,
  environmentId: EnvironmentId,
): OptimisticUserMessages {
  return { threadId, environmentId, messages: [], handoff: new Map() };
}

/**
 * The view's state for `threadId`: the previous thread's messages are released when the thread
 * or environment changes, and acknowledged messages leave `messages`. Returns `state` when unchanged.
 */
export function reconcileOptimisticUserMessages(
  state: OptimisticUserMessages,
  threadId: ThreadId,
  acknowledgedIds: ReadonlySet<MessageId>,
  environmentId: EnvironmentId,
): OptimisticUserMessages {
  if (state.threadId !== threadId || state.environmentId !== environmentId) {
    return emptyOptimisticUserMessages(threadId, environmentId);
  }
  if (!state.messages.some((message) => acknowledgedIds.has(message.id))) return state;
  const messages: ChatMessage[] = [];
  const handoff = new Map(state.handoff);
  for (const message of state.messages) {
    if (!acknowledgedIds.has(message.id)) {
      messages.push(message);
      continue;
    }
    const previewUrls = (message.attachments ?? []).flatMap((attachment) =>
      attachment.type === "image" && isImageAttachment(attachment)
        ? [attachment.previewUrl?.startsWith("blob:") ? attachment.previewUrl : null]
        : [],
    );
    if (previewUrls.some((url) => url !== null)) handoff.set(message.id, previewUrls);
  }
  return { ...state, messages, handoff };
}

export type OptimisticMessageAction =
  | { readonly type: "add"; readonly message: ChatMessage }
  | { readonly type: "remove"; readonly messageId: MessageId };

/** A response for a thread the view has since left cannot change the current list. */
export function applyOptimisticUserMessagesAction(
  state: OptimisticUserMessages,
  threadId: ThreadId,
  action: OptimisticMessageAction,
  environmentId: EnvironmentId,
): OptimisticUserMessages {
  if (state.threadId !== threadId || state.environmentId !== environmentId) return state;
  if (action.type === "add") return { ...state, messages: [...state.messages, action.message] };
  const messages = state.messages.filter((message) => message.id !== action.messageId);
  return messages.length === state.messages.length ? state : { ...state, messages };
}

export function dropOptimisticHandoff(
  state: OptimisticUserMessages,
  threadId: ThreadId,
  messageId: MessageId,
  environmentId: EnvironmentId,
): OptimisticUserMessages {
  if (
    state.threadId !== threadId ||
    state.environmentId !== environmentId ||
    !state.handoff.has(messageId)
  ) {
    return state;
  }
  const handoff = new Map(state.handoff);
  handoff.delete(messageId);
  return { ...state, handoff };
}

/** Track local URLs at send time, then release them only after the view commits or leaves. */
export function createOptimisticBlobPreviews() {
  const owners = new Map<string, { threadId: ThreadId; environmentId: EnvironmentId }>();
  const revokeUnused = (
    threadId: ThreadId,
    environmentId: EnvironmentId,
    retained?: ReadonlySet<string>,
  ) => {
    for (const [url, owner] of owners) {
      if (
        owner.threadId !== threadId ||
        owner.environmentId !== environmentId ||
        retained?.has(url)
      )
        continue;
      owners.delete(url);
      URL.revokeObjectURL(url);
    }
  };
  return {
    track(threadId: ThreadId, message: ChatMessage, environmentId: EnvironmentId) {
      for (const url of collectUserMessageBlobPreviewUrls(message)) {
        owners.set(url, { threadId, environmentId });
      }
    },
    reconcile(state: OptimisticUserMessages) {
      if (owners.size === 0) return;
      const retained = new Set(state.messages.flatMap(collectUserMessageBlobPreviewUrls));
      for (const urls of state.handoff.values()) {
        for (const url of urls) if (url !== null) retained.add(url);
      }
      revokeUnused(state.threadId, state.environmentId, retained);
    },
    revokeThread(threadId: ThreadId, environmentId: EnvironmentId) {
      revokeUnused(threadId, environmentId);
    },
  };
}

// Server asset URLs carry a signed token, so the error keeps only where the image was loaded from.
class ImagePreloadError extends Schema.TaggedError<ImagePreloadError>()("ImagePreloadError", {
  protocol: Schema.String,
  host: Schema.String,
}) {
  static fromUrl(url: string) {
    const parsed = parseUrl(url, globalThis.location?.href);
    return new ImagePreloadError({ protocol: parsed?.protocol ?? "", host: parsed?.host ?? "" });
  }
}

const preloadImage = Effect.fn("optimisticUserMessages.preloadImage")(function* (url: string) {
  yield* Effect.callback<void, ImagePreloadError>((resume) => {
    const image = new Image();
    image.addEventListener("load", () => resume(Effect.void), { once: true });
    image.addEventListener("error", () => resume(Effect.fail(ImagePreloadError.fromUrl(url))), {
      once: true,
    });
    image.src = url;
    return Effect.sync(() => {
      image.src = "";
    });
  });
});

// A failed load keeps the local preview until the thread is left.
const handoffPreloadAtom = Atom.family((key: string) => {
  const serverUrls = JSON.parse(key) as string[];
  return Atom.make(
    typeof Image === "undefined"
      ? Effect.never
      : Effect.forEach(serverUrls, preloadImage, { concurrency: "unbounded", discard: true }),
  );
});

// Each handoff preloads in its own atom, so changing the set does not restart the rest.
export const loadedHandoffMessageIdsAtom = Atom.family((key: string) => {
  const preloads = JSON.parse(key) as Array<[MessageId, string[]]>;
  return Atom.make((get) =>
    preloads.flatMap(([messageId, serverUrls]) =>
      AsyncResult.isSuccess(get(handoffPreloadAtom(JSON.stringify(serverUrls)))) ? [messageId] : [],
    ),
  );
});

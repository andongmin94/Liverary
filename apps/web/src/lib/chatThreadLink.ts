import type { EnvironmentId } from "@liverary/contracts";
import { parseThreadLinkHref } from "@liverary/shared/threadLinks";
import { readPreparedConnection } from "../state/session";

// A thread route on this page's origin or the message's own server.
export const parseChatThreadLinkHref = (href: string, environmentId: EnvironmentId | null) =>
  parseThreadLinkHref(href, [
    window.location.origin,

    ...(environmentId ? [readPreparedConnection(environmentId)?.httpBaseUrl ?? ""] : []),
  ]);

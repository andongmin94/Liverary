import type { ProviderDriverKind } from "@liverary/contracts";
import { T } from "gt-react";

/** What turning on usage access lets Liverary read for this agent. Keep in step with its usage reader. */
export function UsageAccessReads({ driver }: { readonly driver: ProviderDriverKind }) {
  switch (driver) {
    case "claudeAgent":
      return (
        <T>
          Reads its session history, and its sign-in to match limits to your account and ask
          Anthropic for your reset credits.
        </T>
      );
    case "antigravity":
      return <T>Reads its conversation history, and its sign-in to ask Google for your limits.</T>;
    default:
      return <T>Reads its session history.</T>;
  }
}

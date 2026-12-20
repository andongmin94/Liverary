import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

export type ConnectionWakeup =
  | "application-active"
  | "application-active-long"
  | "credentials-changed"
  | "network-changed";

export function resetsRetryBackoff(reason: ConnectionWakeup): boolean {
  return (
    reason === "application-active" ||
    reason === "application-active-long" ||
    reason === "network-changed"
  );
}

// A resume from suspension leaves freshness to the supervisor's probe: a socket that answers it has
// delivered every earlier update, and a socket that fails it is replaced, which resubscribes.
export function shouldResubscribeAfterWakeup(reason: ConnectionWakeup): boolean {
  return reason === "application-active";
}

export class ConnectionWakeups extends Context.Service<
  ConnectionWakeups,
  {
    readonly changes: Stream.Stream<ConnectionWakeup>;
  }
>()("@liverary/client-runtime/connection/wakeups/ConnectionWakeups") {}

const make = (service: ConnectionWakeups["Service"]) => ConnectionWakeups.of(service);

export const layer = (service: ConnectionWakeups["Service"]) =>
  Layer.succeed(ConnectionWakeups, make(service));

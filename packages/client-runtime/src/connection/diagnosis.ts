import * as DateTime from "effect/DateTime";
import { presentConnectionState } from "./presentation.ts";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import type { ConnectionHop, SupervisorConnectionState } from "./model.ts";

export type ConnectionHopResult = "ok" | "failed" | "unchecked";

export interface ConnectionDiagnosisHop {
  readonly hop: ConnectionHop;
  readonly label: string;
  readonly result: ConnectionHopResult;
}

export interface ConnectionDiagnosis {
  readonly headline: string;
  readonly retryAttempt: number | null;
  readonly hops: ReadonlyArray<ConnectionDiagnosisHop>;
  readonly steps: ReadonlyArray<string>;
  readonly facts: ReadonlyArray<readonly [label: string, value: string]>;
}

export interface ConnectionDiagnosisInput {
  readonly hostLabel: string;
  readonly state: SupervisorConnectionState;
  readonly clientVersion?: string | undefined;
  readonly serverVersion?: string | null | undefined;
}

function connectionGuidance(
  host: string,
  failure: SupervisorConnectionState["lastFailure"],
  resolve: M,
) {
  if (failure?._tag === "ConnectionBlockedError") {
    switch (failure.failureCause) {
      case "session_expired":
        return {
          headline: resolve(msg`This device's session on ${{ host }} expired`),
          steps: [
            resolve(
              msg`This device's session on ${{ host }} expired. Pair it again with a new pairing link from ${{ host }}.`,
            ),
          ],
        };
      case "session_revoked":
        return {
          headline: resolve(msg`This device's access to ${{ host }} was revoked`),
          steps: [
            resolve(
              msg`This device's access to ${{ host }} was revoked. Pair it again with a new pairing link from ${{ host }}.`,
            ),
          ],
        };
      case "missing_credential":
        return {
          headline: resolve(msg`Liverary on ${{ host }} did not receive this device's sign-in`),
          steps: [
            resolve(
              msg`Check whether a reverse proxy in front of ${{ host }} is stripping the Authorization header, or pair this device again with a new pairing link from ${{ host }}.`,
            ),
          ],
        };
    }
  }
  if (failure?.reason === "permission") {
    return {
      headline: resolve(msg`This device does not have permission to access ${{ host }}`),
      steps: [
        resolve(
          msg`This device's sign-in to ${{ host }} does not grant the required access. Pair it again with a pairing link from ${{ host }} that grants the needed permissions.`,
        ),
      ],
    };
  }
  if (failure?.reason === "authentication") {
    return {
      headline: resolve(msg`Liverary on ${{ host }} did not accept this device`),
      steps: [
        resolve(
          msg`This device's sign-in to ${{ host }} expired or was revoked. Pair it again with a new pairing link from ${{ host }}.`,
        ),
      ],
    };
  }
  return {
    headline: resolve(msg`Liverary on ${{ host }} did not answer`),
    steps: [
      resolve(msg`Make sure Liverary is running on ${{ host }}.`),
      resolve(msg("Retry. If it keeps failing, copy the diagnostics.")),
    ],
  };
}

/** Describes a failure on this device or the environment it connects to. */
export function presentConnectionDiagnosis(
  input: ConnectionDiagnosisInput,
  resolve: M = mSource,
): ConnectionDiagnosis | null {
  const { hostLabel: host, state } = input;
  const failure = state.lastFailure;
  const offline = state.network === "offline" || state.phase === "offline";
  if (!offline && failure === null) return null;
  const outdated =
    failure?._tag === "ConnectionBlockedError" && failure.serverUpdateRequired === true;
  const hop: ConnectionHop = offline ? "device" : outdated ? "server" : (failure?.hop ?? "server");
  const { headline, steps } = offline
    ? {
        headline: resolve(msg("This device is offline")),
        steps: [
          resolve(msg("Connect this device to the internet. Liverary reconnects on its own.")),
        ],
      }
    : outdated
      ? {
          headline: resolve(msg`${{ host }} runs an older Liverary`),
          steps: [resolve(msg`Update Liverary on ${{ host }}.`)],
        }
      : hop === "device"
        ? {
            headline: resolve(msg("This device could not prepare the connection")),
            steps: [
              resolve(msg("Restart Liverary on this device.")),
              resolve(
                msg`If it keeps failing, remove ${{ host }} from this device and add it again.`,
              ),
            ],
          }
        : connectionGuidance(host, failure, resolve);
  const hops: ReadonlyArray<ConnectionDiagnosisHop> = [
    {
      hop: "device",
      label: resolve(msg("This device")),
      result:
        hop === "device" ? "failed" : failure?.hop !== undefined || outdated ? "ok" : "unchecked",
    },
    {
      hop: "server",
      label: resolve(msg`Liverary on ${{ host }}`),
      result: hop === "server" ? "failed" : "unchecked",
    },
  ];
  const facts: Array<readonly [string, string]> = [];
  const add = (label: string, value: string | number | null | undefined) => {
    if (value !== null && value !== undefined && value !== "") facts.push([label, String(value)]);
  };
  add(
    resolve(msg({ context: "diagnostics field label" })`Cause`),
    offline
      ? "offline"
      : outdated
        ? "outdated"
        : failure?._tag === "ConnectionBlockedError"
          ? (failure.failureCause ?? failure.reason)
          : failure?.reason,
  );
  add(resolve(msg("HTTP status")), failure?.httpStatus);
  add(
    resolve(msg({ context: "diagnostics field label" })`Attempts`),
    state.attempt > 0 ? state.attempt : null,
  );
  add(
    resolve(msg("Next retry")),
    state.retryAt === null ? null : DateTime.formatIso(DateTime.makeUnsafe(state.retryAt)),
  );
  add(
    resolve(msg({ context: "diagnostics field label" })`Route`),
    resolve(msg({ context: "connection route" })`Direct`),
  );
  add(resolve(msg("App version")), input.clientVersion);
  add(resolve(msg("Host version")), input.serverVersion);
  add(resolve(msg({ context: "diagnostics field label" })`Error`), failure?.detail);
  add(resolve(msg("Trace ID")), failure?.traceId);
  return {
    headline,
    retryAttempt:
      presentConnectionState(input.state).phase === "reconnecting" ? input.state.attempt : null,
    hops,
    steps,
    facts,
  };
}

const HOP_MARK = { ok: "ok", failed: "FAILED", unchecked: "not checked" } as const;

/** One plain-text block for bug reports. */
export function connectionDiagnosisText(hostLabel: string, diagnosis: ConnectionDiagnosis): string {
  return [
    `Liverary connection to ${hostLabel}: ${diagnosis.headline}`,
    "",
    ...diagnosis.hops.map((hop) => `${hop.label}: ${HOP_MARK[hop.result]}`),
    "",
    ...diagnosis.facts.map(([label, value]) => `${label}: ${value}`),
  ].join("\n");
}

import * as Effect from "effect/Effect";
import * as ProviderAdapter from "@liverary/provider-core/server/ProviderAdapter";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { brokenRuntimeError } from "../../provider/providerCompatibility.ts";
import { buildCodexInitializeParams } from "../../provider/CodexProvider.ts";
import { parseSemver } from "@liverary/shared/semver";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "@liverary/shared/mcpApp";
import type { ServerProviderCompatibilityAdvisory } from "@liverary/contracts/server";
import {
  CODEX_DRIVER_KIND as CODEX_PROVIDER,
  type CodexAppServerClientFactoryShape,
  type CodexAppServerClientOpenInput,
} from "./CodexAdapterSupport.ts";

// Initialize normally answers in under a second; leave room for a slow first launch.
const CODEX_INITIALIZE_TIMEOUT = "30 seconds";
const CODEX_CLIENT_CAPABILITIES = {
  experimentalApi: true,
  optOutNotificationMethods: ["turn/diff/updated"],
  extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } },
} as const;
// Session setup and turn start requests answer promptly; silence this long means a wedged app-server.
export const CODEX_APP_SERVER_REQUEST_DEADLINE = "2 minutes";

class CodexAppServerUnresponsiveError extends Schema.TaggedError<
  CodexAppServerUnresponsiveError,
  { readonly brand: unique symbol }
>()("CodexAppServerUnresponsiveError", { method: Schema.String }) {
  override get message() {
    return `Codex app-server did not answer ${this.method} within ${CODEX_APP_SERVER_REQUEST_DEADLINE}.`;
  }
}

class CodexAppServerRetiredError extends Schema.TaggedError<
  CodexAppServerRetiredError,
  { readonly brand: unique symbol }
>()("CodexAppServerRetiredError", {}) {
  override get message() {
    return "Codex app-server was retired and accepts no new work.";
  }
}
export interface CodexHandshakeOptions {
  readonly instanceId: CodexAppServerClientOpenInput["instanceId"];
  readonly compatibility?: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
}

export const makeCodexAppServerLifecycle = Effect.fn("CodexAdapter.makeAppServerLifecycle")(
  function* (
    client: Effect.Success<ReturnType<CodexAppServerClientFactoryShape["open"]>>,
    providerSessionId: CodexAppServerClientOpenInput["providerSessionId"],
    adapterOptions: CodexHandshakeOptions,
  ) {
    const scope = yield* Scope.Scope;
    // Codex 0.171 began keeping additionalContext in the compacted history; restoring it there duplicates it.
    let compactionKeepsAdditionalContext = false;
    let supportsRestartSteerReceipts = false;
    let supportsCompactionThreshold = false;
    let supportsMcpToolRefresh = false;
    const events = yield* Queue.unbounded<
      ProviderAdapter.ProviderAdapterEvent,
      ProviderAdapter.ProviderAdapterEventStreamError
    >();
    const initialized = yield* Ref.make(false);
    // After a timeout the session is retiring; waiters must not re-send to the hung app-server.
    const initializeTimeout = yield* Ref.make<
      ProviderAdapter.ProviderAdapterEventStreamError | undefined
    >(undefined);
    // Codex rejects a second initialize on the shared app-server.
    const initializePermit = yield* Semaphore.make(1);
    let programReplaced = Effect.succeed(false);
    const ensureInitialized = initializePermit.withPermit(
      Effect.gen(function* () {
        const alreadyInitialized = yield* Ref.get(initialized);
        if (alreadyInitialized) {
          return;
        }
        const timedOut = yield* Ref.get(initializeTimeout);
        if (timedOut !== undefined) return yield* timedOut;

        const userAgent = yield* client
          .request("initialize", {
            clientInfo: buildCodexInitializeParams().clientInfo,
            capabilities: CODEX_CLIENT_CAPABILITIES,
          })
          .pipe(
            Effect.map((response) => response.userAgent),
            Effect.catchTags({
              // Interruption can leave Codex initialized before the local flag is set.
              CodexAppServerRequestError: (error) =>
                error.code === -32600 && error.errorMessage === "Already initialized"
                  ? Effect.succeed(null)
                  : Effect.fail(error),
            }),
            // A hung app-server never answers, and every thread on this shared
            // session waits behind the permit. Failing the event stream retires
            // the session, so the next turn spawns a fresh app-server.
            Effect.timeoutOrElse({
              duration: CODEX_INITIALIZE_TIMEOUT,
              orElse: () => {
                const error = new ProviderAdapter.ProviderAdapterEventStreamError({
                  driver: CODEX_PROVIDER,
                  providerSessionId,
                  cause: `Codex app-server did not answer initialize within ${CODEX_INITIALIZE_TIMEOUT}.`,
                });
                return Ref.set(initializeTimeout, error).pipe(
                  Effect.andThen(Queue.fail(events, error)),
                  Effect.andThen(Effect.fail(error)),
                );
              },
            }),
          );
        const version = userAgent && /\/(\S+)/u.exec(userAgent)?.[1];
        const parsedVersion = version ? parseSemver(version) : null;
        if (parsedVersion) {
          compactionKeepsAdditionalContext = parsedVersion.major > 0 || parsedVersion.minor >= 171;
          supportsRestartSteerReceipts = parsedVersion.major > 0 || parsedVersion.minor >= 166;
          // The first 0.163 prereleases still take only a boolean.
          supportsCompactionThreshold =
            parsedVersion.major > 0 ||
            parsedVersion.minor > 163 ||
            (parsedVersion.minor === 163 && parsedVersion.prerelease.length === 0);
          // Older Codex warns about the unknown feature, or fails the thread under --strict-config.
          supportsMcpToolRefresh =
            parsedVersion.major > 0 ||
            parsedVersion.minor > 164 ||
            (parsedVersion.minor === 164 && parsedVersion.prerelease.length === 0);
        }
        const advisory =
          version && adapterOptions.compatibility
            ? yield* adapterOptions.compatibility(version)
            : undefined;
        const refused =
          version &&
          brokenRuntimeError({
            instanceId: adapterOptions.instanceId,
            name: "Codex",
            version,
            advisory,
          });
        if (refused) return yield* refused;
        yield* client.notify("initialized", undefined);
        // Nothing waits for this lookup. Until it ends, the program counts as not replaced.
        if (client.watchProgram !== undefined) {
          yield* client.watchProgram.pipe(
            Effect.map((check) => {
              programReplaced = check;
            }),
            Effect.forkIn(scope),
          );
        }
        yield* Ref.set(initialized, true);
      }),
    );
    // A failed open is discarded, so the next turn spawns the updated binary.
    if (adapterOptions.compatibility !== undefined) yield* ensureInitialized;
    // Failing the event stream makes the session manager release this app-server.
    // Queue.fail lets readers take items already buffered before they see the failure.
    // Buffered events drain before the session manager drops this runtime; refuse work meanwhile.
    let retired = false;
    const retireAppServer = (cause: unknown) =>
      Effect.suspend(() => {
        retired = true;
        return Queue.fail(
          events,
          new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: CODEX_PROVIDER,
            providerSessionId,
            cause,
          }),
        );
      });
    const rejectIfRetired = Effect.suspend(() =>
      retired ? Effect.fail(new CodexAppServerRetiredError()) : Effect.void,
    );
    yield* client.awaitTermination.pipe(Effect.catch(retireAppServer), Effect.forkScoped);
    // The outcome of an unanswered request is unknown, so it fails rather than retries.
    const withAppServerDeadline =
      (method: string) =>
      <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.timeoutOrElse({
            duration: CODEX_APP_SERVER_REQUEST_DEADLINE,
            orElse: () => {
              const error = new CodexAppServerUnresponsiveError({ method });
              return retireAppServer(error).pipe(Effect.andThen(Effect.fail(error)));
            },
          }),
        );
    return {
      events,
      ensureInitialized,
      withAppServerDeadline,
      rejectIfRetired,
      get retired() {
        return retired;
      },
      get programReplaced() {
        return programReplaced;
      },
      get compactionKeepsAdditionalContext() {
        return compactionKeepsAdditionalContext;
      },
      get supportsRestartSteerReceipts() {
        return supportsRestartSteerReceipts;
      },
      get supportsCompactionThreshold() {
        return supportsCompactionThreshold;
      },
      get supportsMcpToolRefresh() {
        return supportsMcpToolRefresh;
      },
    };
  },
);

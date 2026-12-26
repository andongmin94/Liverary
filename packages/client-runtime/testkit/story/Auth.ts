import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { FakeHost } from "../FakeHost.ts";
import { doStep } from "./Actors.ts";
import type { HostRef, StoryStep } from "./Runner.ts";
export const Auth = {
  setIdentity(
    ref: HostRef,
    environmentId: EnvironmentId | string | null,
    options?: { readonly origin?: string },
  ): StoryStep {
    return doStep(
      `set identity for ${options?.origin ?? ref.environmentId} -> ${environmentId ?? "original"}`,
      (state) => {
        const host = state.host(ref);
        const nextId =
          environmentId === null
            ? ref.environmentId
            : typeof environmentId === "string"
              ? EnvironmentId.make(environmentId)
              : environmentId;
        if (options?.origin !== undefined) {
          host.endpointBehavior(options.origin).descriptorOverride =
            environmentId === null ? null : { ...host.descriptor, environmentId: nextId };
        } else {
          host.descriptor = { ...host.descriptor, environmentId: nextId };
        }
      },
    );
  },

  setHostFault(
    ref: HostRef,
    patch: {
      readonly wsTicket?: Parameters<FakeHost["setWebSocketTicketFault"]>[0];
      readonly tokenExchange?: Parameters<FakeHost["setTokenExchangeBehavior"]>[0];
    },
  ): StoryStep {
    return doStep(`configure host auth fault on ${ref.environmentId}`, (state) => {
      const host = state.host(ref);
      if (patch.wsTicket !== undefined) host.setWebSocketTicketFault(patch.wsTicket);
      if (patch.tokenExchange !== undefined) host.setTokenExchangeBehavior(patch.tokenExchange);
    });
  },
};

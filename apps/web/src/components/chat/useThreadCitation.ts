import { type ScopedThreadRef } from "@liverary/contracts";
import { scopedThreadKey } from "@liverary/client-runtime/environment";
import { useLocation } from "@tanstack/react-router";
import {
  assistantCitationFromLocation,
  selectAssistantCitationHref,
  selectAssistantCitationKey,
  useSideChatCitationReveal,
} from "../../lib/assistantCitationNavigation";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import type { AssistantCitationRequest } from "./AssistantCitationSource";
import { useCitedHistory } from "./citationProcedure";

export function useThreadCitation(
  routeThreadRef: ScopedThreadRef,
  { embedded, poppedOut }: { readonly embedded: boolean; readonly poppedOut: boolean },
) {
  const { environmentId, threadId } = routeThreadRef;
  const routeThreadKey = scopedThreadKey(routeThreadRef);
  // Selects a quote link's location only: any other navigation would render the outgoing
  // thread once more before the route's params change.
  const routeCitationHref = useLocation({ select: selectAssistantCitationHref });
  const routeCitationKey = useLocation({ select: selectAssistantCitationKey });
  // A pop-out's quote is its own: the URL belongs to the main window.
  const popoutCitation = useThreadPopoutStore((state) =>
    poppedOut ? state.citations[routeThreadKey] : undefined,
  );
  const routeCitation =
    routeCitationHref === null ? null : assistantCitationFromLocation(routeCitationHref);
  const locationCitation = poppedOut ? (popoutCitation?.citation ?? null) : routeCitation;
  const citationActivation = poppedOut
    ? (popoutCitation?.activation ?? "")
    : (routeCitationKey ?? routeCitationHref ?? "");
  const citationRequest = (
    locationCitation &&
    locationCitation.environmentId === environmentId &&
    locationCitation.threadId === threadId
      ? { citation: locationCitation, key: citationActivation }
      : null
  ) as AssistantCitationRequest | null;
  useSideChatCitationReveal(
    embedded || poppedOut ? null : routeThreadRef,
    locationCitation,
    citationActivation,
  );
  const citationHistory = useCitedHistory(citationRequest);
  return { citationRequest, citationHistory };
}

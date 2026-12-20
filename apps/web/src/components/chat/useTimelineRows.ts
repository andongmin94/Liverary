import { useLocale, useMessages } from "gt-react";
import { useState } from "react";
import type { MessageResolver } from "../../i18n/messages";
import {
  computeStableMessagesTimelineRows,
  type MessagesTimelineRowsInput,
  sameRowsInput,
  deriveMessagesTimelineRowsWithState,
  type StableMessagesTimelineRowsState,
} from "./MessagesTimeline.logic";
import type { HandoffTimelineRun } from "@liverary/client-runtime/handoff";

const EMPTY_TIMELINE_RUNS: ReadonlyArray<HandoffTimelineRun> = [];

function createHandoffRunsProjector() {
  let source: ReadonlyArray<HandoffTimelineRun> | null = null;
  let value: ReadonlyArray<HandoffTimelineRun> = EMPTY_TIMELINE_RUNS;
  return (runs: ReadonlyArray<HandoffTimelineRun>): ReadonlyArray<HandoffTimelineRun> => {
    if (source === runs) return value;
    const changed =
      runs.length !== value.length ||
      runs.some((run, index) => {
        const previous = value[index];
        return (
          previous === undefined ||
          previous.id !== run.id ||
          previous.providerInstanceId !== run.providerInstanceId ||
          previous.ordinal !== run.ordinal ||
          previous.modelSelection.instanceId !== run.modelSelection.instanceId ||
          previous.modelSelection.model !== run.modelSelection.model
        );
      });
    if (changed) {
      value = runs.map((run) => ({
        id: run.id,
        ordinal: run.ordinal,
        providerInstanceId: run.providerInstanceId,
        modelSelection: run.modelSelection,
      }));
    }
    source = runs;
    return value;
  };
}

interface TimelineRowsEntry {
  readonly identity: string;
  readonly locale: string;
  readonly projection: ReturnType<typeof deriveMessagesTimelineRowsWithState>;
  readonly stable: StableMessagesTimelineRowsState;
}

function createRowsProjector() {
  let current: TimelineRowsEntry | undefined;
  // Retain derived rows only while their exact timelineEntries array stays alive.
  const cachedByEntries = new WeakMap<
    MessagesTimelineRowsInput["timelineEntries"],
    TimelineRowsEntry
  >();
  return (
    identity: string,
    locale: string,
    input: MessagesTimelineRowsInput,
    resolve: MessageResolver,
  ) => {
    if (current?.identity !== identity) {
      if (current && current.projection.input.timelineEntries.length > 0) {
        cachedByEntries.set(current.projection.input.timelineEntries, current);
      }
      current = cachedByEntries.get(input.timelineEntries);
    }
    const previous =
      current?.identity === identity && current.locale === locale ? current : undefined;
    if (previous && sameRowsInput(previous.projection.input, input)) return previous.stable;
    const projection = deriveMessagesTimelineRowsWithState(
      input,
      previous?.projection ?? null,
      resolve,
    );
    const stable =
      projection.rows === previous?.projection.rows
        ? previous.stable
        : computeStableMessagesTimelineRows(projection.rows, previous?.stable);
    current = { identity, locale, projection, stable };
    return stable;
  };
}

/**
 * Rows derived from the previous projection of the same list, so a streamed
 * text update patches its message rows instead of deriving every row again.
 */
export function useIncrementalTimelineRows(
  identity: string,
  input: MessagesTimelineRowsInput,
  runs: ReadonlyArray<HandoffTimelineRun>,
) {
  // Keyed on the locale: without a GTProvider, useMessages() returns a new function every render.
  const locale = useLocale();
  const resolve = useMessages();
  const [project] = useState(createRowsProjector);
  const [projectRuns] = useState(createHandoffRunsProjector);
  const stable = project(identity, locale, { ...input, locale }, resolve);
  return {
    rows: stable.result,
    handoffRuns: projectRuns(stable.hasHandoff ? runs : EMPTY_TIMELINE_RUNS),
  };
}

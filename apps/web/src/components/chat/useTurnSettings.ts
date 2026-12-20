import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@liverary/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@liverary/client-runtime/state/shell";
import type { RuntimeMode } from "@liverary/contracts";
import { AsyncResult } from "effect/reactivity";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";

export type PersistThreadSettingsForNextTurn = (
  createdAt: string,
) => Promise<AtomCommandResult<void, unknown>>;

export function useTurnSettings({
  serverThread,
  runtimeMode,
  branch,
}: {
  readonly serverThread: Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "branch" | "runtimeMode" | "interactionMode"
  > | null;
  readonly runtimeMode: RuntimeMode;
  readonly branch: string | undefined;
}) {
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const setThreadRuntimeMode = useOrchestrationCommand(threadEnvironment.setRuntimeMode, {
    reportFailure: false,
  });
  const setThreadInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  // A send, resume or standalone command must use the thread that started the action,
  // even if another route has opened by the time the first write finishes.
  const persistThreadSettingsForNextTurn: PersistThreadSettingsForNextTurn = async (createdAt) => {
    if (!serverThread) return AsyncResult.success(undefined);
    const { environmentId, id: threadId } = serverThread;
    if (branch && branch !== serverThread.branch) {
      const result = await updateThreadMetadata({
        environmentId,
        input: { threadId, branch, worktreePath: null },
      });
      if (result._tag === "Failure") return mapAtomCommandResult(result, () => undefined);
    }
    if (runtimeMode !== serverThread.runtimeMode) {
      const result = await setThreadRuntimeMode({
        environmentId,
        input: { threadId, runtimeMode, createdAt },
      });
      if (result._tag === "Failure") return mapAtomCommandResult(result, () => undefined);
    }
    if (serverThread.interactionMode !== DEFAULT_INTERACTION_MODE) {
      return mapAtomCommandResult(
        await setThreadInteractionMode({
          environmentId,
          input: { threadId, interactionMode: DEFAULT_INTERACTION_MODE, createdAt },
        }),
        () => undefined,
      );
    }
    return AsyncResult.success(undefined);
  };
  return { updateThreadMetadata, persistThreadSettingsForNextTurn };
}

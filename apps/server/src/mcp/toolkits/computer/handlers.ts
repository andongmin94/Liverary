import {
  type ComputerActionInput,
  ComputerUnavailableError,
  OrchestratorMcpFailure,
  type ThreadId,
} from "@liverary/contracts";
import * as Effect from "effect/Effect";

import * as ComputerService from "../../../computer/ComputerService.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller } from "../../threadAccess.ts";
import {
  ComputerActionToolkit,
  ComputerGetStateToolkit,
  ComputerStandardToolkit,
} from "./tools.ts";

const access = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.requireThreadMcpCapability("computer").pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line liverary/require-error-cause -- tool failure is encoded to the agent; this instruction replaces the capability denial
        new ComputerUnavailableError({
          message:
            "Computer access is unavailable to this caller. Enable agent computer access in Settings > Browser > Computer control for the local Windows desktop, then start a new agent session.",
        }),
    ),
  );
  return { threadId: scope.thread.threadId, service: yield* ComputerService.ComputerService };
});

const REFUSED = {
  asked: "Waiting for approval.",
  declined:
    "The person declined control of this app. Nothing was sent. Do not retry; ask them how to continue.",
  unconfirmed:
    "Liverary has no approval from the person to control this app. Nothing was sent. Call again to ask.",
  unavailable:
    "This thread asks before acting, and this provider cannot ask the person to approve computer control. Nothing was sent. Ask them to switch the thread to Full access or do this step themselves.",
} as const;

/** Below Full access a person approves each app before the agent sends it any input. */
const requireAppApproval = Effect.fn("mcp.computer.requireAppApproval")(function* (
  service: ComputerService.ComputerService["Service"],
  threadId: ThreadId,
  input: ComputerActionInput,
) {
  const target = yield* service.actionTarget(threadId, input);
  if (target === undefined || target.approved) return;
  // Shown whole on one line, so the name cannot read as part of the question.
  const app = `"${target.app.replaceAll(/[\s"]+/g, " ")}"`;
  const answer = yield* McpClientInput.askApproval({
    key: "computer-app",
    state: `computer-app ${target.approvalKey}`,
    message: `에이전트가 ${app} 앱을 마우스와 키보드로 조작하도록 허용할까요? 허용하면 이 스레드에서는 Liverary를 다시 시작할 때까지 같은 앱을 다시 묻지 않습니다.`,
  });
  if (answer !== "accepted") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: REFUSED[answer],
    });
  }
  yield* service.approveApp(threadId, target.approvalKey);
});

const requireActingMode = Effect.fn("mcp.computer.requireActingMode")(function* () {
  const { limits } = yield* loadCaller();
  if (limits.interactionMode === "plan") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Computer actions are unavailable in plan mode. Read the screen with computer_get_state instead.",
    });
  }
  return limits;
});

export const layerStandard = McpToolAccess.toLayer(ComputerStandardToolkit, {
  computer_status: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { service } = yield* access;
      return yield* service.status;
    }),
  ),
  computer_list_apps: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { service } = yield* access;
      return yield* service.listApps;
    }),
  ),
  computer_list_windows: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { service } = yield* access;
      return yield* service.listWindows(input);
    }),
  ),
});

export const layerGetState = McpToolAccess.toLayer(ComputerGetStateToolkit, {
  computer_get_state: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, service } = yield* access;
      return yield* service.getState(threadId, input);
    }),
  ),
});

export const layerAction = McpToolAccess.toLayer(ComputerActionToolkit, {
  computer_action: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, service } = yield* access;
      const limits = yield* requireActingMode();
      if (limits.runtimeMode !== "full-access") {
        yield* requireAppApproval(service, threadId, input);
        // The person can switch the thread to plan mode while the question is open.
        yield* requireActingMode();
      }
      return yield* service.action(threadId, input);
    }),
  ),
});

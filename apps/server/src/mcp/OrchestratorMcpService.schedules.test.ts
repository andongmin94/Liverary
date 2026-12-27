import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@liverary/contracts/baseSchemas";
import { ProviderInstanceId } from "@liverary/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as Schedules from "../scheduledTasks/ScheduledTaskService.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as Mcp from "./OrchestratorMcpService.ts";

const environment = descriptorOf("schedule-test", "Schedule test");

const layerCore = McpToolkitSupport.makeMcpTestBaseLayer({
  prefix: "liverary-mcp-schedules-test-",
  name: "mcp-schedules-test",
  environmentDescriptor: environment,
});

const client: McpInvocationScope = {
  environmentId: EnvironmentId.make("schedule-test"),
  requestNamespace: "client",
  thread: undefined,
  client: { sessionId: "client", label: "Test", access: "full-access" },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const fixture = Effect.gen(function* () {
  const schedules = yield* Schedules.ScheduledTaskService;
  const { task } = yield* schedules.upsert({
    title: "Scheduled review",
    prompt: "Review",
    projectId: ProjectId.make("project"),
    schedule: { type: "interval", everyMs: 60_000 },
    enabled: true,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
    runtimeMode: "full-access",
    interactionMode: "default",
  });
  return { schedules, id: task.id };
});

it.effect(
  "distinguishes an unreadable schedule from a missing one on direct MCP reads and edits",
  () =>
    Effect.gen(function* () {
      const { id, schedules } = yield* fixture;
      const sql = yield* SqlClient.SqlClient;
      const mcp = yield* Mcp.OrchestratorMcpService.pipe(Effect.provide(Mcp.layer));
      const input = { scheduledTaskId: id };
      expect(
        (yield* mcp.listScheduledTasks(client, { ...input, projectId: ProjectId.make("other") }))
          .tasks,
      ).toEqual([]);
      const edit = () =>
        mcp.updateScheduledTask(client, { ...input, enabled: false }).pipe(Effect.flip);
      yield* sql`UPDATE scheduled_tasks SET schedule_json = 'broken' WHERE task_id = ${id}`;
      expect((yield* mcp.listScheduledTasks(client, {})).tasks).toEqual([]);
      expect(
        (yield* mcp.listScheduledTasks(client, { ...input, projectId: ProjectId.make("other") }))
          .tasks,
      ).toEqual([]);
      expect((yield* edit()).code).toBe("orchestration_error");
      expect((yield* mcp.listScheduledTasks(client, input).pipe(Effect.flip)).code).toBe(
        "orchestration_error",
      );
      yield* schedules.delete({ id });
      expect((yield* edit()).code).toBe("task_not_found");
      expect((yield* mcp.listScheduledTasks(client, input)).tasks).toEqual([]);
    }).pipe(Effect.provide(layerCore)),
);

it.effect("an MCP edit cannot recreate a concurrently deleted schedule", () =>
  Effect.gen(function* () {
    const { schedules, id } = yield* fixture;
    const editing = Schedules.ScheduledTaskService.of({
      ...schedules,
      find: (taskId) => schedules.find(taskId).pipe(Effect.tap(() => schedules.delete({ id }))),
    });
    const result = yield* Mcp.OrchestratorMcpService.pipe(
      Effect.flatMap((mcp) =>
        mcp.updateScheduledTask(client, { scheduledTaskId: id, enabled: false }),
      ),
      Effect.provide(Mcp.layer),
      Effect.provideService(Schedules.ScheduledTaskService, editing),
      Effect.result,
    );
    expect((yield* schedules.list()).tasks).toEqual([]);
    expect(result._tag).toBe("Failure");
  }).pipe(Effect.provide(layerCore)),
);

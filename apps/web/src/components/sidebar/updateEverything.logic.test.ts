import { EnvironmentId } from "@liverary/contracts/baseSchemas";
import type { ServerSelfUpdateCapability } from "@liverary/contracts/environment";
import { ProviderDriverKind } from "@liverary/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import {
  collectServerUpdateTargets,
  collectUpdateEverythingResult,
  describeUpdateCapsule,
  finishMachineProviders,
  machineProviderFailure,
  resolveUpdateRunMachineStatus,
  getUpdateEverythingToastView,
  resolveRestoredRetry,
  runUpdateEverything,
  type UpdateEverythingMachine,
  type UpdateRunMachine,
} from "./updateEverything.logic";

function machine(
  id: string,
  serverVersion: string,
  selfUpdate: ServerSelfUpdateCapability | undefined,
  overrides: Partial<UpdateEverythingMachine> = {},
): UpdateEverythingMachine {
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    serverConfig: {
      environment: {
        environmentId: EnvironmentId.make(id),
        label: id,
        platform: { os: "linux", arch: "x64" },
        serverVersion,
        capabilities: {
          repositoryIdentity: true,
          ...(selfUpdate ? { serverSelfUpdate: selfUpdate } : {}),
          ...(selfUpdate === "desktop-managed" ? { desktopAppUpdate: true } : {}),
        },
      },
      settings: { continueThreadsAfterServerUpdate: false },
    },
    connected: true,
    hostedByThisApp: false,
    canMaintain: true,
    updateState: { status: "idle" },
    ...overrides,
  };
}

// A desktop-mode server the desktop app cannot control, such as a WSL backend or an older app.
function withoutDesktopControl(base: UpdateEverythingMachine): UpdateEverythingMachine {
  return {
    ...base,
    serverConfig: {
      ...base.serverConfig!,
      environment: {
        ...base.serverConfig!.environment,
        capabilities: { repositoryIdentity: true, serverSelfUpdate: "desktop-managed" },
      },
    },
  };
}

describe("collectServerUpdateTargets", () => {
  it("updates remote servers that can move to the target and names every skipped one", () => {
    const { targets, skipped } = collectServerUpdateTargets(
      [
        machine("this-app", "0.0.40", "desktop-managed", { hostedByThisApp: true }),
        machine("service", "0.0.40", "boot-service"),
        machine("other-desktop", "0.0.49", "desktop-managed"),
        machine("offline", "0.0.40", "boot-service", { connected: false }),
        machine("never-connected", "0.0.40", "boot-service", { serverConfig: null }),
        machine("no-scope", "0.0.40", "boot-service", { canMaintain: false }),
        machine("busy", "0.0.40", "boot-service", {
          updateState: {
            status: "running",
            stage: "downloading",
            fromVersion: "0.0.40",
            targetVersion: "0.0.50",
          },
        }),
        machine("current", "0.0.50", "boot-service"),
        machine("current-offline", "0.0.50", "boot-service", { connected: false }),
        machine("manual", "0.0.40", undefined),
        withoutDesktopControl(machine("wsl-backend", "0.0.40", "desktop-managed")),
      ],
      "0.0.50",
    );

    expect(targets.map((target) => [target.serverLabel, target.targetVersion])).toEqual([
      ["service", "0.0.50"],
      ["other-desktop", "0.0.50"],
    ]);
    expect(skipped.map((entry) => [entry.label, entry.reason])).toEqual([
      ["offline", "연결되지 않음"],
      ["never-connected", "불러오는 중"],
      ["no-scope", "권한 없음"],
      ["busy", "이미 업데이트 중"],
      ["manual", "수동 업데이트 필요"],
      ["wsl-backend", "해당 기기에서 Liverary를 업데이트하세요"],
    ]);
  });
});

describe("runUpdateEverything", () => {
  const machineA = EnvironmentId.make("machine-a");
  const machineB = EnvironmentId.make("machine-b");
  const machineC = EnvironmentId.make("machine-c");

  it("still updates remote machines when the local download fails", async () => {
    const calls: string[] = [];
    const result = await runUpdateEverything({
      prepareLocal: async () => null,
      providerMachineIds: [machineA],
      // Never reports the machine: finishing updateProviders must still release its server.
      updateProviders: async () => {
        calls.push("providers");
      },
      servers: [{ environmentId: machineA }],
      updateServer: async () => {
        calls.push("servers");
        return "updated";
      },
    });

    expect(calls).toEqual(["providers", "servers"]);
    expect(result.localVersion).toBeNull();
    expect(await Promise.all(result.servers)).toEqual(["updated"]);
  });

  it("starts each server once its own machine's providers and staged download finish", async () => {
    const providersA = Promise.withResolvers<void>();
    const providersB = Promise.withResolvers<void>();
    const providersBReported = Promise.withResolvers<void>();
    const stageB = Promise.withResolvers<void>();
    const serverStarted = new Map(
      [machineA, machineB, machineC].map((id) => [id, Promise.withResolvers<void>()] as const),
    );
    const started: EnvironmentId[] = [];
    let settled = false;

    const run = runUpdateEverything({
      prepareLocal: async () => "0.2.0",
      providerMachineIds: [machineA, machineB],
      updateProviders: async (onMachineFinished) => {
        await Promise.all([
          providersA.promise.then(() => onMachineFinished(machineA)),
          providersB.promise.then(() => {
            onMachineFinished(machineB);
            providersBReported.resolve();
          }),
        ]);
        return "providers";
      },
      stageServers: () => new Map([[machineB, stageB.promise]]),
      servers: [
        { environmentId: machineA },
        { environmentId: machineB },
        { environmentId: machineC },
      ],
      updateServer: async ({ environmentId }) => {
        started.push(environmentId);
        serverStarted.get(environmentId)!.resolve();
        return environmentId;
      },
    }).then((outcome) => {
      settled = true;
      return outcome;
    });

    await serverStarted.get(machineC)!.promise;
    providersB.resolve();
    await providersBReported.promise;
    expect(started).toEqual([machineC]);

    stageB.reject(new Error("stage failed"));
    await serverStarted.get(machineB)!.promise;
    expect(started).toEqual([machineC, machineB]);
    expect(settled).toBe(false);

    providersA.resolve();
    const outcome = await run;
    expect(started).toEqual([machineC, machineB, machineA]);
    expect(outcome.localVersion).toBe("0.2.0");
    expect(await Promise.all(outcome.servers)).toEqual([machineA, machineB, machineC]);
  });

  it("skips gated servers and waits for started ones when provider updates fail", async () => {
    const startedB = Promise.withResolvers<void>();
    const finishB = Promise.withResolvers<void>();
    const failProviders = Promise.withResolvers<void>();
    const started: EnvironmentId[] = [];
    let bDone = false;

    const run = runUpdateEverything({
      prepareLocal: async () => null,
      providerMachineIds: [machineA],
      updateProviders: async () => {
        await failProviders.promise;
        throw new Error("providers failed");
      },
      servers: [{ environmentId: machineA }, { environmentId: machineB }],
      updateServer: async ({ environmentId }) => {
        started.push(environmentId);
        startedB.resolve();
        await finishB.promise;
        bDone = true;
        return environmentId;
      },
    }).then(
      () => null,
      (error: unknown) => ({ error, bDone }),
    );

    await startedB.promise;
    failProviders.resolve();
    // A macrotask turn lets a fail-fast rejection settle before B finishes.
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
    finishB.resolve();
    expect(await run).toMatchObject({ error: new Error("providers failed"), bDone: true });
    expect(started).toEqual([machineB]);
  });
});

describe("collectUpdateEverythingResult", () => {
  it("keeps skipped servers and interrupted providers in the result after other updates succeed", () => {
    const result = collectUpdateEverythingResult({
      localVersion: "1.2.6",
      localFailures: [],
      servers: [
        { label: "Laptop", outcome: { status: "updated" } },
        { label: "Office", outcome: { status: "skipped" } },
      ],
      providers: [
        { status: "updated", message: "Updated", driver: ProviderDriverKind.make("codex") },
        { status: "interrupted" },
      ],
    });

    expect(result.updatedServers).toBe(1);
    expect(result.updatedProviders).toBe(1);
    expect(result.failures).toEqual([
      "Office: 업데이트를 시작할 수 없습니다",
      "제공자 업데이트가 중단되었습니다",
    ]);
    expect(getUpdateEverythingToastView(result, "1.2.6")).toMatchObject({
      type: "error",
      title: "이 앱, 서버 1개, 제공자 1개 업데이트됨",
    });
  });
});

describe("describeUpdateCapsule", () => {
  it("offers a retry for failed server updates", () => {
    const failed = {
      machine: {
        environmentId: EnvironmentId.make("remote"),
        label: "remote",
        updatesProviders: false,
        server: {
          environmentId: EnvironmentId.make("remote"),
          serverLabel: "remote",
          selfUpdate: "boot-service" as const,
          targetVersion: "0.1.3",
        },
        handedOffVersion: null,
        startedAt: 0,
        result: "failed" as const,
        failure: "offline",
        providerFailure: null,
      },
      status: "failed" as const,
      restoredRetry: null,
    };
    const run = { localVersion: null, phase: "updating" as const, restartAt: null, machines: [] };

    expect(describeUpdateCapsule(run, [failed], null, 0).action).toBe("retry");
  });
});

describe("resolveRestoredRetry", () => {
  // A row the relaunched app rebuilt from its saved handoff: no target, only the version.
  const restored = (id: string): UpdateRunMachine => ({
    environmentId: EnvironmentId.make(id),
    label: id,
    updatesProviders: false,
    server: null,
    handedOffVersion: "0.1.12",
    startedAt: 0,
    result: "failed",
    failure: "Not back after 32 minutes",
    providerFailure: null,
  });

  it("rebuilds the target from the server as it is now, so the capsule offers Retry", () => {
    const retry = resolveRestoredRetry(restored("remote"), [
      machine("other", "0.1.10", "boot-service"),
      machine("remote", "0.1.10", "boot-service"),
    ]);
    expect(retry).toEqual({
      environmentId: "remote",
      serverLabel: "remote",
      selfUpdate: "boot-service",
      installation: undefined,
      desktopAppUpdate: false,
      targetVersion: "0.1.12",
    });
    const run = { localVersion: null, phase: "updating" as const, restartAt: null, machines: [] };
    const view = { machine: restored("remote"), status: "failed" as const, restoredRetry: retry };
    expect(describeUpdateCapsule(run, [view], null, 0).action).toBe("retry");
    expect(describeUpdateCapsule(run, [{ ...view, restoredRetry: null }], null, 0).action).toBe(
      "dismiss",
    );
  });
});

it("settles provider-only rows independently and keeps pending server work visible", () => {
  const row: UpdateRunMachine = {
    environmentId: EnvironmentId.make("fast"),
    label: "Fast",
    updatesProviders: true,
    server: null,
    handedOffVersion: null,
    startedAt: 0,
    result: null,
    failure: null,
    providerFailure: null,
  };
  expect(resolveUpdateRunMachineStatus(row, { status: "idle" })).toBe("providers");
  expect(finishMachineProviders(row, null)).toMatchObject({
    result: "done",
    updatesProviders: false,
  });
  const failure = machineProviderFailure([
    { status: "failed", line: "offline" },
    { status: "updated", message: "Updated", driver: ProviderDriverKind.make("codex") },
    { status: "interrupted" },
  ]);
  expect(machineProviderFailure([{ status: "interrupted" }])).toBe(
    "제공자 업데이트가 중단되었습니다",
  );
  expect(finishMachineProviders(row, failure)).toMatchObject({
    result: "failed",
    failure: "offline",
  });
  const server = {
    environmentId: row.environmentId,
    serverLabel: row.label,
    selfUpdate: "boot-service" as const,
    desktopAppUpdate: false,
    targetVersion: "0.1.12",
  };
  const pending = finishMachineProviders({ ...row, server }, failure);
  expect(resolveUpdateRunMachineStatus(pending, { status: "idle" })).toBe("waiting");
  expect(pending).toMatchObject({
    result: null,
    updatesProviders: false,
    providerFailure: "offline",
    server,
  });
});

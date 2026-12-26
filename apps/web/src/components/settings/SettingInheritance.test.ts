import { EnvironmentId, ProjectId } from "@liverary/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@liverary/contracts/settings";
import { resolveProjectSettings } from "@liverary/shared/projectSettings";
import { describe, expect, it } from "vite-plus/test";

import { isEnvironmentSettingCustomized, settingInheritanceLayers } from "./SettingInheritance";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

describe("settingInheritanceLayers", () => {
  it("labels idle compaction modes and resolves the default layer", () => {
    const cases = [
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "onReturn" as const },
        [
          ["environment", "상속됨", false],
          ["built-in", "돌아왔을 때", true],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "beforeCacheExpires" as const },
        [
          ["environment", "캐시가 만료되기 전(베타)", true],
          ["built-in", "돌아왔을 때", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, idleCompaction: "off" as const },
        [
          ["environment", "안 함", true],
          ["built-in", "돌아왔을 때", false],
        ],
      ],
      [
        { ...DEFAULT_SERVER_SETTINGS, compactIdleThreads: true },
        [
          ["environment", "캐시가 만료되기 전(베타)", true],
          ["built-in", "돌아왔을 때", false],
        ],
      ],
    ] as const;

    for (const [settings, expected] of cases) {
      const layers = settingInheritanceLayers(
        {
          environmentId,
          label: "Laptop",
          projectId: null,
          ...resolveProjectSettings(settings, projectId),
        },
        settings,
        "idleCompaction",
      );
      expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual(expected);
      expect(isEnvironmentSettingCustomized(settings, "idleCompaction")).toBe(expected[0][2]);
      expect(isEnvironmentSettingCustomized(settings, "compactIdleThreads")).toBe(expected[0][2]);
    }
  });

  it("shows the pull request templates value, not the writing mode, on the templates row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
        mode: "conventional_commits" as const,
        followChangeRequestTemplates: false,
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId: null,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "sourceControlWritingStyle",
      undefined,
      "followChangeRequestTemplates",
    );
    expect(layers.map((layer) => [layer.key, layer.value, layer.effective])).toEqual([
      ["environment", "끔", true],
      ["built-in", "켬", false],
    ]);
    const modeOnly = {
      ...DEFAULT_SERVER_SETTINGS,
      sourceControlWritingStyle: {
        ...settings.sourceControlWritingStyle,
        followChangeRequestTemplates: true,
      },
    };
    expect(
      isEnvironmentSettingCustomized(
        modeOnly,
        "sourceControlWritingStyle",
        "followChangeRequestTemplates",
      ),
    ).toBe(false);
  });
  it("treats a project's pull request templates override as inherited on the writing row", () => {
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          sourceControlWritingStyle: {
            ...DEFAULT_SERVER_SETTINGS.sourceControlWritingStyle,
            followChangeRequestTemplates: false,
          },
        },
      },
    };
    const layers = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId),
      },
      settings,
      "sourceControlWritingStyle",
      undefined,
      ["mode", "customInstructions"],
    );
    expect(layers.map((layer) => [layer.key, layer.effective])).toEqual([
      ["project", false],
      ["environment", false],
      ["built-in", true],
    ]);
  });

  it("shows the checkout's project configuration as a layer for file-backed keys", () => {
    const file = { defaultThreadEnvMode: "worktree" as const };
    const fromFile = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(DEFAULT_SERVER_SETTINGS, projectId, null, file),
      },
      DEFAULT_SERVER_SETTINGS,
      "defaultThreadEnvMode",
    );
    expect(fromFile.map((layer) => [layer.label, layer.value, layer.effective])).toEqual([
      ["프로젝트", "상속됨", false],
      ["Laptop", "상속됨", false],
      ["프로젝트 설정 파일", "새 워크트리", true],
      ["기본값", "현재 체크아웃", false],
    ]);
    const settings = { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "local" as const };
    const fromEnvironment = settingInheritanceLayers(
      {
        environmentId,
        label: "Laptop",
        projectId,
        ...resolveProjectSettings(settings, projectId, null, file),
      },
      settings,
      "defaultThreadEnvMode",
    );
    expect(fromEnvironment.map((layer) => [layer.value, layer.effective])).toEqual([
      ["상속됨", false],
      ["현재 체크아웃", true],
      ["상속됨", false],
      ["현재 체크아웃", false],
    ]);
  });
});

// oxlint-disable effecttsgo/node-builtin-import -- Compares translation call sites in staged Git trees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import {
  requiredKoreanCorrections,
  unchangedTranslationContext,
} from "./upstream-korean-corrections.ts";

it("requires the exact upstream correction only for inherited wording or a missing new translation", () => {
  const variable = { i: 1, k: "_gt_value_1", v: "v" };
  const en = {
    stale: "Show {name}",
    rich: ["New thread in ", { t: "span", i: 2, c: variable }],
    broken: "Hide {name}",
    brokenRich: ["Open ", variable],
    fork: "Check for updates",
    branded: "Open settings",
    ambiguous: "Open",
    alternate: "Open",
    untouched: "Save",
    moved: "Continue",
    edited: "Search files",
  };
  const oldKo = {
    stale: "{name} 보이기",
    rich: ["새 스레드 ", { t: "span", i: 2, c: variable }],
    broken: "{name} 숨기기",
    brokenRich: ["열기 ", variable],
    fork: "업데이트 확인",
    branded: "설정 열기",
    ambiguous: "열기",
    alternate: "열림",
    untouched: "저장",
    moved: "계속",
    edited: "파일 검색",
  };
  const targetRich = [{ t: "span", i: 2, c: variable }, "에서 새 스레드"];
  const old = { en, ko: oldKo };
  const base = { en, ko: { ...oldKo, fork: "Liverary 앱 업데이트 확인" } };
  const target = {
    en: { ...en, added: "Reload workspace" },
    ko: {
      ...oldKo,
      stale: "{name} 표시",
      rich: targetRich,
      broken: "{user} 가리기",
      brokenRich: ["열기 ", { ...variable, i: 2 }],
      fork: "최신 버전 확인",
      branded: "T3 Code 설정 열기",
      ambiguous: "열어 보기",
      moved: "계속하기",
      edited: "파일 찾기",
      added: "작업공간 새로 고침",
    },
  };
  const head = { en: target.en, ko: { ...base.ko, edited: "프로젝트 파일 찾기" } };
  expect(
    requiredKoreanCorrections(old, target, base, head, (english) => english !== "Continue"),
  ).toEqual([
    { key: "stale", actual: oldKo.stale, expected: target.ko.stale },
    { key: "rich", actual: oldKo.rich, expected: targetRich },
    { key: "added", actual: undefined, expected: target.ko.added },
  ]);
  expect(
    requiredKoreanCorrections(old, target, base, target, () => {
      throw Error("unnecessary source read");
    }),
  ).toEqual([]);
});

it("leaves moved and repurposed call sites for review, including shared-package UI", () => {
  using worktree = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "liverary-ko-"));
  const git = (args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: worktree.path, encoding: "utf8" }).trimEnd();
  git(["init", "-q"]);
  const write = (path: string, source: string) => {
    const file = NodePath.join(worktree.path, path);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, source);
  };
  const existing = "apps/web/src/button.tsx";
  const shared = "packages/shared/src/copy.ts";
  write(existing, 'const button = msg("Open");');
  write(shared, 'export const archive = msg("Archive thread");');
  write("apps/web/src/file.ts", 'const save = msg("Save file");');
  git(["add", "."]);
  const upstream = git(["write-tree"]);
  write(existing, 'const isOpen = msg("Open");');
  git(["mv", shared, "apps/web/src/archive.ts"]);
  git(["add", "."]);
  const head = git(["write-tree"]);
  const unchanged = unchangedTranslationContext("web", upstream, head, git);
  expect(unchanged("Open")).toBe(false);
  expect(unchanged("Archive thread")).toBe(false);
  expect(unchanged("Save file")).toBe(true);
});

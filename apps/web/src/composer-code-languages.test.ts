import { expect, it } from "vite-plus/test";

import {
  CODE_BLOCK_LANGUAGES,
  codeLanguageEntry,
  codeLanguageLabel,
  filterCodeLanguages,
  languageOfInfoString,
} from "./composer-code-languages";

it("recognizes plain-text fence info strings without treating metadata as the language", () => {
  const entries = ["Text", "TEXT", "plaintext", "txt"].map((language) =>
    codeLanguageEntry(languageOfInfoString(` ${language} title=notes.txt`)),
  );

  expect(entries).toEqual(Array.from({ length: 4 }, () => ({ id: "", label: "Plain text" })));
  expect(codeLanguageLabel("txt")).toBe("일반 텍스트");
});

it("ranks the language an alias names first when filtering the picker", () => {
  const firstIds = ["ts", "yml", "TXT"].map(
    (query) => filterCodeLanguages(CODE_BLOCK_LANGUAGES, query)[0]?.id,
  );

  expect(firstIds).toEqual(["typescript", "yaml", ""]);
});

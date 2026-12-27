import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const extension = /\.[cm]?[jt]sx?$/;
const stem = (name: string) => name.replace(extension, "");

// Only inspect tests in workspaces containing otherwise uncovered sources.
// Parse matching names to discard comments, type-only imports and other directories.
export const directImportTests = Effect.fn("checkChanged.directImportTests")(function* (
  root: string,
  sources: readonly string[],
  candidates: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { default: ts } = yield* Effect.promise(() => import("typescript-legacy"));
  const targets = new Set(sources.map(stem));
  const names = new Set<string>();
  for (const target of targets) {
    names.add(path.basename(target));
    if (target.endsWith("/index")) names.add(path.basename(path.dirname(target)));
  }
  const includesName = new RegExp(
    "/(?:" + [...names].map((name) => RegExp.escape(name)).join("|") + ")(?:\\.[cm]?[jt]sx?)?[\"']",
  );
  return yield* Effect.filter(
    candidates,
    (file) =>
      Effect.gen(function* () {
        const absolute = path.join(root, file);
        if (!(yield* fs.exists(absolute))) return false;
        const text = yield* fs.readFileString(absolute);
        if (!includesName.test(text)) return false;
        const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
        return parsed.statements.some((node) => {
          if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier))
            return false;
          const clause = node.importClause;
          if (clause?.isTypeOnly) return false;
          const bindings = clause?.namedBindings;
          if (
            !clause?.name &&
            bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.every((item) => item.isTypeOnly)
          )
            return false;
          const specifier = node.moduleSpecifier.text;
          const relative = specifier.startsWith("~/")
            ? path.join(file.split("/").slice(0, 3).join("/"), specifier.slice(2))
            : specifier.startsWith(".")
              ? path.join(path.dirname(file), specifier)
              : undefined;
          if (!relative) return false;
          const target = stem(relative.replaceAll("\\", "/"));
          return targets.has(target) || targets.has(target + "/index");
        });
      }),
    { concurrency: 8 },
  );
});

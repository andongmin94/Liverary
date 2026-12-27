import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

const extension = /\.[cm]?[jt]sx?$/;
const stem = (name: string) => name.replace(extension, "");

// Static imports fill gaps in the curated suites. Lazy imports name features exercised
// inside a test even when the module already has its own unit tests.
export const directImportTests = Effect.fn("checkChanged.directImportTests")(function* (
  root: string,
  sources: readonly string[],
  unmatched: readonly string[],
  candidates: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { default: ts } = yield* Effect.promise(() => import("typescript-legacy"));
  const targets = new Set(sources.map(stem));
  const staticTargets = new Set(unmatched.map(stem));
  const names = new Set<string>();
  for (const target of targets) {
    names.add(path.basename(target));
    if (target.endsWith("/index")) names.add(path.basename(path.dirname(target)));
  }
  const includesName = new RegExp(
    "/(?:" +
      [...names].map((name) => RegExp.escape(name)).join("|") +
      ")(?:\\.[cm]?[jt]sx?)?[\"'`]",
  );
  return yield* Effect.filter(
    candidates,
    (file) =>
      Effect.gen(function* () {
        const absolute = path.join(root, file);
        if (!(yield* fs.exists(absolute))) return false;
        const text = yield* fs.readFileString(absolute);
        if (!includesName.test(text)) return false;
        const hasDynamic = /\bimport\s*\(/.test(text);
        if (!hasDynamic && !staticTargets.size) return false;
        const parsed = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
        const matches = (specifier: string, paths: ReadonlySet<string>) => {
          const relative = specifier.startsWith("~/")
            ? path.join(file.split("/").slice(0, 3).join("/"), specifier.slice(2))
            : specifier.startsWith(".")
              ? path.join(path.dirname(file), specifier)
              : undefined;
          if (!relative) return false;
          const target = stem(relative.replaceAll("\\", "/"));
          return paths.has(target) || paths.has(target + "/index");
        };
        const lazy = (node: import("typescript-legacy").Node): boolean => {
          if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            const specifier = node.arguments[0];
            if (!specifier || !ts.isStringLiteralLike(specifier)) return false;
            if (
              ts.isCallExpression(node.parent) &&
              /^(?:vi|vitest)\.(?:mock|doMock|unmock|doUnmock)$/.test(
                node.parent.expression.getText(),
              )
            )
              return false;
            return matches(specifier.text, targets);
          }
          return ts.forEachChild(node, lazy) ?? false;
        };
        if (hasDynamic && lazy(parsed)) return true;
        return (
          staticTargets.size > 0 &&
          parsed.statements.some((node) => {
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
            return matches(node.moduleSpecifier.text, staticTargets);
          })
        );
      }),
    { concurrency: 8 },
  );
});

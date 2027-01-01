import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const extension = /\.[cm]?[jt]sx?$/;
const stem = (name: string) => name.replace(extension, "");

const decodePackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      name: Schema.String,
      exports: Schema.optionalKey(
        Schema.Record(
          Schema.String,
          Schema.Union([
            Schema.String,
            Schema.Struct({
              import: Schema.optionalKey(Schema.String),
              default: Schema.optionalKey(Schema.String),
            }),
          ]),
        ),
      ),
    }),
  ),
);

// Public import paths can differ from both the directory and the source filename.
export const changedPackageExports = Effect.fn("checkChanged.changedPackageExports")(function* (
  root: string,
  sources: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const changed = new Set(sources);
  const imports = new Map<string, string>();
  const packages = new Set(
    sources
      .filter((file) => file.startsWith("packages/"))
      .map((file) => file.split("/").slice(0, 2).join("/")),
  );
  for (const dir of packages) {
    const file = path.join(root, dir, "package.json");
    if (!(yield* fs.exists(file))) continue;
    const manifest = yield* decodePackage(yield* fs.readFileString(file));
    for (const [key, value] of Object.entries(manifest.exports ?? {})) {
      const target = typeof value === "string" ? value : (value.import ?? value.default);
      if (!target?.startsWith("./")) continue;
      const source = dir + target.slice(1);
      if (changed.has(source)) imports.set(manifest.name + key.slice(1), stem(source));
    }
  }
  return imports;
});

// Static imports fill gaps in the curated suites. Lazy imports name features exercised
// inside a test even when the module already has its own unit tests.
export const directImportTests = Effect.fn("checkChanged.directImportTests")(function* (
  root: string,
  sources: readonly string[],
  unmatched: readonly string[],
  candidates: readonly string[],
  imports: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { default: ts } = yield* Effect.promise(() => import("typescript-legacy"));
  const targets = new Set(sources.map(stem));
  const staticTargets = new Set(unmatched.map(stem));
  const names = new Set([...imports.keys()].map((key) => path.basename(key)));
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
          const exported = imports.get(specifier);
          if (exported) return paths.has(exported);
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

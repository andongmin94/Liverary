// @effect-diagnostics nodeBuiltinImport:off - Compares JSON catalog values from Git trees.
import * as NodeUtil from "node:util";

interface Catalogs {
  en: Record<string, unknown>;
  ko: Record<string, unknown>;
}

function bindings(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    const variable = /\{[\w.-]+\}/g;
    if (/[{}]/.test(value.replace(variable, ""))) return undefined;
    return (value.match(variable) ?? []).toSorted();
  }
  if (Array.isArray(value)) {
    const tokens: string[] = [];
    for (const child of value) {
      const nested = bindings(child);
      if (!nested) return undefined;
      tokens.push(...nested);
    }
    return tokens.sort();
  }
  if (!value || typeof value !== "object") return undefined;
  if ("v" in value && value.v === "v") return [JSON.stringify(value)];
  if (!("t" in value) || !("c" in value)) return undefined;
  const { c, ...element } = value;
  if (element.t === "code") return [JSON.stringify(value)];
  const nested = bindings(c);
  return nested && [JSON.stringify([element, nested])];
}

export function requiredKoreanCorrections(
  old: Catalogs,
  upstream: Catalogs,
  base: Catalogs,
  head: Catalogs,
  sameContext: (english: unknown) => boolean,
) {
  const keys = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const catalog of [old, upstream, base, head]) {
    for (const [key, english] of Object.entries(catalog.en)) {
      const text = JSON.stringify(english);
      if (keys.has(text) && keys.get(text) !== key) ambiguous.add(text);
      keys.set(text, key);
    }
  }
  const equal = NodeUtil.isDeepStrictEqual;
  return Object.entries(upstream.ko).flatMap(([key, expected]) => {
    const english = upstream.en[key];
    const actual = head.ko[key];
    if (
      !english ||
      !equal(head.en[key], english) ||
      equal(actual, expected) ||
      equal(old.ko[key], expected)
    )
      return [];
    const added = old.en[key] === undefined && base.en[key] === undefined;
    const inherited =
      equal(old.en[key], english) &&
      equal(base.en[key], english) &&
      equal(base.ko[key], old.ko[key]);
    if (!added && !inherited) return [];
    if (actual != null && actual !== "" && !equal(actual, english) && !equal(actual, base.ko[key]))
      return [];

    const text = JSON.stringify(expected);
    const source = JSON.stringify(english);
    if (
      !text ||
      !/[가-힣]/.test(text) ||
      /\b(?:t3(?:\s*code|tools)?|t-3)\b/i.test(text) ||
      (/\bliverary\b/i.test(source) && !/\bliverary\b/i.test(text)) ||
      ambiguous.has(source) ||
      typeof expected !== typeof english ||
      Array.isArray(expected) !== Array.isArray(english)
    )
      return [];
    const tokens = bindings(english);
    if (!tokens || !equal(tokens, bindings(expected)) || !sameContext(english)) return [];
    return [{ key, expected, actual }];
  });
}

function literalAnchor(english: unknown): string {
  if (typeof english === "string") return english.trim();
  if (Array.isArray(english))
    return english.map(literalAnchor).sort((a, b) => b.length - a.length)[0] ?? "";
  return "";
}

export function unchangedTranslationContext(
  app: string,
  upstream: string,
  head: string,
  git: (args: ReadonlyArray<string>, allowFailure?: boolean) => string,
) {
  const roots =
    app === "web" ? ["apps/web", "packages/client-runtime", "packages/shared"] : ["apps/desktop"];
  const paths = roots.flatMap((root) =>
    [root + "/src/**/*.ts", root + "/src/**/*.tsx"].map((path) => ":(glob)" + path),
  );
  paths.push(":(exclude,glob)**/*.test.ts", ":(exclude,glob)**/*.test.tsx");
  let changedPaths: Set<string> | undefined;
  return (english: unknown) => {
    const changed = (changedPaths ??= new Set(
      git(["diff", "--name-only", "--no-renames", "-z", upstream, head, "--", ...paths])
        .split("\0")
        .filter(Boolean),
    ));
    if (!changed.size) return true;
    const anchor = literalAnchor(english);
    if (!anchor || /[\r\n]/.test(anchor)) return false;
    // A changed file can give even an identical msg("Open") call a different meaning.
    const matches = git(
      ["grep", "-F", "-l", "-z", "-e", anchor, upstream, head, "--", ...paths],
      true,
    )
      .split("\0")
      .filter(Boolean);
    return (
      matches.length > 0 && matches.every((row) => !changed.has(row.slice(row.indexOf(":") + 1)))
    );
  };
}

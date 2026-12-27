import { use, type CSSProperties } from "react";

import type { SyntaxToken } from "@liverary/client-runtime/work-log/embedded-scripts";
import { trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";

import { useDiffThemeName } from "../../lib/diffRendering";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";

// The shell parser is only needed for visible syntax highlighting. Share the
// import across Suspense retries and start it alongside the grammar.
const loadTokens = () => import("@liverary/client-runtime/work-log/embedded-scripts");
let tokensPromise: ReturnType<typeof loadTokens> | undefined;
function getTokens() {
  return (tokensPromise ??= trackRequiredChunkLoad(loadTokens));
}

function syntaxTokenStyle(token: SyntaxToken): CSSProperties {
  const fontStyle = token.fontStyle ?? 0;
  return {
    ...(token.color ? { color: token.color } : {}),
    ...(fontStyle & 1 ? { fontStyle: "italic" } : {}),
    ...(fontStyle & 2 ? { fontWeight: 700 } : {}),
    ...(fontStyle & 4 ? { textDecoration: "underline" } : {}),
  };
}

/** Suspends during grammar loading; use plain text as the Suspense fallback. */
export function HighlightedTokens({
  code,
  language,
  theme,
  wordClassName,
}: {
  code: string;
  language: string;
  theme: "light" | "dark";
  wordClassName?: string;
}) {
  const themeName = useDiffThemeName(theme);
  const helpers = getTokens();
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const { embeddedScripts, keyedLines, withEmbeddedScripts, wordsOf } = use(helpers);
  const embedded = language === "shellscript" ? embeddedScripts(code) : [];
  for (const script of embedded) use(getSyntaxHighlighterPromise(script.language));
  const tokenize = (text: string, lang: string) =>
    highlighter.codeToTokens(text, { lang, theme: themeName }).tokens;
  const tokens = tokenize(code, language);
  const lines = keyedLines(
    code,
    embedded.length > 0 ? withEmbeddedScripts(code, tokens, embedded, tokenize) : tokens,
  );

  // The compiler requires JSX to recognize this component; `use` alone does not suffice.
  return (
    <>
      {lines.map(({ key, tokens, ending }) => (
        <span key={key}>
          {wordClassName
            ? wordsOf(tokens).map((part) =>
                typeof part === "string" ? (
                  part
                ) : (
                  <span key={part.key} className={wordClassName}>
                    {part.pieces.map((piece) => (
                      <span key={piece.key} style={syntaxTokenStyle(piece.token)}>
                        {piece.text}
                      </span>
                    ))}
                  </span>
                ),
              )
            : tokens.map((token) => (
                <span key={`${token.offset}:${token.content}`} style={syntaxTokenStyle(token)}>
                  {token.content}
                </span>
              ))}
          {ending}
        </span>
      ))}
    </>
  );
}

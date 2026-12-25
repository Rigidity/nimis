import { type BundledLanguage, getSingletonHighlighter, type GrammarState, type ThemedToken } from "shiki";
import type { PluginConfig } from "streamdown";
import type { CodeColors } from "@/codeColors";
import { codeLanguage } from "@/codeLanguage";

/** The longest code that's highlighted, in characters. Coloring more would hold up the window. */
const MAX_HIGHLIGHTED = 50_000;

/** The languages loaded so far. */
const loaded = new Set<BundledLanguage>();

/** Code as Streamdown draws it: on the block's own background, in its own text color where a token has none. */
const drawn = (tokens: ThemedToken[][]) => ({ bg: "transparent", fg: "inherit", tokens });
const plain = (code: string) => drawn(code.split("\n").map((content) => [{ content, offset: 0 }]));

/** The language of a fence's hint, without options like those in `rust,no_run`, or null for none or one Shiki doesn't know. */
function hinted(hint: string): BundledLanguage | null {
  const language: string = codeLanguage(hint.split(",")[0]);
  return language === "text" ? null : (language as BundledLanguage);
}

/** Streamdown's plugins to highlight one reply's code in `colors`. Keep them between renders: new ones highlight everything again. */
export function highlightPlugins(colors: CodeColors): PluginConfig {
  /**
   * The whole lines of the code highlighted last. A reply being written asks again for each update, 20
   * times a second, so only the lines added since are read. Reading all of it each time takes up to 25 ms for 300 lines and 150 for 1,000.
   */
  let last: { language: BundledLanguage; text: string; rows: ThemedToken[][]; state?: GrammarState } | null = null;

  async function highlight(code: string, language: BundledLanguage) {
    const shiki = await getSingletonHighlighter({ langs: [language], themes: [colors.theme] });
    loaded.add(language);
    const read = (text: string, grammarState?: GrammarState) => shiki.codeToTokens(text, { lang: language, ...colors, grammarState, tokenizeMaxLineLength: 4000 });
    let done = last?.language === language && code.startsWith(`${last.text}\n`) ? last : null;
    const end = code.lastIndexOf("\n");
    if (end >= 0 && end !== done?.text.length) {
      const { tokens, grammarState } = read(code.slice(done ? done.text.length + 1 : 0, end), done?.state);
      last = done = { language, text: code.slice(0, end), rows: [...(done?.rows ?? []), ...tokens], state: grammarState };
    }
    return drawn([...(done?.rows ?? []), ...read(code.slice(end + 1), done?.state).tokens]);
  }

  return {
    code: {
      name: "shiki",
      type: "code-highlighter",
      supportsLanguage: (hint) => !!hinted(hint),
      getSupportedLanguages: () => [],
      getThemes: () => [colors.theme, colors.theme],
      highlight({ code, language: hint }, callback) {
        const language = hinted(hint);
        if (!language || code.length > MAX_HIGHLIGHTED) return plain(code);
        void highlight(code, language).catch(() => plain(code)).then(callback);
        // Until it calls back, null keeps what the block shows. That could miss new lines while the language loads.
        return loaded.has(language) ? null : plain(code);
      },
    },
  };
}

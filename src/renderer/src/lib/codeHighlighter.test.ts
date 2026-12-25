import type { ThemedToken } from "shiki";
import { describe, expect, it, vi } from "vitest";
import { codeColors, SHIKI_COLORS } from "@/codeColors";
import { highlightPlugins } from "./codeHighlighter";

const LIGHT = { theme: "one-light" } as const;
type Result = { tokens: ThemedToken[][] };
const code = (colors: Parameters<typeof highlightPlugins>[0]) => highlightPlugins(colors).code!;
/** What the block shows at first, and once highlighted. */
async function draw(plugin: ReturnType<typeof code>, text: string, language: string) {
  let first: Result | null = null;
  const last = await new Promise<Result>((resolve) => {
    first = plugin.highlight({ code: text, language, themes: plugin.getThemes() }, (next) => resolve(next as Result)) as Result | null;
    // Nothing more comes for code that's never highlighted.
    if (first && !plugin.supportsLanguage(language)) resolve(first);
  });
  return { first: first as Result | null, last };
}
const text = (result: Result) => result.tokens.map((line) => line.map((t) => t.content).join("")).join("\n");
const colored = (result: Result) => new Map(result.tokens.flat().map((t) => [t.content.trim(), t.color?.toLowerCase()]));

describe("highlighted code in a reply", () => {
  it("follows the fence's language, in any of its names", async () => {
    for (const hint of ["ts", "typescript", "TypeScript"]) {
      const { last } = await draw(code({ ...LIGHT }), "const a = 1; // note", hint);
      expect(colored(last).get("const"), hint).toBe(SHIKI_COLORS.light.keyword[0]);
      expect(colored(last).get("// note"), hint).toBe(SHIKI_COLORS.light.comment[0]);
    }
    expect(colored((await draw(code({ ...LIGHT }), "# note", "py")).last).get("# note")).toBe(SHIKI_COLORS.light.comment[0]);
    expect(["c++", "sh", "console", "diff", "jsonc"].filter((hint) => !code(LIGHT).supportsLanguage(hint))).toEqual([]);
  });

  it("is in the theme's own colors, and the same plugins for the same ones", async () => {
    const colors = { theme: "one-dark-pro", colorReplacements: { [SHIKI_COLORS.dark.keyword[0]]: "#abcdef" } } as const;
    expect(colored((await draw(code(colors), "const a = 1;", "ts")).last).get("const")).toBe("#abcdef");
    const dark = codeColors({ mode: "dark", derived: null, image: null });
    expect(highlightPlugins(dark)).toBe(highlightPlugins(dark));
    expect(highlightPlugins(dark)).not.toBe(highlightPlugins(colors));
  });

  it("is plain without a language, with an unknown one or when it's very long", async () => {
    const plugin = code({ ...LIGHT });
    const late = vi.fn();
    for (const [body, language] of [["a\nb", ""], ["a\nb", "nonsense"], ["x\n".repeat(30_000), "ts"]]) {
      const result = plugin.highlight({ code: body, language, themes: plugin.getThemes() }, late) as Result;
      expect(text(result)).toBe(body);
      expect(result.tokens.flat().some((t) => t.color)).toBe(false);
    }
    expect(late).not.toHaveBeenCalled();
  });

  it("shows new lines while its language loads, then keeps the colors until the next are ready", async () => {
    const plugin = code({ ...LIGHT });
    const { first } = await draw(plugin, "let a;\nlet b;", "ts");
    expect(text(first!)).toBe("let a;\nlet b;");
    expect((await draw(plugin, "let a;\nlet b;\nlet c;", "ts")).first).toBeNull();
  });

  it("is plain, and all there, when its language can't be loaded", async () => {
    vi.resetModules();
    vi.doMock("shiki", async (original) => ({ ...(await original<typeof import("shiki")>()), getSingletonHighlighter: () => Promise.reject(new Error("offline")) }));
    const { highlightPlugins: offline } = await import("./codeHighlighter");
    vi.doUnmock("shiki");
    const { last } = await draw(offline({ ...LIGHT }).code!, "let a;\nlet b;", "ts");
    expect(text(last)).toBe("let a;\nlet b;");
    expect(last.tokens.flat().some((t) => t.color)).toBe(false);
  });

  it("colors code as it's written the same as all at once", async () => {
    const whole = "/* a\n * note */\nconst s = `one\n${two}\nthree`;\n\nfunction f() {\n  return s;\n}";
    const growing = code({ ...LIGHT });
    const flat = (r: Result) => r.tokens.map((line) => line.map((t) => [t.content, t.color]));
    for (let end = 1; end <= whole.length; end++) {
      const part = whole.slice(0, end);
      expect(flat((await draw(growing, part, "ts")).last), JSON.stringify(part)).toEqual(flat((await draw(code({ ...LIGHT }), part, "ts")).last));
    }
    // Other code after it doesn't pick up where that left off.
    expect(flat((await draw(growing, "a * b\n* c", "ts")).last)).toEqual(flat((await draw(code({ ...LIGHT }), "a * b\n* c", "ts")).last));
  });
});

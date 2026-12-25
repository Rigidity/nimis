import type { ThemedToken } from "shiki";
import { describe, expect, it, vi } from "vitest";
import { SHIKI_COLORS } from "@/codeColors";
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
      const { last } = await draw(code(LIGHT), "const a = 1; // note", hint);
      expect(colored(last).get("const"), hint).toBe(SHIKI_COLORS.light.keyword[0]);
      expect(colored(last).get("// note"), hint).toBe(SHIKI_COLORS.light.comment[0]);
    }
    expect(colored((await draw(code(LIGHT), "# note", "py")).last).get("# note")).toBe(SHIKI_COLORS.light.comment[0]);
    expect(["c++", "sh", "console", "diff", "patch", "golang", "jsonc", "rust,no_run"].filter((hint) => !code(LIGHT).supportsLanguage(hint))).toEqual([]);
  });

  it("is in the theme's own colors", async () => {
    const colors = { theme: "one-dark-pro", colorReplacements: { [SHIKI_COLORS.dark.keyword[0]]: "#abcdef" } } as const;
    expect(colored((await draw(code(colors), "const a = 1;", "ts")).last).get("const")).toBe("#abcdef");
  });

  it("is plain without a language, with an unknown one or when it's very long", async () => {
    const plugin = code(LIGHT);
    // Once its language is loaded, code that's to be highlighted isn't drawn plain first.
    await draw(plugin, "let a;", "ts");
    const late = vi.fn();
    for (const [body, language] of [["a\nb", ""], ["a\nb", "nonsense"], ["x\n".repeat(30_000), "ts"]]) {
      const result = plugin.highlight({ code: body, language, themes: plugin.getThemes() }, late) as Result;
      expect(text(result)).toBe(body);
      expect(result.tokens.flat().some((t) => t.color)).toBe(false);
    }
    // Nor later: by when other code is done, so would these be.
    await draw(plugin, "let b;", "ts");
    expect(late).not.toHaveBeenCalled();
    expect(colored((await draw(plugin, `let a;${"\n".repeat(49_000)}`, "ts")).last).get("let")).toBe(SHIKI_COLORS.light.keyword[0]);
  });

  it("shows new lines while its language loads, then keeps the colors until the next are ready", async () => {
    const plugin = code(LIGHT);
    const { first } = await draw(plugin, "a := 1\nb := 2", "go");
    expect(text(first!)).toBe("a := 1\nb := 2");
    expect((await draw(plugin, "a := 1\nb := 2\nc := 3", "go")).first).toBeNull();
  });

  it("is plain, and all there, when its language can't be loaded", async () => {
    vi.resetModules();
    vi.doMock("shiki", async (original) => ({ ...(await original<typeof import("shiki")>()), getSingletonHighlighter: () => Promise.reject(new Error("offline")) }));
    const { highlightPlugins: offline } = await import("./codeHighlighter");
    vi.doUnmock("shiki");
    const { last } = await draw(offline(LIGHT).code!, "let a;\nlet b;", "ts");
    expect(text(last)).toBe("let a;\nlet b;");
    expect(last.tokens.flat().some((t) => t.color)).toBe(false);
  });

  it("colors code as it's written the same as all at once", async () => {
    const whole = "/* a\n * note */\nconst s = `one\n${two}\nthree`;\n\nfunction f() {\n  return s;\n}";
    const growing = code(LIGHT);
    const flat = (r: Result) => r.tokens.map((line) => line.map((t) => [t.content, t.color]));
    for (let end = 1; end <= whole.length; end++) {
      const part = whole.slice(0, end);
      expect(flat((await draw(growing, part, "ts")).last), JSON.stringify(part)).toEqual(flat((await draw(code(LIGHT), part, "ts")).last));
    }
    // Other code after it doesn't pick up where that left off, whatever its length or language.
    for (const [other, language] of [["a * b\n* c", "ts"], [`let other;\n${"let more;\n".repeat(20)}`, "ts"], ["# a\nb", "python"], ["# a\nb\nc", "ts"]])
      expect(flat((await draw(growing, other, language)).last), other).toEqual(flat((await draw(code(LIGHT), other, language)).last));
  });
});

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundledThemes } from "shiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contrast, type Hex, resolveTheme, type Theme, type ThemeState } from "@shared/theme";
import { type Appearance, appearanceOf, applyAppearance, readCache, type ThemeRoot } from "./appearance";
import { codeColors, SHIKI_COLORS } from "./codeColors";
import { highlightCode } from "./components/ai-elements/code-block";

const dark = { background: "#1f1410", text: "#f5e6d8", accent: "#ff7a3d", code: { comment: "#7a5c4a" as Hex } } satisfies Theme["dark"];
const light = { background: "#f6efe2", text: "#3b2f22", accent: "#8c3f00" } satisfies Theme["light"];
const theme = (palettes: Pick<Theme, "light" | "dark">, id = "t"): Theme => ({ id, name: id, ...palettes });
const state = (shared: string, themes: Theme[] = [], own?: string | null): ThemeState => ({ themes, shared, ...(own !== undefined && { own }) });

describe("resolveTheme", () => {
  it("follows the system for System and for a theme with both palettes, and holds the rest", () => {
    const both = theme({ light, dark }), night = theme({ dark }, "n");
    const mode = (s: ThemeState) => [true, false].map((system) => resolveTheme(s, system).mode);
    expect(mode(state("system"))).toEqual(["dark", "light"]);
    expect(mode(state("light"))).toEqual(["light", "light"]);
    expect(mode(state("dark"))).toEqual(["dark", "dark"]);
    expect(mode(state("t", [both]))).toEqual(["dark", "light"]);
    expect(mode(state("n", [night]))).toEqual(["dark", "dark"]);
    expect(resolveTheme(state("t", [both]), false).palette).toBe(light);
  });
  it("prefers this device's own choice, and survives a theme that's gone", () => {
    expect(resolveTheme(state("dark", [], "light"), true).mode).toBe("light");
    expect(resolveTheme(state("dark", [], null), false).mode).toBe("dark");
    expect(resolveTheme(state("gone"), false)).toEqual({ mode: "light", theme: null, palette: null });
  });
});

function root() {
  const vars = new Map<string, string>(), classes = new Set<string>();
  const el: ThemeRoot = {
    classList: { toggle: (name: string, on?: boolean) => (on ? classes.add(name) : classes.delete(name), !!on) },
    dataset: {},
    style: { setProperty: (name: string, value: string | null) => void vars.set(name, value ?? ""), removeProperty: (name: string) => (vars.delete(name), "") },
  };
  return { el, vars, classes };
}

it("puts a theme on the page and leaves nothing of it behind for a built-in", () => {
  const { el, vars, classes } = root();
  const custom = appearanceOf({ mode: "dark", theme: null, palette: dark });
  const builtIn: Appearance = { mode: "light", derived: null, image: null };
  applyAppearance(el, builtIn, custom);
  expect([vars.get("--background"), el.dataset.theme, classes.has("dark")]).toEqual(["#1f1410", "custom", true]);
  applyAppearance(el, custom, builtIn);
  expect([vars.size, "theme" in el.dataset, classes.has("dark")]).toEqual([0, false, false]);
});

it("opens in the theme this device last had, or the built-ins when that can't be read", () => {
  const saved = state("t", [theme({ dark })]);
  const read = (value: string | null) => readCache({ getItem: () => value });
  expect(read(JSON.stringify(saved))).toEqual(saved);
  for (const bad of [null, "", "{", "[]", '{"themes":1}', '{"themes":[{"id":"t","dark":{}}],"shared":"t"}']) expect(read(bad)).toEqual({ themes: [], shared: "system" });
});

describe("codeColors", () => {
  it("leaves the built-ins' highlighting alone", () => {
    expect(codeColors({ mode: "light", derived: null, image: null })).toEqual({ theme: "one-light" });
    expect(codeColors({ mode: "dark", derived: null, image: null })).toEqual({ theme: "one-dark-pro" });
  });

  it("replaces every color Shiki can use with one that reads", async () => {
    for (const [mode, palette] of [["light", light], ["dark", dark]] as const) {
      const appearance = appearanceOf({ mode, theme: null, palette });
      const { theme: name, colorReplacements } = codeColors(appearance);
      expect(codeColors(appearance)).toBe(codeColors(appearance));
      const shiki = (await bundledThemes[name]()).default;
      const used = new Set((shiki.tokenColors ?? shiki.settings ?? []).flatMap((s) => (s.settings?.foreground?.startsWith("#") ? [s.settings.foreground.toLowerCase()] : [])));
      expect(used.size).toBeGreaterThan(8);
      expect([...used].filter((c) => !colorReplacements![c])).toEqual([]);
      for (const color of Object.values(colorReplacements!)) expect(contrast(color as Hex, appearance.derived!.codeSurface)).toBeGreaterThanOrEqual(4.5);
      for (const comment of SHIKI_COLORS[mode].comment) if (mode === "dark") expect(colorReplacements![comment]).toBe(appearance.derived!.code.comment);
    }
  });

  it("colors a code block once, in the theme shown", async () => {
    const drawn = (palette: Theme["dark"] | null) => highlightCode("// note\nconst a = 1;", "typescript", false, codeColors(appearanceOf({ mode: "dark", theme: null, palette: palette ?? null })));
    const [builtIn, custom] = [await drawn(null), await drawn(dark)];
    const comment = appearanceOf({ mode: "dark", theme: null, palette: dark }).derived!.code.comment!;
    for (const html of [builtIn, custom]) expect(html.match(/<pre/g)).toHaveLength(1);
    expect(builtIn.toLowerCase()).toContain(SHIKI_COLORS.dark.comment[0]);
    expect(custom.toLowerCase()).toContain(comment);
    for (const color of SHIKI_COLORS.dark.comment) expect(custom.toLowerCase()).not.toContain(color);
  });
});

describe("a window", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A page with its own copy of the module, and nimis's answers in the test's hands. */
  async function page(saved?: ThemeState) {
    const { el, vars, classes } = root();
    const storage = new Map(saved ? [["nimis.themeState", JSON.stringify(saved)]] : []);
    const asked: ((next: ThemeState | Promise<never>) => void)[] = [];
    let tell!: (e: { type: string }) => void;
    const answer = () => new Promise<ThemeState>((resolve) => asked.push(resolve));
    vi.stubGlobal("document", { documentElement: el });
    vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) });
    const nimis = { themeState: vi.fn(answer), chooseTheme: vi.fn(answer), onEvent: (listener: typeof tell) => ((tell = listener), () => {}) };
    const system = { matches: false, listener: () => {} };
    const media = { get matches() { return system.matches; }, addEventListener: (_: string, listener: () => void) => void (system.listener = listener) };
    vi.stubGlobal("window", { matchMedia: () => media, nimis });
    const turn = (dark: boolean) => ((system.matches = dark), system.listener());
    vi.resetModules();
    const appearance = await import("./appearance");
    appearance.startAppearance();
    const reply = async (n: number, next: ThemeState | Promise<never>) => (asked[n](next), new Promise((r) => setTimeout(r)));
    return { ...appearance, el, vars, classes, turn, storage, nimis, reply, tell: (type: string) => tell({ type }) };
  }

  it("opens in its last theme, then follows each change nimis tells it about", async () => {
    const p = await page(state("t", [theme({ dark })]));
    expect(p.vars.get("--background")).toBe("#1f1410");
    await p.reply(0, state("light"));
    expect(p.vars.size).toBe(0);
    p.tell("themes-changed");
    await p.reply(1, state("t", [theme({ light })]));
    expect(p.vars.get("--background")).toBe("#f6efe2");
    expect(JSON.parse(p.storage.get("nimis.themeState")!)).toEqual(state("t", [theme({ light })]));
    p.tell("thread-updated");
    p.tell("resync");
    p.tell("events-connected");
    expect(p.nimis.themeState).toHaveBeenCalledTimes(4);
  });

  it("follows the system's light or dark setting as it changes, unless one is held", async () => {
    const p = await page();
    p.turn(true);
    expect(p.classes.has("dark")).toBe(true);
    p.setThemeState(state("t", [theme({ light, dark })]));
    expect(p.vars.get("--background")).toBe("#1f1410");
    p.turn(false);
    expect([p.vars.get("--background"), p.classes.has("dark")]).toEqual(["#f6efe2", false]);
    p.setThemeState(state("light"));
    p.turn(true);
    expect(p.classes.has("dark")).toBe(false);
  });

  it("offers a paired device a theme of its own, and shows which one is picked", async () => {
    const p = await page();
    const { AppearanceSettings } = await import("./AppearanceSettings");
    const { TooltipProvider } = await import("./components/ui/tooltip");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const drawn = (own?: string | null) => {
      p.setThemeState(state("light", [theme({ dark })], own));
      const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AppearanceSettings)));
      const checked = (pattern: RegExp) => html.match(pattern)?.[0].match(/aria-checked="(\w+)"/)?.[1];
      expect(html.match(/aria-label="Delete [^"]*"/g)).toEqual(['aria-label="Delete t"']);
      return { own: checked(/<button[^>]*id="own-theme"[^>]*>/), picked: [...html.matchAll(/<button[^>]*role="radio"[^>]*>/g)].filter(([tag]) => tag.includes('aria-checked="true"')).map(([tag]) => tag.match(/value="(\w+)"/)?.[1]) };
    };
    expect(drawn()).toEqual({ own: undefined, picked: ["light"] });
    expect(drawn(null)).toEqual({ own: "false", picked: ["light"] });
    expect(drawn("t")).toEqual({ own: "true", picked: ["t"] });
    // The comment color given is too dark for its background, and the page says that it was moved.
    expect(renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AppearanceSettings)))).toMatch(/Always dark\. \d+ colors? (?:was|were) adjusted to stay readable\./);
  }, 60_000); // Loads the whole Settings page, slow the first time on a busy machine.

  it("changes everyone's theme, or this device's alone once it has its own", async () => {
    const p = await page();
    const asks = (own: string | null | undefined, act: () => void) => {
      p.setThemeState(state("light", [], own));
      p.nimis.chooseTheme.mockClear();
      act();
      return (p.nimis.chooseTheme.mock.calls as unknown[][])[0];
    };
    expect(asks(undefined, () => void p.pickTheme("dark"))).toEqual(["dark", "shared"]);
    expect(asks(null, () => void p.pickTheme("dark"))).toEqual(["dark", "shared"]);
    expect(asks("system", () => void p.pickTheme("dark"))).toEqual(["dark", "device"]);
    expect(asks(null, () => void p.setOwnTheme(true))).toEqual(["light", "device"]);
    expect(asks("dark", () => void p.setOwnTheme(false))).toEqual([null, "device"]);
  });

  it("tells what draws with it about each change, even one with the same colors", async () => {
    // Enough of React to hear what it would draw again for.
    const heard = vi.fn();
    const react = await vi.importActual<typeof import("react")>("react");
    vi.doMock("react", () => ({ ...react, useSyncExternalStore: (subscribe: (listener: () => void) => unknown, get: () => unknown) => (subscribe(heard), get()) }));
    const p = await page();
    vi.doUnmock("react");
    p.useThemeState();
    p.setThemeState(state("light"));
    expect(heard).toHaveBeenCalledTimes(1);
    p.setThemeState(state("light", [], "light"));
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer choice when an older answer comes late", async () => {
    const p = await page();
    const chosen = p.pickTheme("t");
    await p.reply(1, state("t", [theme({ dark })]));
    await chosen;
    await p.reply(0, state("light"));
    expect(p.vars.get("--background")).toBe("#1f1410");
  });

  it("shows an older answer when the newer question failed", async () => {
    const p = await page();
    const refused = expect(p.pickTheme("gone")).rejects.toThrow("no such theme");
    await p.reply(1, Promise.reject(new Error("no such theme")));
    await refused;
    await p.reply(0, state("t", [theme({ dark })]));
    expect(p.vars.get("--background")).toBe("#1f1410");
  });

  it("keeps the theme from last time while nimis can't be reached, and follows it once it can", async () => {
    const p = await page(state("t", [theme({ dark })]));
    await p.reply(0, Promise.reject(new Error("offline")));
    expect(p.vars.get("--background")).toBe("#1f1410");
    p.tell("resync");
    await p.reply(1, state("light"));
    expect(p.vars.size).toBe(0);
  });

  it("changes theme even with no room to remember it", async () => {
    const p = await page();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); } });
    await p.reply(0, state("t", [theme({ dark })]));
    expect(p.vars.get("--background")).toBe("#1f1410");
  });
});

it("starts with the app, has a page in Settings, and colors code and toasts", () => {
  const source = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
  expect(source("main.tsx")).toMatch(/^startAppearance\(\);$/m);
  expect(source("components/ai-elements/code-block.tsx")).toContain("codeColors(useAppearance())");
  expect(source("App.tsx")).toContain("return <AppearanceSettings />;");
  expect(source("ChangesPanel.tsx")).toContain("codeColors(useAppearance())");
  expect(source("ReviewDiff.tsx")).toContain("...colors, tokenizeMaxLineLength");
  // Open code is highlighted again when they change.
  expect(source("components/ai-elements/code-block.tsx")).toContain("}, [code, language, showLineNumbers, colors]);");
  expect(source("ReviewDiff.tsx")).toContain("path, colors]);");
  // And a slow highlight for the theme before isn't drawn over it.
  expect(source("components/ai-elements/code-block.tsx")).toContain("if (live) setHtml(next);");
  expect(source("ReviewDiff.tsx")).toContain("if (live) setTokens(");
  expect(source("components/ui/sonner.tsx")).toContain("theme={mode}");
});

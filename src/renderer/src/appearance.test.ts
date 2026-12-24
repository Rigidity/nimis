import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundledThemes } from "shiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contrast, type Hex, resolveTheme, type Theme, type ThemeState } from "@shared/theme";
import { fitThemeImage, forgetThemeImages, loadThemeImage } from "./themeImage";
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

it("draws a theme with an image for text over it", () => {
  const image = { file: "a.png", width: 1, height: 1 };
  const shown = appearanceOf({ mode: "dark", theme: { ...theme({ dark }), image }, palette: dark });
  expect(shown.image).toBe("a.png");
  expect(shown.derived!.vars).toHaveProperty("page-panel");
  expect(appearanceOf({ mode: "dark", theme: theme({ dark }), palette: dark }).derived!.vars).not.toHaveProperty("page-panel");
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
  afterEach(() => (vi.unstubAllGlobals(), vi.doUnmock("./themeImage")));

  /** A page with its own copy of the module, and nimis's answers in the test's hands. */
  async function page(saved?: ThemeState) {
    const { el, vars, classes } = root();
    const storage = new Map(saved ? [["nimis.themeState", JSON.stringify(saved)]] : []);
    const asked: ((next: ThemeState | Promise<never>) => void)[] = [];
    let tell!: (e: { type: string }) => void;
    const answer = () => new Promise<ThemeState>((resolve) => asked.push(resolve));
    vi.stubGlobal("document", { documentElement: el });
    vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) });
    const nimis = { themeState: vi.fn(answer), chooseTheme: vi.fn(answer), setThemeImage: vi.fn(answer), onEvent: (listener: typeof tell) => ((tell = listener), () => {}) };
    const system = { matches: false, listener: () => {} };
    const media = { get matches() { return system.matches; }, addEventListener: (_: string, listener: () => void) => void (system.listener = listener) };
    vi.stubGlobal("window", { matchMedia: () => media, nimis });
    const turn = (dark: boolean) => ((system.matches = dark), system.listener());
    const files: Record<string, (data: string | null) => void> = {};
    const images = { load: vi.fn((file: string, _wanted: () => boolean) => new Promise<string | null>((resolve) => (files[file] = resolve))), forget: vi.fn() };
    vi.spyOn(URL, "revokeObjectURL").mockReturnValue();
    vi.doMock("./themeImage", () => ({ loadThemeImage: images.load, forgetThemeImages: images.forget }));
    vi.resetModules();
    const appearance = await import("./appearance");
    appearance.startAppearance();
    const reply = async (n: number, next: ThemeState | Promise<never>) => (asked[n](next), new Promise((r) => setTimeout(r)));
    const arrive = async (file: string, url: string | null = `blob:${file}`) => (files[file](url), new Promise((r) => setTimeout(r)));
    return { ...appearance, files, images, arrive, el, vars, classes, turn, storage, nimis, reply, tell: (type: string) => tell({ type }) };
  }

  const pictured = (id: string) => state(id, ["a", "b"].map((file) => ({ ...theme({ dark }, file), image: { file, width: 1, height: 1 } })));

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
    // An image can be taken away only from a theme that has one.
    const buttons = (next: ThemeState) => {
      p.setThemeState(next);
      return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AppearanceSettings))).match(/Remove|C\w+ image/g);
    };
    expect(buttons(pictured("a"))).toEqual(["Remove", "Change image"]);
    expect(buttons({ ...pictured("a"), shared: "dark" })).toEqual(["Choose image"]);
    expect(buttons(state("t", [theme({ dark })]))).toEqual(["Choose image"]);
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

  it("opens with its last theme's image, before nimis answers", async () => {
    const p = await page(pictured("a"));
    expect(p.images.load).toHaveBeenCalledWith("a", expect.any(Function));
    await p.arrive("a");
    expect(p.vars.get("--theme-image")).toBe('url("blob:a")');
    expect(p.nimis.themeState).toHaveBeenCalledTimes(1);
  });

  it("shows only the picked theme's image, whatever order they arrive in", async () => {
    const p = await page();
    p.setThemeState(pictured("a"));
    p.setThemeState(pictured("a"));
    expect(p.images.load).toHaveBeenCalledTimes(1);
    expect(p.el.dataset).not.toHaveProperty("themeImage");
    await p.arrive("a");
    expect([p.vars.get("--theme-image"), p.el.dataset.themeImage]).toEqual(['url("blob:a")', ""]);
    p.setThemeState(pictured("b"));
    expect(p.vars.has("--theme-image")).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:a");
    // One that's late isn't kept in place of the one shown now.
    expect(p.images.load.mock.calls.map(([, wanted]) => wanted())).toEqual([false, true]);
    p.setThemeState(pictured("a"));
    await p.arrive("b");
    expect(p.vars.has("--theme-image")).toBe(false);
    await p.arrive("a");
    expect(p.vars.get("--theme-image")).toBe('url("blob:a")');
  });

  it("sets a theme's image, and shows what comes of it", async () => {
    const p = await page();
    p.setThemeState(state("light", [theme({ dark })], "t"));
    const set = p.setThemeImage("t", "base64");
    expect(p.nimis.setThemeImage).toHaveBeenCalledWith("t", "base64");
    await p.reply(1, pictured("a"));
    await set;
    expect(p.images.load).toHaveBeenCalledWith("a", expect.any(Function));
  });

  it("draws an image asked for again even when the first try fails", async () => {
    const p = await page();
    p.setThemeState(pictured("a"));
    const first = p.files.a;
    p.setThemeState(pictured("b"));
    p.setThemeState(pictured("a"));
    first(null);
    await p.arrive("a");
    expect(p.vars.get("--theme-image")).toBe('url("blob:a")');
  });

  it("asks again for an image it couldn't get, and forgets one that's taken away", async () => {
    const p = await page();
    p.setThemeState(pictured("a"));
    await p.arrive("a", null);
    p.setThemeState(pictured("a"));
    await p.arrive("a");
    expect(p.vars.get("--theme-image")).toBe('url("blob:a")');
    expect(p.images.forget).not.toHaveBeenCalled();
    p.setThemeState(state("light"));
    expect([p.vars.size, "themeImage" in p.el.dataset]).toEqual([0, false]);
    expect(p.images.forget).toHaveBeenCalledTimes(1);
    // The copy of one shown before goes too, when the last one asked for never came.
    p.setThemeState(pictured("b"));
    await p.arrive("b", null);
    p.setThemeState(state("light"));
    expect(p.images.forget).toHaveBeenCalledTimes(2);
  });
});

describe("a device's own copy of an image", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** As much of IndexedDB as the copy needs: one store, whose requests succeed a moment later. */
  function device(refuses?: "get" | "put" | "open") {
    const kept = new Map<string, Blob>();
    const request = <T,>(result: T) => {
      const req: { result: T; onsuccess?: () => void } = { result };
      queueMicrotask(() => req.onsuccess?.());
      return req;
    };
    const refuse = () => {
      const req: { error: Error; onerror?: () => void } = { error: new Error("refused") };
      queueMicrotask(() => req.onerror?.());
      return req;
    };
    const store = { get: (k: string) => (refuses === "get" ? refuse() : request(kept.get(k))), clear: () => request(kept.clear()), put: (v: Blob, k: string) => (refuses === "put" ? refuse() : request(kept.set(k, v))) };
    vi.stubGlobal("indexedDB", { open: () => (refuses === "open" ? refuse() : request({ transaction: () => ({ objectStore: () => store }), close: () => {} })), deleteDatabase: () => kept.clear() });
    const themeImage = vi.fn(async () => `data:image/png;base64,${btoa("png")}`);
    vi.stubGlobal("window", { nimis: { themeImage } });
    return { kept, themeImage };
  }

  it("is fetched once, replaced by the next one and gone when it's forgotten", async () => {
    const { kept, themeImage } = device();
    expect(await loadThemeImage("a", () => true)).toMatch(/^blob:/);
    expect(await loadThemeImage("a", () => true)).toMatch(/^blob:/);
    expect(themeImage).toHaveBeenCalledTimes(1);
    expect(await kept.get("a")!.text()).toBe("png");
    expect(await loadThemeImage("b", () => false)).toBeNull();
    expect([...kept.keys()]).toEqual(["a"]);
    await loadThemeImage("b", () => true);
    expect([...kept.keys()]).toEqual(["b"]);
    forgetThemeImages();
    expect(kept.size).toBe(0);
  });

  it.each(["open", "get", "put"] as const)("isn't needed to show it: storage that refuses to %s", async (refuses) => {
    const { themeImage } = device(refuses);
    for (let i = 1; i <= 2; i++) {
      expect(await loadThemeImage("a", () => true)).toMatch(/^blob:/);
      expect(themeImage).toHaveBeenCalledTimes(i);
    }
  });
});

it("starts with the app, has a page in Settings, and is used by its panels, code and toasts", () => {
  const source = (file: string) => readFileSync(join(import.meta.dirname, file), "utf8");
  // With an image behind the page, whatever has text on it needs a surface of its own.
  for (const panel of ['view.kind !== "empty" && "page-panel"', "bg-sidebar sidebar-panel text-sidebar-foreground", "page-card m-auto"]) expect(source("App.tsx")).toContain(panel);
  expect(source("ErrorBoundary.tsx")).toContain('<div className="page-card ');
  // Code, changes and what floats stay solid: their colors were checked on these alone.
  for (const [file, solid] of [
    ["SidePanel.tsx", "relative flex flex-col bg-background"], ["components/ai-elements/code-block.tsx", "[&>pre]:bg-background!"],
    ["components/ai-elements/code-block.tsx", "rounded-md border bg-background text-foreground"], ["components/ui/card.tsx", "border bg-card "],
    ["components/ui/dialog.tsx", "border bg-background "], ["components/ui/popover.tsx", "border bg-popover "], ["components/ui/dropdown-menu.tsx", "border bg-popover "],
  ]) expect(source(file), file).toContain(solid);
  expect(source("main.tsx")).toMatch(/^startAppearance\(\);$/m);
  expect(source("components/ai-elements/code-block.tsx")).toContain("codeColors(useAppearance())");
  expect(source("Settings.tsx")).toMatch(/case "appearance":\s+return \(\s+<>\s+<AppearanceSettings \/>/);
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

describe("an image picked in Settings", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A browser whose JPEGs come out at `sizes` bytes, one after the other. */
  function browser(sizes: number[], width = 5000, height = 2500) {
    const drawn: number[][] = [], filled: (string | number)[][] = [];
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", async () => ({ width, height, close }));
    vi.stubGlobal("document", {
      createElement: () => {
        const canvas = {
          width: 0, height: 0,
          getContext: () => ({ fillStyle: "", fillRect(...[, , w, h]: number[]) { filled.push([this.fillStyle, w, h]); }, drawImage: (...[, , , w, h]: number[]) => drawn.push([w, h]) }),
          toBlob: (done: (blob: Blob) => void, type: string) => done(new Blob([new Uint8Array(sizes.shift()!)], { type })),
        };
        return canvas;
      },
    });
    return { drawn, filled, close };
  }
  const photo = new Blob(["photo"], { type: "image/png" });

  it("is scaled down until it's small enough, as a JPEG", async () => {
    const { drawn, filled, close } = browser([3e6, 2e6, 1e6]);
    expect(await fitThemeImage(photo, "#abcdef")).toMatchObject({ type: "image/jpeg", size: 1e6 });
    expect(drawn).toEqual([[2560, 1280], [2560, 1280], [1920, 960]]);
    // On the backdrop, for what's see-through.
    expect(filled).toEqual(drawn.map((size) => ["#abcdef", ...size]));
    expect(close).toHaveBeenCalled();
  });

  it("is drawn again even when it's small, which leaves out where it was taken", async () => {
    const { drawn } = browser([500], 800, 600);
    const small = new Blob(["with a location"], { type: "image/jpeg" });
    expect((await fitThemeImage(small, "#000000")).size).toBe(500);
    expect(drawn).toEqual([[800, 600]]);
  });

  it("is refused when it isn't a picture or stays too big", async () => {
    browser(Array<number>(5).fill(2e6));
    await expect(fitThemeImage(photo, "#000000")).rejects.toThrow("small enough");
    await expect(fitThemeImage(new Blob([], { type: "image/svg+xml" }), "#000000")).rejects.toThrow("PNG, JPEG or WebP");
  });
});

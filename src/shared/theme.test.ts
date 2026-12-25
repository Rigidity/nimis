import { describe, expect, it } from "vitest";
import {
  CODE_COLORS, contrast, derivedPalettes, derivePalette, type DerivedPalette, GRAPHIC_CONTRAST, type Hex, luminance, mix, OPTIONAL_COLORS, type Palette,
  type PaletteMode, readable, TEXT_CONTRAST, TINTS,
} from "./theme";

const SAMPLES: Record<string, [PaletteMode, Palette]> = {
  ember: ["dark", { background: "#1f1410", text: "#f5e6d8", accent: "#ff7a3d" }],
  dracula: ["dark", { background: "#282a36", text: "#f8f8f2", accent: "#bd93f9", mutedText: "#6272a4", code: { comment: "#6272a4", keyword: "#ff79c6" } }],
  sand: ["light", { background: "#f6efe2", text: "#3b2f22", accent: "#c2703d" }],
  // Close to as pale as text can be asked for, where a badge or a search's mark on a selected row is hardest to read.
  solarized: ["light", { background: "#fdf6e3", sidebar: "#eee8d5", text: "#657b83", accent: "#268bd2" }],
  "solarized night": ["dark", { background: "#002b36", panel: "#073642", text: "#839496", accent: "#268bd2" }],
  orchid: ["dark", { background: "#851ccf", sidebar: "#0b1fba", text: "#c0d7a2", accent: "#d844e5", success: "#a86624", warning: "#4cc2fe", merged: "#4bf280" }],
  // Over an image, a warning on a hovered tint of itself is hardest to read on a half-strength card.
  rust: ["light", { background: "#a23f0b", panel: "#30fd19", text: "#bdde40", accent: "#aeb731", mutedText: "#dc5cec", success: "#f22ca0", error: "#dcfe45", info: "#82eb08", merged: "#c6d3a7" }],
  // Vivid surfaces, a palette for the wrong mode, one gray for everything, and the extremes.
  neon: ["dark", { background: "#0000ff", sidebar: "#ff00ff", panel: "#00ff00", text: "#00ffff", accent: "#ffff00" }],
  inverted: ["light", { background: "#101010", text: "#f5f5f5", accent: "#ffee00" }],
  gray: ["dark", { background: "#808080", text: "#808080", accent: "#808080", mutedText: "#808080" }],
  white: ["light", { background: "#ffffff", text: "#ffffff", accent: "#ffffff", error: "#ffffff" }],
  black: ["dark", { background: "#000000", text: "#000000", accent: "#000000", error: "#000000" }],
};

/** A repeatable stream of random palettes, so a failure can be run again. */
function randomPalettes(count: number): [PaletteMode, Palette][] {
  let seed = 20261222;
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const hex = () => `#${Math.floor(next() * 2 ** 24).toString(16).padStart(6, "0")}` as Hex;
  // Often without the colors a palette may leave out.
  const some = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.filter(() => next() < 0.7).map((k) => [k, hex()])) as Partial<Record<K, Hex>>;
  return Array.from({ length: count }, (_, i) => [i % 2 ? "light" : "dark", { background: hex(), text: hex(), accent: hex(), ...some(OPTIONAL_COLORS), code: some(CODE_COLORS) }]);
}

const SOLID = ["background", "card", "popover", "muted", "accent", "secondary", "input", "sidebar", "sidebar-accent"];
const BASES = ["background", "card", "popover", "muted", "sidebar"];
const TEXTS = ["foreground", "card-foreground", "popover-foreground", "secondary-foreground", "accent-foreground", "sidebar-foreground", "sidebar-accent-foreground", "foreground-soft", "muted-foreground", "primary", "success", "warning", "warning-strong", "destructive", "destructive-strong", "info", "merged"];
const FILLS = ["success", "warning", "destructive", "info", "merged"];

/** Every pair of a derived palette that falls short, each checked on its own rather than by the derivation's shortcuts. */
function failures({ vars, code, codeSurface }: DerivedPalette, pixels: Hex[] = []): string[] {
  // The page and the sidebar over each pixel of an image are surfaces like the others.
  const over = Object.fromEntries(pixels.flatMap((pixel) => [["background", "page-panel"], ["sidebar", "sidebar-panel"]].map(([panel, strength]) =>
    [`${panel} over ${pixel}`, mix(vars[panel] as Hex, pixel, parseFloat(vars[strength]) / 100)])));
  const SURFACES = [...SOLID, ...Object.keys(over)], PLAIN = [...BASES, ...Object.keys(over)];
  const v = (name: string) => over[name] ?? (vars[name] as Hex);
  const out: string[] = [];
  const light = new Map<Hex, number>();
  const lum = (color: Hex) => light.get(color) ?? (light.set(color, luminance(color)), light.get(color)!);
  const check = (what: string, color: Hex, under: Hex, target: number) => {
    const [a, b] = [lum(color), lum(under)];
    const got = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (!(got >= target)) out.push(`${what}: ${color} on ${under} is ${got.toFixed(2)}, not ${target}`);
  };
  for (const text of TEXTS) {
    for (const surface of SURFACES) check(`${text} on ${surface}`, v(text), v(surface), TEXT_CONTRAST);
    // Half-strength layers, as bg-muted/40 or hover:bg-accent/50 make them.
    for (const top of SURFACES) for (const under of PLAIN) check(`${text} on ${top}/50 over ${under}`, v(text), mix(v(top), v(under), 0.5), TEXT_CONTRAST);
    // Badges sit on selected and hovered rows too.
    for (const fill of FILLS) for (const surface of SURFACES) {
      for (const tint of [TINTS.row, TINTS.notice]) check(`${text} on ${fill} tint over ${surface}`, v(text), mix(v(`${fill}-fill`), v(surface), tint), TEXT_CONTRAST);
    }
  }
  // Over an image, rows and cards are half-strength themselves (styles.css), with hovered rows, chips and tables on them.
  for (const pixel of pixels) for (const [panel, tops, layers] of [
    ["sidebar", ["sidebar-accent"], ["sidebar-accent"]],
    ["background", ["card", "secondary", "sidebar"], ["accent", "muted", "background"]],
  ] as const) for (const top of tops) for (const layer of layers) {
    const under = mix(v(layer), mix(v(top), v(`${panel} over ${pixel}`), 0.5), 0.5);
    // A table's header is a third layer.
    if (layer === "background") for (const text of TEXTS) check(`${text} on a header in ${top}/50 over ${panel} over ${pixel}`, v(text), mix(v("muted"), under, 0.5), TEXT_CONTRAST);
    for (const text of TEXTS) check(`${text} on ${layer}/50 over ${top}/50 over ${panel} over ${pixel}`, v(text), under, TEXT_CONTRAST);
    for (const fill of FILLS) check(`${fill} badge on ${layer}/50 over ${top}/50 over ${panel} over ${pixel}`, v(fill), mix(v(`${fill}-fill`), under, TINTS.notice), TEXT_CONTRAST);
  }
  for (const pixel of pixels) for (const [panel, top] of [["background", "card"], ["background", "secondary"], ["sidebar", "sidebar-accent"]]) {
    const under = mix(v(top), v(`${panel} over ${pixel}`), 0.5);
    const where = `${top}/50 over ${panel} over ${pixel}`;
    for (const fill of FILLS) {
      for (const text of TEXTS) for (const tint of [TINTS.row, TINTS.notice]) check(`${text} on ${fill} tint over ${where}`, v(text), mix(v(`${fill}-fill`), under, tint), TEXT_CONTRAST);
      check(`${fill} on its own tint over ${where} under the pointer`, v(fill), mix(v(`${fill}-fill`), under, TINTS.hover), TEXT_CONTRAST);
    }
    check(`a search's mark on ${where}`, v("foreground"), mix(v("warning-fill"), under, TINTS.hover), TEXT_CONTRAST);
  }
  for (const fill of FILLS) {
    for (const surface of SURFACES) check(`${fill} on its own tint over ${surface} under the pointer`, v(fill), mix(v(`${fill}-fill`), v(surface), TINTS.hover), TEXT_CONTRAST);
    for (const surface of PLAIN) check(`${fill} bar on ${surface}`, v(`${fill}-fill`), v(surface), GRAPHIC_CONTRAST);
  }
  for (const fill of FILLS) for (const top of SURFACES) for (const under of PLAIN) {
    check(`${fill} badge on ${top}/50 over ${under}`, v(fill), mix(v(`${fill}-fill`), mix(v(top), v(under), 0.5), TINTS.notice), TEXT_CONTRAST);
  }
  for (const surface of SURFACES) check(`text added on ${surface}`, v("foreground"), mix(v("added"), v(surface), TINTS.notice), TEXT_CONTRAST);
  for (const surface of SURFACES) check(`a search's mark on ${surface}`, v("foreground"), mix(v("warning-fill"), v(surface), TINTS.hover), TEXT_CONTRAST);
  for (const [label, fill] of [["primary-foreground", "primary-fill"], ["sidebar-primary-foreground", "sidebar-primary"], ["destructive-foreground", "destructive-button"]]) {
    check(label, v(label), v(fill), TEXT_CONTRAST);
    for (const surface of SURFACES) check(`${label} under the pointer`, v(label), mix(v(fill), v(surface), 0.9), TEXT_CONTRAST);
  }
  // Tooltips and the stop button are the page's colors the other way around.
  for (const strength of [1, 0.85]) check("inverted", v("background"), mix(v("foreground"), v("background"), strength), TEXT_CONTRAST);
  for (const surface of SURFACES) for (const graphic of ["ring", "sidebar-ring", "input-border", "foreground-bar", "primary-fill"]) check(`${graphic} on ${surface}`, v(graphic), v(surface), GRAPHIC_CONTRAST);
  for (const surface of PLAIN) for (let i = 1; i <= 9; i++) check(`chart-${i} on ${surface}`, v(`chart-${i}`), v(surface), GRAPHIC_CONTRAST);
  for (const [name, color] of [...Object.entries(code), ["any other", readable("#7f7f7f", codeSurface, vars.background && luminance(v("background")) < 0.2 ? "dark" : "light")]] as [string, Hex][]) {
    check(`code ${name}`, color, v("background"), TEXT_CONTRAST);
    for (const fill of ["success-fill", "destructive-fill"]) {
      const row = mix(v(fill), v("background"), TINTS.row);
      check(`code ${name} on a ${fill} row`, color, row, TEXT_CONTRAST);
      check(`code ${name} on a changed word`, color, mix(v(fill), row, TINTS.word), TEXT_CONTRAST);
    }
  }
  return out;
}

describe("derivePalette", () => {
  it.each(Object.entries(SAMPLES))("makes every pairing readable: %s", (_, [mode, palette]) => {
    expect(failures(derivePalette(palette, mode))).toEqual([]);
  });

  it("makes every pairing readable for palettes picked at random", () => {
    for (const [mode, palette] of randomPalettes(300)) {
      const wrong = failures(derivePalette(palette, mode));
      expect(wrong, JSON.stringify({ mode, palette })).toEqual([]);
    }
  });

  it("makes every pairing readable over any pixel of an image", () => {
    const pixels: Hex[] = ["#000000", "#ffffff", "#ff0000", "#00ff00", "#0000ff"];
    for (const [mode, palette] of [...Object.values(SAMPLES), ...randomPalettes(20)]) {
      const derived = derivePalette(palette, mode, true);
      expect(failures(derived, pixels), JSON.stringify({ mode, palette })).toEqual([]);
      for (const panel of ["page-panel", "sidebar-panel"]) {
        expect(parseFloat(derived.vars[panel])).toBeGreaterThanOrEqual(70);
        expect(parseFloat(derived.vars[panel])).toBeLessThanOrEqual(88);
      }
    }
    expect(derivePalette(SAMPLES.ember[1], "dark").vars).not.toHaveProperty("page-panel");
    // As much of the image as it may, where the page's color leaves room for it.
    for (const [name, share] of [["black", "73%"], ["white", "80%"]] as const) expect(derivePalette(SAMPLES[name][1], SAMPLES[name][0], true).vars["page-panel"], name).toBe(share);
  });

  it("draws and reports a theme's palettes for the image behind them", () => {
    const palettes = { light: SAMPLES.sand[1], dark: SAMPLES.dracula[1] };
    const [plain, over] = [derivedPalettes(palettes), derivedPalettes({ ...palettes, image: { file: "a.png", width: 1, height: 1 } })];
    expect(plain.map((p) => p.mode)).toEqual(["light", "dark"]);
    expect(plain[0].vars).not.toHaveProperty("page-panel");
    expect(over).toEqual([derivePalette(palettes.light, "light", true), derivePalette(palettes.dark, "dark", true)]);
    expect(over[1].corrections).not.toEqual(plain[1].corrections);
  });

  it("leaves readable colors alone and reports nothing", () => {
    const [mode, palette] = SAMPLES.ember;
    const { vars, corrections } = derivePalette(palette, mode);
    expect(corrections).toEqual([]);
    expect(vars).toMatchObject({ background: "#1f1410", foreground: "#f5e6d8", "primary-fill": "#ff7a3d", primary: "#ff7a3d" });
  });

  it("moves a color only as far as it needs and says what changed", () => {
    const { vars, corrections } = derivePalette(SAMPLES.dracula[1], "dark");
    const muted = corrections.find((c) => c.color === "mutedText")!;
    expect(muted).toMatchObject({ palette: "dark", from: "#6272a4", to: vars["muted-foreground"] });
    expect(muted.contrast!.before).toBeLessThan(TEXT_CONTRAST);
    expect(muted.contrast!.after).toBeGreaterThanOrEqual(TEXT_CONTRAST);
    expect(muted.contrast!.after).toBeLessThan(TEXT_CONTRAST + 0.15);
    expect(corrections.map((c) => c.color)).toContain("code.comment");
    expect(corrections.map((c) => c.color)).not.toContain("background");
  });

  it("says every color it moved, and moves text no further than it needs", () => {
    const drawn: Record<string, string[]> = {
      background: ["background"], sidebar: ["sidebar"], panel: ["card"], text: ["foreground"], mutedText: ["muted-foreground"], accent: ["primary", "ring"],
      success: ["success", "success-fill"], warning: ["warning", "warning-fill"], error: ["destructive", "destructive-fill", "destructive-button"], info: ["info", "info-fill"], merged: ["merged", "merged-fill"],
    };
    let moved = 0;
    for (const [mode, palette] of randomPalettes(60)) {
      const { vars, corrections, code } = derivePalette(palette, mode);
      for (const [color, names] of Object.entries(drawn)) for (const name of names) {
        const from = palette[color as "text"];
        if (!from || vars[name] === from) continue;
        moved++;
        expect(corrections, `${color} as ${name} in ${JSON.stringify({ mode, palette })}`).toContainEqual(expect.objectContaining({ palette: mode, from, to: vars[name] }));
      }
      for (const [key, to] of Object.entries(code)) if (to !== palette.code![key as "comment"]) expect(corrections).toContainEqual(expect.objectContaining({ color: `code.${key}`, to }));
      for (const { color, contrast } of corrections) if (/^(?:mutedText|success|warning|error|info|merged|accent as text)$|^code/.test(color)) {
        expect(contrast!.after, color).toBeGreaterThanOrEqual(TEXT_CONTRAST);
        expect(contrast!.after, color).toBeLessThan(TEXT_CONTRAST + 0.2);
      }
      if (corrections.some((c) => c.color === "error as a button")) {
        const [label, red] = [vars["destructive-foreground"] as Hex, vars["destructive-button"] as Hex];
        expect(Math.min(...[red, ...SOLID.map((s) => mix(red, vars[s] as Hex, 0.9))].map((under) => contrast(label, under)))).toBeLessThan(TEXT_CONTRAST + 0.2);
      }
      // Buttons need less, but a label on them has to read too.
      const button = corrections.find((c) => c.color === "accent");
      if (button) expect(button.contrast!.after).toBeGreaterThanOrEqual(GRAPHIC_CONTRAST);
      if (button) expect(button.contrast!.after).toBeLessThan(GRAPHIC_CONTRAST + 0.6);
      // Text is also a fill, at 85% under the pointer, which can take it a little further.
      const text = corrections.find((c) => c.color === "text");
      const page = vars.background as Hex;
      if (text) expect(Math.min(text.contrast!.after, contrast(mix(text.to, page, 0.85), page))).toBeLessThan(TEXT_CONTRAST + 0.2);
      // A surface stops as soon as it's clearly light or dark, short of white or black.
      for (const { color, to } of corrections) if (/^(?:background|sidebar|panel)$/.test(color)) {
        if (mode === "light") expect(luminance(to), color).toBeLessThan(0.61);
        else expect(luminance(to), color).toBeGreaterThan(0.055);
      }
    }
    expect(moved).toBeGreaterThan(100);
  });

  it("moves a surface that's neither light nor dark, and never one of the wrong mode past its limit", () => {
    const { vars, corrections } = derivePalette(SAMPLES.inverted[1], "light");
    expect(corrections.find((c) => c.color === "background")).toMatchObject({ from: "#101010", contrast: null });
    expect(luminance(vars.background as Hex)).toBeGreaterThanOrEqual(0.6);
  });

  it("gives no color that isn't checked here", () => {
    const labels = ["primary-foreground", "sidebar-primary-foreground", "destructive-foreground"], fills = [...FILLS.map((f) => `${f}-fill`), "primary-fill", "sidebar-primary", "destructive-button", "added"];
    const checked = new Set([...TEXTS, ...SOLID, ...labels, ...fills, "ring", "sidebar-ring", "input-border", "foreground-bar"]);
    const { vars } = derivePalette(SAMPLES.ember[1], "dark");
    // Dividers aren't held to a contrast.
    expect(Object.keys(vars).filter((name) => !checked.has(name) && !/^chart-[1-9]$/.test(name))).toEqual(["border", "sidebar-border", "diff-word"]);
  });

  it("gives only solid colors", () => {
    const { vars } = derivePalette(SAMPLES.sand[1], "light");
    for (const [name, value] of Object.entries(vars)) if (name !== "diff-word") expect(value, name).toMatch(/^#[0-9a-f]{6}$/);
  });
});

it("measures contrast as WCAG does", () => {
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21);
  expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
});

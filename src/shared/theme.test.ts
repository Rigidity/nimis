import { describe, expect, it } from "vitest";
import {
  CODE_COLORS, contrast, derivePalette, type DerivedPalette, GRAPHIC_CONTRAST, type Hex, isHex, luminance, mix, type Palette,
  type PaletteMode, readable, TEXT_CONTRAST, TINTS,
} from "./theme";

const SAMPLES: Record<string, [PaletteMode, Palette]> = {
  ember: ["dark", { background: "#1f1410", text: "#f5e6d8", accent: "#ff7a3d" }],
  dracula: ["dark", { background: "#282a36", text: "#f8f8f2", accent: "#bd93f9", mutedText: "#6272a4", code: { comment: "#6272a4", keyword: "#ff79c6" } }],
  sand: ["light", { background: "#f6efe2", text: "#3b2f22", accent: "#c2703d" }],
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
  return Array.from({ length: count }, (_, i) => [i % 2 ? "light" : "dark", {
    background: hex(), sidebar: hex(), panel: hex(), text: hex(), mutedText: hex(), accent: hex(),
    success: hex(), warning: hex(), error: hex(), info: hex(), merged: hex(),
    code: Object.fromEntries(CODE_COLORS.map((c) => [c, hex()])),
  }]);
}

const SURFACES = ["background", "card", "popover", "muted", "accent", "secondary", "input", "sidebar", "sidebar-accent"];
const PLAIN = ["background", "card", "popover", "muted", "sidebar"];
const TEXTS = ["foreground", "foreground-soft", "muted-foreground", "primary", "success", "warning", "warning-strong", "destructive", "destructive-strong", "info", "merged"];
const FILLS = ["success", "warning", "destructive", "info", "merged"];

/** Every pair of a derived palette that falls short, each checked on its own rather than by the derivation's shortcuts. */
function failures({ vars, code, codeSurface }: DerivedPalette): string[] {
  const v = (name: string) => vars[name] as Hex;
  const out: string[] = [];
  const check = (what: string, color: Hex, under: Hex, target: number) => {
    const got = contrast(color, under);
    if (!(got >= target)) out.push(`${what}: ${color} on ${under} is ${got.toFixed(2)}, not ${target}`);
  };
  for (const text of TEXTS) {
    for (const surface of SURFACES) check(`${text} on ${surface}`, v(text), v(surface), TEXT_CONTRAST);
    // Half-strength layers, as bg-muted/40 or hover:bg-accent/50 make them.
    for (const top of SURFACES) for (const under of PLAIN) check(`${text} on ${top}/50 over ${under}`, v(text), mix(v(top), v(under), 0.5), TEXT_CONTRAST);
    for (const fill of FILLS) for (const surface of PLAIN) {
      for (const tint of [TINTS.row, TINTS.notice]) check(`${text} on ${fill} tint over ${surface}`, v(text), mix(v(`${fill}-fill`), v(surface), tint), TEXT_CONTRAST);
    }
  }
  for (const fill of FILLS) for (const surface of PLAIN) {
    check(`${fill} on its own tint under the pointer`, v(fill), mix(v(`${fill}-fill`), v(surface), TINTS.hover), TEXT_CONTRAST);
    check(`${fill} bar on ${surface}`, v(`${fill}-fill`), v(surface), GRAPHIC_CONTRAST);
  }
  for (const surface of PLAIN) check("a search's mark", v("foreground"), mix(v("warning-fill"), v(surface), TINTS.hover), TEXT_CONTRAST);
  for (const [label, fill] of [["primary-foreground", "primary"], ["sidebar-primary-foreground", "sidebar-primary"], ["destructive-foreground", "destructive-button"], ["selection-foreground", "selection"]]) {
    check(label, v(label), v(fill), TEXT_CONTRAST);
    for (const surface of SURFACES) check(`${label} under the pointer`, v(label), mix(v(fill), v(surface), 0.9), TEXT_CONTRAST);
  }
  // Tooltips and the stop button are the page's colors the other way around.
  for (const strength of [1, 0.85]) check("inverted", v("background"), mix(v("foreground"), v("background"), strength), TEXT_CONTRAST);
  for (const surface of SURFACES) for (const graphic of ["ring", "sidebar-ring", "input-border", "foreground-bar"]) check(`${graphic} on ${surface}`, v(graphic), v(surface), GRAPHIC_CONTRAST);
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
    const derived = derivePalette(palette, mode);
    expect(failures(derived)).toEqual([]);
    expect(derived.lowestTextContrast).toBeGreaterThanOrEqual(TEXT_CONTRAST);
  });

  it("makes every pairing readable for palettes picked at random", () => {
    for (const [mode, palette] of randomPalettes(300)) {
      const wrong = failures(derivePalette(palette, mode));
      expect(wrong, JSON.stringify({ mode, palette })).toEqual([]);
    }
  });

  it("leaves readable colors alone and reports nothing", () => {
    const [mode, palette] = SAMPLES.ember;
    const { vars, corrections } = derivePalette(palette, mode);
    expect(corrections).toEqual([]);
    expect(vars).toMatchObject({ background: "#1f1410", foreground: "#f5e6d8", primary: "#ff7a3d" });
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

  it("moves a surface that's neither light nor dark, and never one of the wrong mode past its limit", () => {
    const { vars, corrections } = derivePalette(SAMPLES.inverted[1], "light");
    expect(corrections.find((c) => c.color === "background")).toMatchObject({ from: "#101010", contrast: null });
    expect(luminance(vars.background as Hex)).toBeGreaterThanOrEqual(0.6);
  });

  it("gives only solid colors", () => {
    const { vars } = derivePalette(SAMPLES.sand[1], "light");
    for (const [name, value] of Object.entries(vars)) if (name !== "diff-word") expect(isHex(value), `${name}: ${value}`).toBe(true);
  });
});

it("measures contrast as WCAG does", () => {
  expect(contrast("#000000", "#ffffff")).toBeCloseTo(21);
  expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
});

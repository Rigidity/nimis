// How code is highlighted: with Shiki's One Light or One Dark Pro, whose colors a custom theme replaces
// with its own, or with the same ones corrected so they read on its background and in its diffs.

import { type CodeColor, type DerivedPalette, type Hex, type PaletteMode, readable } from "@shared/theme";
import type { Appearance } from "./appearance";

export const CODE_THEMES = { light: "one-light", dark: "one-dark-pro" } as const satisfies Record<PaletteMode, string>;

/** Every color each Shiki theme gives text, by what it's mostly for; `other` holds the rest, `text` the plain one. */
export const SHIKI_COLORS: Record<PaletteMode, Record<CodeColor | "text" | "other", Hex[]>> = {
  light: {
    text: ["#383a42"], comment: ["#a0a1a7"], keyword: ["#a626a4"], string: ["#50a14f"], function: ["#4078f2"],
    constant: ["#986801"], type: ["#c18401"], variable: ["#e45649"], operator: ["#0184bc"], other: ["#ca1243", "#000000", "#696c77"],
  },
  dark: {
    text: ["#abb2bf"], comment: ["#7f848e", "#5c6370"], keyword: ["#c678dd"], string: ["#98c379"], function: ["#61afef"],
    constant: ["#d19a66"], type: ["#e5c07b"], variable: ["#e06c75"], operator: ["#56b6c2"], other: ["#ffffff", "#f44747", "#be5046"],
  },
};

export interface CodeColors {
  theme: (typeof CODE_THEMES)[PaletteMode];
  colorReplacements?: Record<string, string>;
}

function replacements({ mode, code, codeSurface, vars }: DerivedPalette): Record<string, string> {
  return Object.fromEntries(Object.entries(SHIKI_COLORS[mode]).flatMap(([role, colors]) =>
    colors.map((color) => [color, role === "text" ? readable(vars.foreground as Hex, codeSurface, mode) : code[role as CodeColor] ?? readable(color, codeSurface, mode)])));
}

const cache = new WeakMap<Appearance, CodeColors>();
const BUILT_IN = { light: { theme: CODE_THEMES.light }, dark: { theme: CODE_THEMES.dark } };

/** The same object for the same appearance, so it can be an effect's dependency. */
export function codeColors(appearance: Appearance): CodeColors {
  if (!appearance.derived) return BUILT_IN[appearance.mode];
  let colors = cache.get(appearance);
  if (!colors) cache.set(appearance, (colors = { theme: CODE_THEMES[appearance.mode], colorReplacements: replacements(appearance.derived) }));
  return colors;
}

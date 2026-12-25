// Themes: a few colors the user (or an agent) chose, turned into every color the UI uses, each checked
// for contrast. Nothing here refuses a color for being hard to read: it's moved just far enough, and the
// move is reported. The backend uses this to check and report, the window to draw.
//
// Text is lighter than every surface in a dark palette and darker in a light one, so what reads on the
// lightest surface (or the darkest) reads on all. Layers count as surfaces too: a tint over each surface,
// and one surface at half strength over another, since a mix of two hues can be darker than either.

export type Hex = `#${string}`;
export type PaletteMode = "light" | "dark";

/** Code colors a palette may set; the others come from Nimis's own highlighting, corrected like these. */
export const CODE_COLORS = ["comment", "keyword", "string", "function", "constant", "type", "variable", "operator"] as const;
export type CodeColor = (typeof CODE_COLORS)[number];

/** The colors a palette must have. */
export const REQUIRED_COLORS = ["background", "text", "accent"] as const;
/** The ones worked out from those when left out. */
export const OPTIONAL_COLORS = ["sidebar", "panel", "mutedText", "success", "warning", "error", "info", "merged"] as const;

/** One appearance of a theme, in solid lowercase colors (#rrggbb). */
export type Palette = Record<(typeof REQUIRED_COLORS)[number], Hex> &
  Partial<Record<(typeof OPTIONAL_COLORS)[number], Hex>> & { code?: Partial<Record<CodeColor, Hex>> };

/** A color that was moved so it can be read (or so text can be read on it). */
export interface Correction {
  palette: PaletteMode;
  /** The palette's name for it, like "mutedText" or "code.comment", or "accent as text" where the accent colors text rather than a button. */
  color: string;
  from: Hex;
  to: Hex;
  /** Its contrast with the surface it's hardest to read on, or null for a surface that was moved. */
  contrast: { before: number; after: number } | null;
}

/** Everything the UI needs to draw a palette. */
export interface DerivedPalette {
  mode: PaletteMode;
  /** CSS custom properties, by name. */
  vars: Record<string, string>;
  /** The code colors asked for, corrected. */
  code: Partial<Record<CodeColor, Hex>>;
  /** The surface code is hardest to read on, for correcting the rest of the highlighting (see readable). */
  codeSurface: Hex;
  corrections: Correction[];
}

/** WCAG AA for text, and for what isn't text but has to be seen: field outlines, the focus outline, bars. */
export const TEXT_CONTRAST = 4.5;
export const GRAPHIC_CONTRAST = 3;

/**
 * How light a dark palette's surfaces may be, and how dark a light one's, as luminance. Past these no
 * colored text can be told apart from plain text and still read on a tinted notice.
 */
const DARKEST_LIGHT = 0.6;
const LIGHTEST_DARK = 0.06;

/** How strongly a status color tints what's behind it: a notice or badge, one under the pointer, and a diff's row and changed words. */
export const TINTS = { notice: 0.15, hover: 0.25, row: 0.1, word: 0.15 } as const;

/**
 * How solid the page and the sidebar may be over a background image, in percent. They always let a trace of
 * it through, so surfaces are moved to make room for one.
 */
const MOST_SOLID = 88;

type Rgb = readonly [number, number, number];
type Lch = readonly [number, number, number];

const toRgb = (hex: Hex): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as unknown as Rgb;
const toHex = (rgb: Rgb): Hex => `#${rgb.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, "0")).join("")}`;
const linear = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const gamma = (v: number) => (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);

/** WCAG relative luminance, 0 to 1. */
export function luminance(hex: Hex): number {
  const [r, g, b] = toRgb(hex).map(linear);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
/** WCAG contrast of two solid colors, 1 to 21. */
export const contrast = (a: Hex, b: Hex): number => ratio(luminance(a), luminance(b));

/** `top` at `alpha` over `under`, as a browser draws it. */
export function mix(top: Hex, under: Hex, alpha: number): Hex {
  const [a, b] = [toRgb(top), toRgb(under)];
  return toHex(a.map((v, i) => v * alpha + b[i] * (1 - alpha)) as unknown as Rgb);
}

function toLch(hex: Hex): Lch {
  const [r, g, b] = toRgb(hex).map(linear);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, Math.hypot(A, B), Math.atan2(B, A)];
}

/** An OKLCH color as hex, with less chroma when the screen can't show that much at that lightness. */
function fromLch([L, C, h]: Lch): Hex {
  const at = (chroma: number): Rgb => {
    const a = chroma * Math.cos(h), b = chroma * Math.sin(h);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    return [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
  };
  const fits = (rgb: Rgb) => rgb.every((v) => v >= -0.0005 && v <= 1.0005);
  let chroma = C;
  if (!fits(at(C))) {
    let low = 0, high = C;
    for (let i = 0; i < 20; i++) {
      chroma = (low + high) / 2;
      if (fits(at(chroma))) low = chroma;
      else high = chroma;
    }
    chroma = low;
  }
  return toHex(at(chroma).map((v) => gamma(Math.max(0, v))) as unknown as Rgb);
}

/** `color` moved as little as possible toward white (`up`) or black until `ok`. White or black must be ok. */
function shift(color: Hex, up: boolean, ok: (candidate: Hex) => boolean): Hex {
  if (ok(color)) return color;
  const [L, C, h] = toLch(color);
  let miss = L, hit = up ? 1 : 0;
  for (let i = 0; i < 24; i++) {
    const middle = (miss + hit) / 2;
    if (ok(fromLch([middle, C, h]))) hit = middle;
    else miss = middle;
  }
  return fromLch([hit, C, h]);
}

/** `color`, moved just far enough to have `target` contrast with `surface` in a palette of this mode. */
export function readable(color: Hex, surface: Hex, mode: PaletteMode, target: number = TEXT_CONTRAST): Hex {
  const under = luminance(surface);
  const up = mode === "dark";
  return shift(color, up, (c) => (luminance(c) > under) === up && ratio(luminance(c), under) >= target);
}

/** The surface text is hardest to read on: the lightest in a dark palette, the darkest in a light one. */
function hardest(surfaces: Hex[], mode: PaletteMode): Hex {
  return surfaces.reduce((a, b) => (mode === "dark" ? luminance(b) > luminance(a) : luminance(b) < luminance(a)) ? b : a);
}

const STATUSES = ["success", "warning", "error", "info", "merged"] as const;
type Status = (typeof STATUSES)[number];
/** Nimis's own status colors as fills (styles.css), for a palette that doesn't set them. */
export const STATUS_DEFAULTS: Record<PaletteMode, Record<Status, Hex>> = {
  light: { success: "#009966", warning: "#e17100", error: "#e7000b", info: "#155dfc", merged: "#7c3aed" },
  dark: { success: "#00bc7d", warning: "#f9a93d", error: "#ff6467", info: "#51a2ff", merged: "#a684ff" },
};
/** Tailwind's sky, amber, violet, emerald, rose, pink, indigo, teal and zinc, as --chart-1 to --chart-9 have them. */
export const CHART_DEFAULTS: Hex[] = ["#00a6f4", "#fe9a00", "#8e51ff", "#00bc7d", "#ff2056", "#fb64b6", "#7c86ff", "#00d5be", "#9f9fa9"];

/**
 * Every color of a palette, corrected wherever it couldn't be read. With `image`, the page and the sidebar
 * let a background image through, only so far that text reads over any pixel, black and white included:
 * every other color gives a luminance between those two. So the image itself needn't be looked at.
 */
export function derivePalette(palette: Palette, mode: PaletteMode, image = false): DerivedPalette {
  const dark = mode === "dark";
  const corrections: Correction[] = [];
  const report = (color: string, from: Hex | undefined, to: Hex, against?: Hex) => {
    if (!from || from === to) return;
    corrections.push({ palette: mode, color, from, to, contrast: against ? { before: contrast(from, against), after: contrast(to, against) } : null });
  };

  // Surfaces first: text can only be fitted to surfaces that are clearly light or clearly dark.
  const allowed = (c: Hex) => (dark ? luminance(c) <= LIGHTEST_DARK : luminance(c) >= DARKEST_LIGHT);
  const surface = (color: Hex, ok = allowed) => shift(color, !dark, ok);
  /** `panel`, `share` percent of it, over the image's worst pixel. */
  const over = (panel: Hex, share: number, pixel: Hex = dark ? "#ffffff" : "#000000") => mix(panel, pixel, share / 100);
  const page = (c: Hex) => allowed(image ? over(c, MOST_SOLID) : c);
  const background = surface(palette.background, page);
  const sidebar = surface(palette.sidebar ?? mix(dark ? "#ffffff" : "#000000", background, dark ? 0.02 : 0.015), page);
  const card = surface(palette.panel ?? (dark ? mix("#ffffff", background, 0.04) : background));
  report("background", palette.background, background);
  report("sidebar", palette.sidebar, sidebar);
  report("panel", palette.panel, card);
  /** Hover and selected rows, and quiet fills: a touch of white in a dark palette or black in a light one, as a surface of its own. */
  const raised = (base: Hex, amount: number) => surface(mix(dark ? "#ffffff" : "#000000", base, amount));
  const popover = palette.panel ? card : dark ? raised(background, 0.055) : background;
  const muted = raised(background, dark ? 0.065 : 0.035);
  const accent = raised(palette.panel ? card : background, dark ? 0.08 : 0.045);
  const sidebarAccent = raised(sidebar, dark ? 0.075 : 0.06);
  const input = raised(background, dark ? 0.1 : 0.06);
  /** The least of a panel that keeps it clearly light or dark over any image. */
  const shareOf = (panel: Hex) => {
    let share = 0;
    while (share < MOST_SOLID && !allowed(over(panel, share))) share++;
    return share;
  };
  const panels = { page: shareOf(background), sidebar: shareOf(sidebar) };
  const overImage = image ? (["#ffffff", "#000000"] as const).flatMap((pixel) => [over(background, panels.page, pixel), over(sidebar, panels.sidebar, pixel)]) : [];
  const plain = [background, sidebar, card, popover, muted, ...overImage];
  const solid = [...plain, accent, sidebarAccent, input];
  const surfaces = [...solid, ...solid.flatMap((top) => plain.map((under) => mix(top, under, 0.5)))];
  // Over an image, rows and cards are at half strength (styles.css), and are tinted like the solid ones.
  const seeThrough = overImage.flatMap((under) => [card, accent, sidebarAccent].map((top) => mix(top, under, 0.5)));
  const tints = (color: Hex, strength: number) => [...solid, ...seeThrough].map((under) => mix(color, under, strength));

  // Status colors are also fills: bars, dots, and tints behind notices and badges, which any text may sit
  // on. As fills they're held near the least contrast a bar needs, so a tint barely changes how light the
  // surface is, and text needn't move far to read on it.
  const base = hardest(plain, mode);
  const layered = hardest(surfaces, mode);
  const asked = (key: Status) => palette[key] ?? STATUS_DEFAULTS[mode][key];
  const fill = Object.fromEntries(STATUSES.map((key) => {
    const enough = readable(asked(key), base, mode, GRAPHIC_CONTRAST);
    const color = shift(enough, !dark, (c) => contrast(c, base) <= GRAPHIC_CONTRAST + 0.4);
    report(`${key} as a fill`, palette[key], color, base);
    return [key, color];
  })) as Record<Status, Hex>;
  const worst = hardest([...surfaces, ...STATUSES.flatMap((key) => tints(fill[key], TINTS.notice))], mode);
  const status = Object.fromEntries(STATUSES.map((key) => {
    const under = hardest([worst, ...tints(fill[key], TINTS.hover)], mode);
    const color = readable(asked(key), under, mode);
    report(key, palette[key], color, under);
    return [key, color];
  })) as Record<Status, Hex>;

  // Plain text also has a search's marks behind it.
  const marked = hardest([worst, ...tints(fill.warning, TINTS.hover)], mode);
  // Tooltips and the stop button turn text's color into a fill, down to 85% of it under the pointer.
  const text = shift(palette.text, dark, (c) =>
    readable(c, marked, mode) === c && contrast(mix(c, background, 0.85), background) >= TEXT_CONTRAST);
  report("text", palette.text, text, marked);
  const mutedText = readable(palette.mutedText ?? mix(text, background, 0.62), worst, mode);
  report("mutedText", palette.mutedText, mutedText, worst);
  /** How well a label reads on a fill, and on the fill under the pointer (90% of it over a surface). */
  const onFill = (label: Hex, color: Hex) => Math.min(...[color, ...solid.map((s) => mix(color, s, 0.9))].map((f) => contrast(label, f)));
  const label = (color: Hex): Hex => (onFill("#ffffff", color) >= onFill("#000000", color) ? "#ffffff" : "#000000");
  // Some mid tones suit neither a white label nor a black one, so a button's red may move once more.
  const danger = shift(fill.error, dark, (c) => onFill(label(c), c) >= TEXT_CONTRAST);
  if (danger !== fill.error) report("error as a button", palette.error, danger, base);
  // The accent is mostly buttons, which need less contrast than text in it does.
  const button = shift(palette.accent, dark, (c) =>
    readable(c, layered, mode, GRAPHIC_CONTRAST) === c && onFill(label(c), c) >= TEXT_CONTRAST);
  report("accent", palette.accent, button, layered);
  const primary = readable(button, worst, mode);
  report("accent as text", palette.accent, primary, worst);

  const soft = readable(mix(text, background, 0.8), worst, mode);
  const bar = readable(mix(text, background, 0.5), layered, mode, GRAPHIC_CONTRAST);
  const outline = readable(mix(text, background, 0.3), layered, mode, GRAPHIC_CONTRAST);

  // Code sits on the page's background, and in a diff on a tinted row with its changed words tinted again.
  const diff = [fill.success, fill.error].flatMap((c) => {
    const row = mix(c, background, TINTS.row);
    return [row, mix(c, row, TINTS.word)];
  });
  const codeSurface = hardest([background, ...diff], mode);
  const code: DerivedPalette["code"] = {};
  for (const key of CODE_COLORS) {
    const from = palette.code?.[key];
    if (!from) continue;
    code[key] = readable(from, codeSurface, mode);
    report(`code.${key}`, from, code[key], codeSurface);
  }
  const chart = CHART_DEFAULTS.map((c) => readable(c, base, mode, GRAPHIC_CONTRAST));

  const divider = dark ? mix("#ffffff", background, 0.13) : mix("#000000", background, 0.1);
  const vars: Record<string, string> = {
    background, foreground: text,
    card, "card-foreground": text,
    popover, "popover-foreground": text,
    primary, "primary-fill": button, "primary-foreground": label(button),
    secondary: accent, "secondary-foreground": text,
    muted, "muted-foreground": mutedText,
    accent, "accent-foreground": text,
    destructive: status.error, "destructive-fill": fill.error, "destructive-button": danger, "destructive-foreground": label(danger), "destructive-strong": status.error,
    border: divider, input, "input-border": outline, ring: button,
    sidebar, "sidebar-foreground": text,
    "sidebar-primary": button, "sidebar-primary-foreground": label(button),
    "sidebar-accent": sidebarAccent, "sidebar-accent-foreground": text,
    "sidebar-border": divider, "sidebar-ring": button,
    success: status.success, warning: status.warning, "warning-strong": status.warning, info: status.info, merged: status.merged,
    "success-fill": fill.success, added: fill.success, "warning-fill": fill.warning, "info-fill": fill.info, "merged-fill": fill.merged,
    "foreground-soft": soft, "foreground-bar": bar, "diff-word": `${TINTS.word * 100}%`,
    ...(image && { "page-panel": `${panels.page}%`, "sidebar-panel": `${panels.sidebar}%` }),
    ...Object.fromEntries(chart.map((c, i) => [`chart-${i + 1}`, c])),
  };
  return { mode, vars, code, codeSurface, corrections };
}

/**
 * The built-in appearances as palettes, for previews and for a theme that only changes something else. Light's
 * accent and muted text are as they were before styles.css darkened them, since saved themes start from these.
 */
export const BUILT_IN_PALETTES: Record<PaletteMode, Palette> = {
  light: { background: "#ffffff", sidebar: "#fafafa", panel: "#ffffff", text: "#09090b", mutedText: "#71717b", accent: "#009966" },
  dark: { background: "#0d0d0f", sidebar: "#111114", panel: "#151517", text: "#ececee", mutedText: "#8e8e98", accent: "#00bc7d" },
};

/** A background image, as a file nimis keeps (named after its contents). */
export interface ThemeImage {
  file: string;
  width: number;
  height: number;
}
/** The most a background image may be: enough for a big screen, little enough for a phone's connection. */
export const MAX_THEME_IMAGE_BYTES = 1_500_000;
export const MAX_THEME_IMAGE_SIDE = 2560;
export const THEME_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

/** A saved theme. One with a single palette keeps that appearance whatever the system's is. */
export interface Theme {
  id: string;
  name: string;
  light?: Palette;
  dark?: Palette;
  /** Shown behind the whole app. */
  image?: ThemeImage;
}

export const BUILT_IN_CHOICES = ["system", "light", "dark"] as const;
/** What's picked in Settings → Appearance: a built-in, or a saved theme's id. */
export type ThemeChoice = string;
export const isBuiltInChoice = (choice: unknown): choice is (typeof BUILT_IN_CHOICES)[number] => (BUILT_IN_CHOICES as readonly unknown[]).includes(choice);

/** The saved themes and what's picked, as one window or paired device sees them. */
export interface ThemeState {
  themes: Theme[];
  /** What every device uses unless it has its own. */
  shared: ThemeChoice;
  /** What this paired device uses instead, or null to follow the others. The Mac's own window has no such choice (undefined). */
  own?: ThemeChoice | null;
}

/** The theme a window draws: a palette of a saved theme, or a built-in (no palette). */
export interface ResolvedTheme {
  mode: PaletteMode;
  theme: Theme | null;
  palette: Palette | null;
}

export function resolveTheme(state: ThemeState, systemDark: boolean): ResolvedTheme {
  const choice = state.own ?? state.shared;
  const system = systemDark ? "dark" : "light";
  if (choice === "light" || choice === "dark") return { mode: choice, theme: null, palette: null };
  const theme = state.themes.find((t) => t.id === choice);
  if (!theme) return { mode: system, theme: null, palette: null };
  const mode = theme[system] ? system : theme.dark ? "dark" : "light";
  return { mode, theme, palette: theme[mode] ?? null };
}

/** Every palette a theme has, as it's drawn. */
export function derivedPalettes(theme: Pick<Theme, PaletteMode | "image">): DerivedPalette[] {
  return (["light", "dark"] as const).flatMap((mode) => (theme[mode] ? [derivePalette(theme[mode], mode, !!theme.image)] : []));
}

// Keeps the UI's colors within what themes check (src/shared/theme.ts): a color a theme can't change, text
// faded past what was corrected, or a stronger tint than was allowed for would be unreadable in some theme.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TONE } from "./status";
import { BUILT_IN_PALETTES, CHART_DEFAULTS, contrast, derivePalette, type Hex, mix, type PaletteMode, STATUS_DEFAULTS, TEXT_CONTRAST, TINTS } from "@shared/theme";

const root = import.meta.dirname;
const files = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f));
const sources = files.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
const css = readFileSync(join(root, "styles.css"), "utf8");
const customRules = css.slice(css.indexOf("/* Custom themes only."));

/** Each match in the UI's sources, as "file: match". */
function found(pattern: RegExp): { where: string; match: RegExpMatchArray }[] {
  return sources.flatMap(({ file, text }) => [...text.matchAll(pattern)].map((match) => ({ where: `${file}: ${match[0]}`, match })));
}
const COLOR_CLASS = "(?:text|bg|border(?:-[lrtbxyse])?|ring|fill|stroke|from|via|to|outline|decoration|divide|caret|shadow|accent|placeholder)";

/** The classes the rules for custom themes replace, whole: `text-foreground/4` isn't covered by a rule for /45. */
const ruled = new Set([...customRules.matchAll(/\.((?:[\w-]|\\.)+)/g)].map(([, name]) => name.replaceAll("\\", "")));
const covered = (name: string) => ruled.has(name);

describe("the UI's colors", () => {
  it("come from the theme", () => {
    const palette = found(new RegExp(`\\b${COLOR_CLASS}-(?:white|black|(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\\d+)(?:/\\d+)?`, "g"));
    const arbitrary = found(new RegExp(`\\b${COLOR_CLASS}-\\[(?:#|rgb|hsl|okl)[^\\]]*\\]`, "g"));
    // The Shiki themes' own colors are listed to be replaced.
    const literal = found(/#(?:[0-9a-f]{3}|[0-9a-f]{6})\b|\b(?:rgba?|hsla?|oklch|oklab)\(/gi).filter(({ where }) => !where.startsWith("codeColors.ts"));
    expect([...palette, ...arbitrary, ...literal].map((f) => f.where).sort()).toEqual([
      // A web page's own white, a video's surround and the shade behind dialogs carry no text.
      "BrowserPanel.tsx: bg-white",
      "FilePreview.tsx: bg-black",
      "components/ui/alert-dialog.tsx: bg-black/50",
      "components/ui/dialog.tsx: bg-black/50",
      "components/ui/sheet.tsx: bg-black/50",
    ]);
  });

  it("don't fade text in a custom theme", () => {
    // With whatever comes before it, like hover:, since a rule covers only the class it names.
    const faded = found(/(?<![\w-])(?:[^\s"'`:]+:)*text-[a-z-]+\/\d+/g);
    expect(faded.length).toBeGreaterThan(20);
    const uncovered = faded.filter(({ match }) => !covered(match[0]) && !match[0].endsWith(":text-destructive/90"));
    expect(uncovered.map((f) => f.where)).toEqual([]);
    // Streamdown draws replies with classes of its own.
    const streamdown = join(root, "../../../node_modules/streamdown/dist");
    const theirs = readdirSync(streamdown).filter((f) => f.endsWith(".js")).flatMap((f) => readFileSync(join(streamdown, f), "utf8").match(/[\w:-]*\btext-[a-z-]+\/\d+/g) ?? []);
    expect(theirs).toContain("before:text-muted-foreground/50");
    expect(theirs.filter((name) => !covered(name))).toEqual([]);
    // A row being dragged may be half see-through: `cn(…, dragging === id && "opacity-50")`, only while the drag's condition holds.
    const whileDragged = ({ input, index }: RegExpMatchArray) =>
      /,\s*(?:drag\?\.dragging|dragging\?\.kind === "\w+" && dragging\.id === [\w.]+|dragging === \w+\.id) && "$/.test(input!.slice(0, index)) && input!.startsWith('opacity-50"', index);
    const seeThrough = found(/(?<![\w-])(?:[^\s"'`:]+:)*opacity-(\d+)\b/g).filter(({ match }) => !["0", "100"].includes(match[1]) && !/disabled/.test(match[0]) && !covered(match[0]) && !whileDragged(match));
    expect(seeThrough.map((f) => f.where).sort()).toEqual([
      // Icons that only repeat what's beside them.
      "NewThread.tsx: opacity-50", "components/ui/command.tsx: opacity-50", "components/ui/select.tsx: opacity-50",
    ]);
    const rings = found(/(?<![\w-])[^\s"'`]*focus-visible[^\s"'`]*:(?:ring|outline)-[a-z]+\/\d+/g).filter(({ match }) => !covered(match[0]));
    expect(rings.map((f) => f.where)).toEqual([]);
    // Plain controls have only defaults: a half see-through outline and placeholder, and a divider for a border.
    const defaults = customRules.slice(customRules.indexOf("\n@layer base {"), customRules.indexOf("\n}\n:root[data-theme]"));
    expect([...defaults.matchAll(/([^{}]+)\{\s*([\w-]+: [^{}]+;)\s*\}/g)].map(([, selector, rule]) => [selector.trim(), rule])).toEqual([
      [":where(:root[data-theme]) *", "outline-color: var(--ring);"],
      [":where(:root[data-theme]) :is(input, textarea, select)", "border-color: var(--input-border);"],
      [":where(:root[data-theme]) ::placeholder", "color: var(--muted-foreground);"],
    ]);
  });

  it("get a solid, checked color where a class would fade them", () => {
    const rules = [...customRules.slice(0, customRules.indexOf("\n}\n")).replace(/\/\*.*?\*\//gs, "").matchAll(/([^{}]+)\{\s*([^{}]+?)\s*\}/g)];
    const color = (name: string) => rules.filter(([, selector]) => new RegExp(name).test(selector)).map(([, , declaration]) => declaration);
    expect(color(String.raw`\.text-muted-foreground\\/|\.before`)).toEqual(["color: var(--muted-foreground);", "color: var(--muted-foreground);"]);
    expect(color(String.raw`\.text-(?:sidebar-)?foreground\\/`)).toEqual(["color: var(--foreground-soft);", "color: var(--foreground-soft);"]);
    expect(color("text-destructive/90")).toEqual(["color: var(--destructive);"]);
    expect(color(String.raw`\.bg-foreground\\/`)).toEqual(["background-color: var(--foreground-bar);"]);
    expect(color(String.raw`ring-ring\\/`)).toEqual(["--tw-ring-color: var(--ring);"]);
    expect(color(String.raw`ring-destructive\\/`)).toEqual(["--tw-ring-color: var(--destructive-fill);"]);
    expect(color(String.raw`\.opacity-`)).toEqual(["opacity: 1;"]);
    expect(color(String.raw`\.group\\/resize:focus-visible > \*`)).toEqual(["background-color: var(--ring);"]);
    expect(color(String.raw`\.focus-visible\\:bg-accent:focus-visible`)).toEqual(["box-shadow: inset 0 0 0 2px var(--ring);"]);
    expect(rules).toHaveLength(11);
    // The system's own controls and selected text.
    expect(css).toMatch(/\n}\n:root\[data-theme\] \{\n  color-scheme: light;[^}]*}\n  & ::selection \{\n    background-color: var\(--primary(?:-fill)?\);\n    color: var\(--primary-foreground\);/);
    expect(css).toMatch(/\n  & :is\(\[data-sonner-toast\], \[data-sonner-toast\] :is\(\[data-button\], \[data-close-button\]\)\):focus-visible \{\n    box-shadow: 0 0 0 2px var\(--ring\);/);
    // The only controls outside the shared components that turn the browser's outline off, which have rules above.
    expect(found(/outline-(?:none|hidden)/g).map((f) => f.where).filter((where) => !where.startsWith("components/")).sort()).toEqual([
      "AssistantTracking.tsx: outline-hidden", "SidebarResizeHandle.tsx: outline-none",
    ]);
    expect(css.slice(css.indexOf("@layer utilities")).match(/color-scheme:|::selection/g)).toHaveLength(3);
    for (const [, selector] of rules) expect(selector.trim()).toMatch(/^:where\(:root\[data-theme\]\) /);
  });

  it("tint no more strongly than themes allow for", () => {
    const strongest = TINTS.hover * 100;
    const notice = TINTS.notice * 100;
    const over = found(/((?:[\w-]+:|\[[^\]]*\]:)*)bg-(?:primary|success|warning|info|merged|destructive|added|ring|(?:muted-)?foreground)\/(\d+)/g)
      .filter(({ match }) => /bg-(?:primary|ring|(?:muted-)?foreground)/.test(match[0]) ? !covered(match[0]) : Number(match[2]) > (/hover:|focus:/.test(match[1]) ? strongest : notice));
    // Code in a diff is fitted to fainter rows than that, with the changed words tinted again.
    const diff = sources.find(({ file }) => file === "ReviewDiff.tsx")!.text;
    for (const status of ["destructive", "success"]) expect(diff).toContain(`"bg-${status}/${TINTS.row * 100} [--mark:color-mix(in_srgb,var(--${status}-fill)_var(--diff-word),transparent)]"`);
    expect(derivePalette({ background: "#101010", text: "#eeeeee", accent: "#33aaff" }, "dark").vars["diff-word"]).toBe(`${TINTS.word * 100}%`);
    // No text is checked on a tint of the accent or of the text's own color, so there may be none behind any. An accent button under the pointer is still a button's fill, whose label is checked on it.
    expect(over.map((f) => f.where).filter((where) => !where.endsWith("hover:bg-primary/90")).sort()).toEqual([
      "ActivitySummary.tsx: bg-muted-foreground/40", // An idle dot, beside its label.
      "ComposerSend.tsx: hover:bg-foreground/85", // The stop button under the pointer: an icon on nearly the text's color.
      "Search.tsx: bg-warning/25", // A search's mark, which plain text is checked on.
      "SidePanel.tsx: bg-ring/40", // A panel's edge while it's dragged.
      "SidePanel.tsx: hover:bg-ring/30",
      "SidebarResizeHandle.tsx: bg-primary/50", // A line and a bar's track, with no text.
      "UsageHistoryView.tsx: group-hover:bg-foreground/80", // A chart's bar, stronger than when it isn't pointed at.
      "UsageMeter.tsx: bg-destructive/45", // Parts of a bar, with the numbers beside it.
      "UsageMeter.tsx: bg-success/35",
      "VoiceInput.tsx: bg-destructive/20", // The microphone's level, behind its icon.
      "components/ui/progress.tsx: bg-primary/20",
    ]);
  });

  it("are used as text or behind it only where they were checked as that", () => {
    const tokens = new Set([...css.matchAll(/--(?:background-)?color-([\w-]+):/g)].map((m) => m[1]));
    const used = (kind: string) => found(new RegExp(`(?<![\\w-])${kind}-([a-z][a-z0-9-]*)(?![\\w/-])`, "g")).filter(({ match }) => tokens.has(match[1]));
    // The labels are checked on their buttons, and the page's color as text on the text's own color.
    const texts = ["foreground", "card-foreground", "popover-foreground", "secondary-foreground", "accent-foreground", "sidebar-foreground", "sidebar-accent-foreground", "muted-foreground",
      "primary", "success", "warning", "warning-strong", "destructive", "destructive-strong", "info", "merged", "primary-foreground", "destructive-foreground", "background"];
    expect(used("text").filter(({ match }) => !texts.includes(match[1])).map((f) => f.where)).toEqual([]);
    const surfaces = ["background", "card", "popover", "muted", "accent", "secondary", "input", "sidebar", "sidebar-accent", "primary", "destructive-button"];
    expect([...new Set(used("bg").filter(({ match }) => !surfaces.includes(match[1])).map((f) => f.where))].sort()).toEqual([
      // Dots, bars and dividers with no text on them, and the page's color on the text's: a tooltip and the stop button.
      "ActivitySummary.tsx: bg-info", "CodexHistoryView.tsx: bg-info", "ComposerSend.tsx: bg-foreground", "RollBack.tsx: bg-border", "SidebarToggle.tsx: bg-info",
      ...Array.from({ length: 9 }, (_, i) => `Storage.tsx: bg-chart-${i + 1}`),
      "Timeline.tsx: bg-border", "UsageMeter.tsx: bg-destructive", "UsageMeter.tsx: bg-foreground", "UsageMeter.tsx: bg-warning",
      "components/ui/command.tsx: bg-border", "components/ui/context-menu.tsx: bg-border", "components/ui/dropdown-menu.tsx: bg-border",
      "components/ui/select.tsx: bg-border", "components/ui/separator.tsx: bg-border", "components/ui/tooltip.tsx: bg-foreground",
    ]);
  });

  it("put a destructive button's label on the red it's checked on", () => {
    for (const file of ["components/ui/button.tsx", "components/ui/badge.tsx"]) {
      const { text } = sources.find((s) => s.file === file)!;
      expect(text, file).toMatch(/"bg-destructive-button text-destructive-foreground [^"]*dark:bg-destructive-button /);
      expect(text.match(/hover:bg-destructive-button\/\d+/g), file).toEqual(["hover:bg-destructive-button/90"]);
    }
  });

  it("each have a variable a theme sets, and no theme sets one that isn't used", () => {
    const { vars } = derivePalette({ background: "#101010", text: "#eeeeee", accent: "#33aaff" }, "dark");
    const used = new Set([...css.matchAll(/var\(--([\w-]+)/g)].map((m) => m[1]));
    for (const { match } of found(/var\(--([\w-]+)/g)) used.add(match[1]);
    expect(Object.keys(vars).filter((name) => !used.has(name))).toEqual([]);
    const declared = [...css.slice(css.indexOf(":root {"), css.indexOf("@theme inline")).matchAll(/^ {2}--([\w-]+):/gm)].map((m) => m[1]);
    expect([...new Set(declared)].filter((name) => name !== "radius" && !(name in vars))).toEqual([]);
  });
});

/** A built-in's solid colors as sRGB hex, read from styles.css. Dark starts from :root, as it does there. */
function builtIn(mode: PaletteMode): Record<string, Hex> {
  const block = (name: string) => css.slice(css.indexOf(`\n${name} {`), css.indexOf("\n}", css.indexOf(`\n${name} {`)));
  const declared = new Map([":root", ...(mode === "dark" ? [".dark"] : [])].flatMap((name) =>
    [...block(name).matchAll(/^ {2}--([\w-]+): ([^;]+);/gm)].map(([, key, value]) => [key, value] as const)));
  const solid = (value: string): Hex[] => {
    const alias = value.match(/^var\(--([\w-]+)\)$/);
    if (alias) return solid(declared.get(alias[1])!);
    const color = value.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/);
    if (!color) return [];
    const [l, c, angle] = [Number(color[1]), Number(color[2]), (Number(color[3]) * Math.PI) / 180];
    const [a, b] = [c * Math.cos(angle), c * Math.sin(angle)];
    const [x, y, z] = [l + 0.3963377774 * a + 0.2158037573 * b, l - 0.1055613458 * a - 0.0638541728 * b, l - 0.0894841775 * a - 1.291485548 * b].map((v) => v ** 3);
    const rgb = [4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z];
    const channel = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)));
    return [`#${rgb.map((v) => channel(v).toString(16).padStart(2, "0")).join("")}`];
  };
  return Object.fromEntries([...declared].flatMap(([name, value]) => solid(value).map((hex) => [name, hex])));
}

const BUILT_IN_SURFACES = ["background", "card", "popover", "muted", "accent", "sidebar", "sidebar-accent"];

// The built-ins aren't corrected as themes are, so their own values have to be readable.
it.each(["light", "dark"] as const)("built-in text reads on every surface: %s", (mode) => {
  const colors = builtIn(mode);
  for (const text of ["foreground", "muted-foreground", "primary", "success", "warning", "warning-strong", "destructive", "destructive-strong", "info", "merged"]) {
    for (const surface of BUILT_IN_SURFACES) expect(contrast(colors[text], colors[surface]), `${text} on ${surface}`).toBeGreaterThanOrEqual(TEXT_CONTRAST);
  }
  expect(contrast(colors["primary-foreground"], colors["primary-fill"])).toBeGreaterThanOrEqual(TEXT_CONTRAST);
});

// Links and quieter text too, since a reply's callout holds whatever Markdown does. Themes check theirs (TINTS.notice).
it.each(["light", "dark"] as const)("built-in text reads in a reply's callouts: %s", (mode) => {
  const colors = builtIn(mode);
  const drawn = [...sources.find(({ file }) => file === "Callout.tsx")!.text.matchAll(/bg-([a-z]+)\/(\d+)", title: "text-([a-z]+)"/g)];
  expect(drawn).toHaveLength(5);
  for (const [, tint, percent, title] of drawn) for (const text of [title, "foreground", "muted-foreground", "primary"]) {
    const box = mix(colors[`${tint}-fill`], colors.background, Number(percent) / 100);
    expect(contrast(colors[text], box), `${text} on ${tint}`).toBeGreaterThanOrEqual(TEXT_CONTRAST);
  }
});

describe("the built-in Light", () => {
  const colors = builtIn("light");
  const reads = (what: string, text: Hex, under: Hex) => expect(contrast(text, under), what).toBeGreaterThanOrEqual(TEXT_CONTRAST);

  it("has buttons that read, under the pointer too", () => {
    for (const [label, fill] of [["primary-foreground", "primary-fill"], ["destructive-foreground", "destructive-button"]]) {
      // hover:bg-primary/90 and the like let what's behind the button through.
      for (const surface of BUILT_IN_SURFACES) for (const strength of [1, 0.9]) reads(`${label} at ${strength} on ${surface}`, colors[label], mix(colors[fill], colors[surface], strength));
    }
  });

  it("has text that reads on the tints it's drawn on", () => {
    const tint = (status: string, strength: number, surface: string) => mix(colors[`${status}-fill`], colors[surface], strength);
    // Badges, which are on sidebar rows and in lists too, selected or under the pointer.
    for (const [name, { badge }] of Object.entries(TONE)) {
      const [, status, percent] = badge.match(/^bg-([a-z]+)\/(\d+) text-\1$/)!;
      for (const surface of BUILT_IN_SURFACES) reads(`${name} badge on ${surface}`, colors[status], tint(status, Number(percent) / 100, surface));
    }
    reads("the conversation button under the pointer", colors.info, tint("info", 0.25, "background"));
    // Notices and a diff's rows, with their quieter text.
    for (const status of ["success", "warning", "destructive"]) {
      for (const text of [status, "muted-foreground"]) reads(`${text} on a ${status} notice`, colors[text], tint(status, 0.1, "background"));
    }
  });

  it("fades no text past reading, and neither does Dark", () => {
    const rules = css.slice(css.indexOf("/* The built-ins only"), css.indexOf("/* Custom themes only."));
    // Each rule whole, so none can be weakened or reach another theme unnoticed.
    expect(rules.replace(/\/\*.*?\*\//gs, "").replace(/\s+/g, " ").trim()).toBe([
      "@layer utilities { :where(:root:not([data-theme])) {",
      String.raw`:is(.text-muted-foreground\/60, .text-muted-foreground\/70, .text-muted-foreground\/80):not(:where(svg)), .before\:text-muted-foreground\/50::before { color: var(--muted-foreground); }`,
      "} } @layer utilities { :where(:root:not(.dark, [data-theme])) {",
      String.raw`.text-sidebar-foreground\/55 { color: color-mix(in oklab, var(--sidebar-foreground) 60%, transparent); }`,
      String.raw`:is(.opacity-60, .opacity-75, .opacity-80, .hover\:opacity-80:hover):not(:where(img)) { opacity: 1; }`,
      "} } @layer base { :where(:root:not(.dark, [data-theme])) ::placeholder { color: var(--muted-foreground); } }",
    ].join(" "));
    const named = (text: string) => new Set([...text.matchAll(/\.((?:[\w-]|\\.)+)/g)].map(([, name]) => name.replaceAll("\\", "")));
    const solid = named(rules);
    for (const [mode, covered] of [["light", solid], ["dark", named(rules.slice(0, rules.indexOf(":where(:root:not(.dark")))]] as const) {
      const colors = builtIn(mode);
      const failing = found(/(?<![\w-])(?:[^\s"'`:]+:)*text-([a-z-]+)\/(\d+)/g).filter(({ match: [name, token, percent] }) =>
        !covered.has(name) && BUILT_IN_SURFACES.some((s) => contrast(mix(colors[token], colors[s], Number(percent) / 100), colors[s]) < TEXT_CONTRAST));
      expect(failing.map((f) => f.where).sort(), mode).toEqual([
        // Separators between counts, and a seen thread's icon.
        "ActivitySummary.tsx: text-muted-foreground/50", "ActivitySummary.tsx: text-muted-foreground/50", "ThreadStatusIcon.tsx: text-muted-foreground/45",
      ]);
    }
    const seeThrough = found(/(?<![\w-])(?:[^\s"'`:]+:)*opacity-(\d+)\b/g).filter(({ match }) => !["0", "50", "100"].includes(match[1]) && !/disabled/.test(match[0]) && !solid.has(match[0]));
    // The X that closes a dialog or sheet. (Those at 50 are checked for custom themes, above.)
    expect(seeThrough.map((f) => f.where).sort()).toEqual(["components/ui/dialog.tsx: opacity-70", "components/ui/sheet.tsx: opacity-70"]);
    reads("a dimmed row", mix(colors["sidebar-foreground"], colors["sidebar-accent"], 0.6), colors["sidebar-accent"]);
  });
});

it("lets an image through panels only as far as its theme allows", () => {
  for (const [name, color, panel] of [["page-panel", "background", "page-panel"], ["sidebar-panel", "sidebar", "sidebar-panel"], ["page-strip", "background", "page-panel"], ["sidebar-strip", "sidebar", "sidebar-panel"]]) {
    const rule = css.slice(css.indexOf(` .${name} {`), css.indexOf("}", css.indexOf(` .${name} {`)));
    expect(rule, name).toContain(`color-mix(in srgb, var(--${color}) var(--${panel}), transparent)`);
  }
  // Continue the phone panel's tint below its bottom edge without changing layout.
  const page = css.slice(css.indexOf(" .page-panel {"), css.indexOf(" .sidebar-panel {"));
  expect(page).toContain("background-color: var(--page-tint)");
  expect(page).toMatch(/@media \(width < 48rem\) \{\s*box-shadow: 0 env\(safe-area-inset-bottom\) var\(--page-tint\);/);
  // Only once an image is there: a built-in, or a theme without one, is left alone.
  for (const name of ["page-panel", "sidebar-panel", "page-strip", "sidebar-strip", "page-card", "see-through"]) {
    const blocks = [...css.matchAll(new RegExp(`\\.${name} \\{\\s*([^{;]*[{;])`, "g"))].map((m) => m[1]);
    expect([...new Set(blocks)], name).toEqual([":root[data-theme-image] & {"]);
  }
  // Rows, messages and cards on them are at half strength, which theme.test.ts checks text on, and only over an image too.
  const layers = css.slice(css.lastIndexOf("  .sidebar-panel {"), css.indexOf("  /* The strip across"));
  for (const color of ["sidebar-accent", "card", "secondary", "sidebar", "background", "muted"]) expect(layers).toContain(`color-mix(in srgb, var(--${color}) 50%, transparent)`);
  expect(layers.match(/^    \S.*\{$/gm)!.every((rule) => rule.startsWith("    :root[data-theme-image] & "))).toBe(true);
  expect(layers).toMatch(/& \[aria-current\] \{\s*box-shadow: inset 0 0 0 1px var\(--input-border\);/);
  // On what a thread draws straight on the page, and not on what sits on a picture.
  for (const [file, marked] of [["Timeline.tsx", '<ConversationContent className="see-through '], ["Timeline.tsx", 'ctx.remote && "see-through"'], ["ThreadView.tsx", '<div className="see-through '], ["NewThread.tsx", '<div className="see-through '], ["Attachments.tsx", "rounded-full bg-accent shadow-sm hover:bg-accent/80"]]) expect(sources.find((s) => s.file === file)!.text, file).toContain(marked);
  // The ring on a message jumped to is a shadow, so the bubble's edge can't be.
  expect(layers).toMatch(/\.is-user > \[class\*="bg-secondary"\] \{\s*outline: 1px solid var\(--border\);\s*outline-offset: -1px;\s*\}/);
  // Drawn behind everything, with a solid card under what the panels don't hold.
  expect(css).toMatch(/:root\[data-theme-image\] body::before \{[^}]*z-index: -1;[^}]*background: var\(--theme-image\) center \/ cover/);
  expect(css).toMatch(/\.page-card \{\s*:root\[data-theme-image\] & \{\s*background-color: var\(--card\);/);
});

it("knows the built-ins' own colors for what a theme leaves out", () => {
  for (const mode of ["light", "dark"] as const) {
    const colors = builtIn(mode);
    const { "success-fill": success, "warning-fill": warning, "destructive-fill": error, "info-fill": info, "merged-fill": merged } = colors;
    expect({ success, warning, error, info, merged }).toEqual(STATUS_DEFAULTS[mode]);
    // Light's own accent and muted text are darker now. Saved themes start from these, so they stay as they were.
    const { mutedText, accent } = mode === "light" ? { mutedText: "#71717b", accent: "#009966" } : { mutedText: colors["muted-foreground"], accent: colors.primary };
    expect({ background: colors.background, sidebar: colors.sidebar, panel: colors.card, text: colors.foreground, mutedText, accent }).toEqual(BUILT_IN_PALETTES[mode]);
  }
  expect(CHART_DEFAULTS.map((_, i) => builtIn("light")[`chart-${i + 1}`])).toEqual(CHART_DEFAULTS);
});

// Dark's colors are to stay as they were before there were themes, and Light's too but for the text and buttons darkened to read. Changing one on purpose changes this too.
it("keeps every color of the built-ins", () => {
  // Tailwind's names for them too, which say what bg-success and the like draw.
  const declared = [":root", ".dark", "@theme inline"].flatMap((block) => css.slice(css.indexOf(`\n${block} {`), css.indexOf("\n}", css.indexOf(`\n${block} {`))).match(/--[\w-]+: [^;]+;/g) ?? []);
  expect(declared.length).toBeGreaterThan(80);
  expect(createHash("sha256").update(declared.join("\n")).digest("hex").slice(0, 16)).toBe("af1f9543f7ea9ec5");
});

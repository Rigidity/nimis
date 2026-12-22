// Keeps the UI's colors within what themes check (src/shared/theme.ts): a color a theme can't change, text
// faded past what was corrected, or a stronger tint than was allowed for would be unreadable in some theme.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { contrast, derivePalette, type Hex, TINTS } from "@shared/theme";

const root = import.meta.dirname;
const files = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.startsWith("incognito") && !f.startsWith("Incognito"));
const sources = files.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") }));
const css = readFileSync(join(root, "styles.css"), "utf8");
const customRules = css.slice(css.indexOf("/* Custom themes only."));

/** Each match in the UI's sources, as "file: match". */
function found(pattern: RegExp): { where: string; match: RegExpMatchArray }[] {
  return sources.flatMap(({ file, text }) => [...text.matchAll(pattern)].map((match) => ({ where: `${file}: ${match[0]}`, match })));
}
const COLOR_CLASS = "(?:text|bg|border|ring|fill|stroke|from|via|to|outline|decoration|divide|caret|shadow|accent|placeholder)";

describe("the UI's colors", () => {
  it("come from the theme", () => {
    const palette = found(new RegExp(`\\b${COLOR_CLASS}-(?:white|black|(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\\d+)(?:/\\d+)?`, "g"));
    const arbitrary = found(new RegExp(`\\b${COLOR_CLASS}-\\[(?:#|rgb|hsl|okl)[^\\]]*\\]`, "g"));
    expect([...palette, ...arbitrary].map((f) => f.where).sort()).toEqual([
      // A web page's own white, a video's surround and the shade behind dialogs carry no text.
      "BrowserPanel.tsx: bg-white",
      "FilePreview.tsx: bg-black",
      "components/ui/alert-dialog.tsx: bg-black/50",
      "components/ui/dialog.tsx: bg-black/50",
      "components/ui/sheet.tsx: bg-black/50",
    ]);
  });

  it("don't fade text in a custom theme", () => {
    const faded = found(/\btext-([a-z-]+)\/(\d+)/g);
    expect(faded.length).toBeGreaterThan(20);
    const uncovered = faded.filter(({ match }) => !customRules.includes(`.${match[0].replace("/", "\\/")}`) && !customRules.includes(`"${match[0]}"`));
    expect(uncovered.map((f) => f.where)).toEqual([]);
    // Streamdown draws replies with classes of its own.
    const streamdown = join(root, "../../../node_modules/streamdown/dist");
    const theirs = readdirSync(streamdown).filter((f) => f.endsWith(".js")).flatMap((f) => readFileSync(join(streamdown, f), "utf8").match(/[\w:-]*\btext-[a-z-]+\/\d+/g) ?? []);
    expect(theirs).toContain("before:text-muted-foreground/50");
    expect(theirs.filter((name) => !customRules.includes(`.${name.replace(/[:/]/g, "\\$&")}`))).toEqual([]);
    const seeThrough = found(/(?<![\w:-])(?:hover:)?opacity-(\d+)\b/g).filter(({ match }) => Number(match[1]) > 50 && Number(match[1]) < 100);
    expect(seeThrough.filter(({ match }) => !customRules.includes(`.${match[0].replace(":", "\\:")}`)).map((f) => f.where)).toEqual([]);
  });

  it("tint no more strongly than themes allow for", () => {
    const strongest = TINTS.hover * 100;
    const notice = TINTS.notice * 100;
    const over = found(/((?:[\w-]+:|\[[^\]]*\]:)*)bg-(?:success|warning|info|merged|destructive|added)\/(\d+)/g)
      .filter(({ match }) => Number(match[2]) > (/hover:|focus:/.test(match[1]) ? strongest : notice));
    expect(over.map((f) => f.where).sort()).toEqual([
      "Search.tsx: bg-warning/25", // A search's mark, which plain text is checked on.
      "UsageMeter.tsx: bg-destructive/45", // Parts of a bar, with the numbers beside it.
      "UsageMeter.tsx: bg-success/35",
      "VoiceInput.tsx: bg-destructive/20", // The microphone's level, behind its icon.
    ]);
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

/** A built-in palette's solid colors as sRGB hex, read from styles.css. */
function builtIn(block: ":root" | ".dark"): Record<string, Hex> {
  const start = css.indexOf(`\n${block} {`);
  const body = css.slice(start, css.indexOf("\n}", start));
  return Object.fromEntries([...body.matchAll(/--([\w-]+): oklch\(([\d.]+) ([\d.]+) ([\d.]+)\);/g)].map(([, name, L, C, h]) => {
    const [l, c, angle] = [Number(L), Number(C), (Number(h) * Math.PI) / 180];
    const [a, b] = [c * Math.cos(angle), c * Math.sin(angle)];
    const [x, y, z] = [l + 0.3963377774 * a + 0.2158037573 * b, l - 0.1055613458 * a - 0.0638541728 * b, l - 0.0894841775 * a - 1.291485548 * b].map((v) => v ** 3);
    const rgb = [4.0767416621 * x - 3.3077115913 * y + 0.2309699292 * z, -1.2684380046 * x + 2.6097574011 * y - 0.3413193965 * z, -0.0041960863 * x - 0.7034186147 * y + 1.707614701 * z];
    const channel = (v: number) => Math.round(255 * Math.min(1, Math.max(0, v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)));
    return [name, `#${rgb.map((v) => channel(v).toString(16).padStart(2, "0")).join("")}` as Hex];
  }));
}

// The built-ins aren't corrected, and Light misses AA in places. These are its lowest contrasts, so an edit
// can raise them but never lower them, or lower anything that passes today.
it.each([
  [":root", { primary: 3.07, success: 3.07, warning: 2.68, destructive: 3.99, "muted-foreground": 4.05, info: 4.41, "primary-foreground": 3.5 }],
  [".dark", {}],
] as const)("built-in contrast doesn't get worse: %s", (block, misses: Record<string, number>) => {
  const colors = { ...builtIn(":root"), ...builtIn(block) };
  const surfaces = ["background", "card", "popover", "muted", "accent", "sidebar", "sidebar-accent"];
  for (const text of ["foreground", "muted-foreground", "primary", "success", "warning", "destructive", "info", "merged"]) {
    const lowest = Math.min(...surfaces.map((s) => contrast(colors[text], colors[s])));
    expect(lowest, text).toBeGreaterThanOrEqual((misses[text] ?? 4.5) - 0.01);
  }
  expect(contrast(colors["primary-foreground"], colors.primary)).toBeGreaterThanOrEqual((misses["primary-foreground"] ?? 4.5) - 0.01);
});

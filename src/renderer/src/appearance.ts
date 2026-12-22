// Which theme this window shows, applied to <html> outside React so it's right before the first paint and
// while nimis can't be reached. The built-ins are the variables in styles.css, with `.dark` for Dark; a
// custom theme sets those variables to its own, checked colors (see src/shared/theme.ts).

import { useSyncExternalStore } from "react";
import { type DerivedPalette, derivePalette, type PaletteMode, type ResolvedTheme, resolveTheme, type ThemeChoice, type ThemeState } from "@shared/theme";
import { showError } from "./errors";
import { loadThemeImage } from "./themeImage";

/** The last state this device saw, so a page opens in its theme before nimis has answered. */
const CACHE_KEY = "nimis.themeState";
const BUILT_IN: ThemeState = { themes: [], shared: "system" };

/** What the window is drawn with now. A new object each time that changes. */
export interface Appearance {
  mode: PaletteMode;
  /** A custom theme's colors, or null for a built-in. */
  derived: DerivedPalette | null;
  /** Its background image's file. */
  image: string | null;
}

/** The part of <html> an appearance is put on. */
export interface ThemeRoot {
  classList: Pick<DOMTokenList, "toggle">;
  dataset: Record<string, string | undefined>;
  style: Pick<CSSStyleDeclaration, "setProperty" | "removeProperty">;
}

/** Puts `next` on the page, taking off the variables `before` set. */
export function applyAppearance(root: ThemeRoot, before: Appearance, next: Appearance): void {
  root.classList.toggle("dark", next.mode === "dark");
  for (const name of Object.keys(before.derived?.vars ?? {})) root.style.removeProperty(`--${name}`);
  for (const [name, value] of Object.entries(next.derived?.vars ?? {})) root.style.setProperty(`--${name}`, value);
  if (next.derived) root.dataset.theme = "custom";
  else delete root.dataset.theme;
}

export function appearanceOf(resolved: ResolvedTheme): Appearance {
  const image = resolved.palette && resolved.theme?.image?.file;
  return { mode: resolved.mode, derived: resolved.palette && derivePalette(resolved.palette, resolved.mode, !!image), image: image || null };
}

/** The state a device saved, or the built-ins if it's missing or not one this build can draw. */
export function readCache(storage: Pick<Storage, "getItem">): ThemeState {
  try {
    const saved = JSON.parse(storage.getItem(CACHE_KEY) ?? "null") as ThemeState | null;
    if (!saved || !Array.isArray(saved.themes) || typeof saved.shared !== "string") return BUILT_IN;
    for (const dark of [true, false]) appearanceOf(resolveTheme(saved, dark));
    return saved;
  } catch {
    return BUILT_IN;
  }
}

let state = BUILT_IN;
let appearance: Appearance = { mode: "light", derived: null, image: null };
let shown = "";
const listeners = new Set<() => void>();
const system = () => window.matchMedia("(prefers-color-scheme: dark)");

function show(next: ThemeState): void {
  state = next;
  const resolved = resolveTheme(next, system().matches);
  // The same colors again (another device's choice, a rename) aren't worth highlighting all code over.
  const key = JSON.stringify([resolved.mode, resolved.palette, resolved.theme?.image?.file]);
  if (key !== shown) {
    const before = appearance;
    appearance = appearanceOf(resolved);
    applyAppearance(document.documentElement, before, appearance);
    shown = key;
  }
  void showImage(appearance.image).catch(() => {}); // Without it, the theme's plain colors stay; the next answer tries again.
  for (const listener of listeners) listener();
}

let drawn: { file: string; url: string } | null = null;
/** The image being fetched, so each answer from nimis doesn't fetch it again. */
let fetching: string | null = null;

/** Draws the theme's image once it's here, behind the colors already on the page, or takes the last one off. */
async function showImage(file: string | null): Promise<void> {
  if (drawn?.file === file || (file && fetching === file)) return;
  const root = document.documentElement;
  const clear = () => {
    delete root.dataset.themeImage;
    root.style.removeProperty("--theme-image");
    if (drawn) URL.revokeObjectURL(drawn.url);
    drawn = null;
  };
  fetching = file;
  if (!file) return clear();
  try {
    const url = await loadThemeImage(file);
    if (fetching !== file) return void (url && URL.revokeObjectURL(url));
    clear();
    if (!url) return;
    drawn = { file, url };
    root.style.setProperty("--theme-image", `url("${url}")`);
    root.dataset.themeImage = "";
  } finally {
    if (fetching === file) fetching = null;
  }
}

/** Takes the state nimis answered with, and keeps it for the next time this page opens. */
export function setThemeState(next: ThemeState): void {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(next));
  } catch {
    // Without room for it, the page opens in the system's appearance until nimis answers.
  }
  show(next);
}

let asked = 0;
let answered = 0;
/** Shows an answer, unless a later question was answered first. One that failed doesn't count. */
async function ask(question: Promise<ThemeState>): Promise<void> {
  const mine = ++asked;
  const next = await question;
  if (mine < answered) return;
  answered = mine;
  setThemeState(next);
}

const load = () => ask(window.nimis.themeState());

/** Picks a theme and shows it at once: for this device alone once it has one of its own, or for all. */
export const pickTheme = (choice: ThemeChoice): Promise<void> => ask(window.nimis.chooseTheme(choice, state.own ? "device" : "shared"));

/** Gives this device a theme of its own, the shared one to begin with, or takes it back to that. */
export const setOwnTheme = (on: boolean): Promise<void> => ask(window.nimis.chooseTheme(on ? state.shared : null, "device"));

/** Shows the saved theme now, then follows nimis and the system. Call once, after window.nimis is set. */
export function startAppearance(): void {
  show(readCache(localStorage));
  system().addEventListener("change", () => show(state));
  window.nimis.onEvent((e) => {
    // The stream may connect after the first answer, with a change in between.
    if (e.type === "themes-changed" || e.type === "resync" || e.type === "events-connected") void load().catch(showError);
  });
  // The theme from last time stays if nimis can't answer; coming back online resyncs.
  void load().catch(() => {});
}

// The same getter for a page drawn without a window, as tests draw them.
const getAppearance = () => appearance;
const getThemeState = () => state;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useAppearance = (): Appearance => useSyncExternalStore(subscribe, getAppearance, getAppearance);
export const useThemeState = (): ThemeState => useSyncExternalStore(subscribe, getThemeState, getThemeState);

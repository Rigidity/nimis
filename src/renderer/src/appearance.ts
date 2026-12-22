// Which theme this window shows, applied to <html> outside React so it's right before the first paint and
// while nimis can't be reached. The built-ins are the variables in styles.css, with `.dark` for Dark; a
// custom theme sets those variables to its own, checked colors (see src/shared/theme.ts).

import { useSyncExternalStore } from "react";
import { type DerivedPalette, derivePalette, type PaletteMode, type ResolvedTheme, resolveTheme, type ThemeChoice, type ThemeState } from "@shared/theme";
import { showError } from "./errors";
import { forgetThemeImages, loadThemeImage } from "./themeImage";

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
  void showImage(appearance.image);
  for (const listener of listeners) listener();
}

/** The blob: URL of the image on the page. */
let drawn: string | null = null;
/** The image the theme shown has, which may still be on its way; undefined once it couldn't be got. */
let wanted: string | null | undefined = null;
/** Counts the images asked for, so only the last one is drawn. */
let turn = 0;

/** Draws the theme's image once it's here, behind the colors already on the page, or takes the last one off. */
async function showImage(file: string | null): Promise<void> {
  // Each answer from nimis comes here, mostly with the image that's drawn or being fetched.
  if (file === wanted) return;
  wanted = file;
  const mine = ++turn;
  const root = document.documentElement;
  if (drawn) {
    delete root.dataset.themeImage;
    root.style.removeProperty("--theme-image");
    URL.revokeObjectURL(drawn);
    drawn = null;
  }
  // Whoever took an image away doesn't expect their phone to keep it.
  if (!file) return forgetThemeImages();
  const url = await loadThemeImage(file, () => mine === turn).catch(() => null);
  // Another theme was picked meanwhile, or this one again, which has asked for it itself.
  if (mine !== turn) return void (url && URL.revokeObjectURL(url));
  // Without it, the theme's plain colors stay, and nimis's next answer tries again.
  if (!url) return void (wanted = undefined);
  drawn = url;
  root.style.setProperty("--theme-image", `url("${url}")`);
  root.dataset.themeImage = "";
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

/** Puts an image (base64) behind the theme `choice`, or takes it away. */
export const setThemeImage = (choice: ThemeChoice, data: string | null): Promise<void> => ask(window.nimis.setThemeImage(choice, data));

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

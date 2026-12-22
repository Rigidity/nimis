// Which theme this window shows, applied to <html> outside React so it's right before the first paint and
// while nimis can't be reached. The built-ins are the variables in styles.css, with `.dark` for Dark; a
// custom theme sets those variables to its own, checked colors (see src/shared/theme.ts).

import { useSyncExternalStore } from "react";
import { type DerivedPalette, derivePalette, type PaletteMode, type ResolvedTheme, resolveTheme, type ThemeChoice, type ThemeState } from "@shared/theme";
import { showError } from "./errors";

/** The last state this device saw, so a page opens in its theme before nimis has answered. */
const CACHE_KEY = "nimis.themeState";
const BUILT_IN: ThemeState = { themes: [], shared: "system" };

/** What the window is drawn with now. A new object each time that changes. */
export interface Appearance {
  mode: PaletteMode;
  /** A custom theme's colors, or null for a built-in. */
  derived: DerivedPalette | null;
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
  for (const name of Object.keys(before.derived?.vars ?? {})) if (!next.derived || !(name in next.derived.vars)) root.style.removeProperty(`--${name}`);
  for (const [name, value] of Object.entries(next.derived?.vars ?? {})) root.style.setProperty(`--${name}`, value);
  if (next.derived) root.dataset.theme = "custom";
  else delete root.dataset.theme;
}

export function appearanceOf(resolved: ResolvedTheme): Appearance {
  return { mode: resolved.mode, derived: resolved.palette && derivePalette(resolved.palette, resolved.mode) };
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
let appearance: Appearance = { mode: "light", derived: null };
let shown = "";
const listeners = new Set<() => void>();
const system = () => window.matchMedia("(prefers-color-scheme: dark)");

function show(next: ThemeState): void {
  state = next;
  const resolved = resolveTheme(next, system().matches);
  // The same colors again (another device's choice, a rename) aren't worth highlighting all code over.
  const key = JSON.stringify([resolved.mode, resolved.palette]);
  if (key !== shown) {
    const before = appearance;
    appearance = appearanceOf(resolved);
    applyAppearance(document.documentElement, before, appearance);
    shown = key;
  }
  for (const listener of listeners) listener();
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

/** Answers can come back out of order: only the latest question's counts. */
let asked = 0;
async function load(): Promise<void> {
  const ask = ++asked;
  const next = await window.nimis.themeState();
  if (ask === asked) setThemeState(next);
}

async function choose(...choice: Parameters<typeof window.nimis.chooseTheme>): Promise<void> {
  const ask = ++asked;
  const next = await window.nimis.chooseTheme(...choice);
  if (ask === asked) setThemeState(next);
}

/** Picks a theme and shows it at once: for this device alone once it has one of its own, or for all. */
export const pickTheme = (choice: ThemeChoice): Promise<void> => choose(choice, state.own ? "device" : "shared");

/** Gives this device a theme of its own, the shared one to begin with, or takes it back to that. */
export const setOwnTheme = (on: boolean): Promise<void> => choose(on ? state.shared : null, "device");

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

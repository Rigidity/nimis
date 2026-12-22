// The user's themes and which one each device shows (see src/shared/theme.ts for what a theme is). They're
// kept in the settings table, as values of Nimis's own rather than Settings: a paired device can have a
// choice of its own, which one shared settings object has no place for.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BUILT_IN_CHOICES, CODE_COLORS, type Hex, isBuiltInChoice, OPTIONAL_COLORS, REQUIRED_COLORS, type Theme, type ThemeChoice, type ThemeState } from "@shared/theme";
import { DEVICES_KEY } from "./remote";

const THEMES_KEY = "themes";
const CHOICE_KEY = "themeChoice";
const OVERRIDES_KEY = "themeOverrides";
export const MAX_THEMES = 50;
const MAX_NAME = 40;

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a solid color as #rrggbb.").transform((v) => v.toLowerCase() as Hex);
const colors = <K extends string>(keys: readonly K[]) => Object.fromEntries(keys.map((k) => [k, hex])) as Record<K, typeof hex>;
/** One appearance of a theme, as an agent or a saved theme gives it. Anything but its colors is refused. */
export const paletteShape = z.strictObject({
  ...colors(REQUIRED_COLORS),
  ...(Object.fromEntries(OPTIONAL_COLORS.map((k) => [k, hex.optional()])) as Record<(typeof OPTIONAL_COLORS)[number], z.ZodOptional<typeof hex>>),
  code: z.strictObject(Object.fromEntries(CODE_COLORS.map((k) => [k, hex.optional()])) as Record<(typeof CODE_COLORS)[number], z.ZodOptional<typeof hex>>).optional(),
});
export const themeName = z.string().trim().min(1, "Give the theme a name.").max(MAX_NAME, `Keep the name to ${MAX_NAME} characters.`);

/** What makes or changes a theme. A palette given replaces that palette; null takes it out. */
export const themeEdit = z.strictObject({ name: themeName.optional(), light: paletteShape.nullish(), dark: paletteShape.nullish() });
export type ThemeEdit = z.input<typeof themeEdit>;

/** The part of Store themes are kept in. */
export interface ThemeStore {
  getValue<T>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

export class Themes {
  constructor(private store: ThemeStore, private changed: () => void, private now: () => number = Date.now) {}

  /** What a window shows: the Mac's own, or the paired device `device`'s. */
  state(device?: string): ThemeState {
    const themes = this.list();
    const known = (choice: unknown): ThemeChoice | null => (isBuiltInChoice(choice) || themes.some((t) => t.id === choice) ? (choice as ThemeChoice) : null);
    return {
      themes,
      shared: known(this.store.getValue(CHOICE_KEY)) ?? "system",
      ...(device !== undefined && { own: known(this.overrides()[device]) }),
    };
  }

  list(): Theme[] {
    return this.store.getValue<Theme[]>(THEMES_KEY) ?? [];
  }

  /** The paired devices, with the choice each has of its own (null when it follows the shared one). */
  devices(): { id: string; name: string; own: ThemeChoice | null }[] {
    return this.paired().map(({ id, name }) => ({ id, name, own: this.state(id).own ?? null }));
  }

  /**
   * Picks the theme every device shows, or with `device`, one paired device's own (null to follow the
   * others again). `everywhere` also drops the devices' own choices, so all of them show this one.
   */
  choose(choice: ThemeChoice | null, { device, everywhere = false }: { device?: string; everywhere?: boolean } = {}): void {
    if (choice !== null && !isBuiltInChoice(choice)) this.must(choice);
    if (device !== undefined) {
      if (!this.paired().some((d) => d.id === device)) throw new Error("That device isn't paired with Nimis.");
      const { [device]: _old, ...rest } = this.overrides();
      this.store.setSetting(OVERRIDES_KEY, choice === null ? rest : { ...rest, [device]: choice });
    } else {
      if (choice === null) throw new Error(`Pick a theme: ${BUILT_IN_CHOICES.join(", ")} or a saved one.`);
      this.store.setSetting(CHOICE_KEY, choice);
      if (everywhere) this.store.setSetting(OVERRIDES_KEY, {});
    }
    this.changed();
  }

  /** Saves a new theme. A name that's taken gets a number, so no saved theme is replaced. */
  create(input: ThemeEdit): Theme {
    const { name, light, dark } = themeEdit.parse(input);
    if (name === undefined) throw new Error("Give the theme a name.");
    const themes = this.list();
    if (themes.length >= MAX_THEMES) throw new Error(`Nimis keeps up to ${MAX_THEMES} themes. Delete one first.`);
    const at = this.now();
    const theme = whole({ id: randomUUID(), name: this.freeName(name), ...(light && { light }), ...(dark && { dark }), createdAt: at, updatedAt: at });
    this.save([...themes, theme]);
    return theme;
  }

  /** Changes a saved theme, keeping what `input` leaves out. */
  update(id: string, input: ThemeEdit): Theme {
    const { name, light, dark } = themeEdit.parse(input);
    const before = this.must(id);
    const next: Theme = { ...before, updatedAt: this.now() };
    if (name !== undefined) next.name = this.freeName(name, id);
    for (const [mode, palette] of [["light", light], ["dark", dark]] as const) {
      if (palette === null) delete next[mode];
      else if (palette) next[mode] = palette;
    }
    whole(next);
    this.save(this.list().map((t) => (t.id === id ? next : t)));
    return next;
  }

  /** Deletes a theme. Whatever showed it goes back to the shared theme, or to the system's appearance. */
  delete(id: string): void {
    this.must(id);
    this.store.setSetting(OVERRIDES_KEY, Object.fromEntries(Object.entries(this.overrides()).filter(([, choice]) => choice !== id)));
    if (this.store.getValue(CHOICE_KEY) === id) this.store.setSetting(CHOICE_KEY, "system");
    this.save(this.list().filter((t) => t.id !== id));
  }

  must(id: string): Theme {
    const theme = this.list().find((t) => t.id === id);
    if (!theme) throw new Error("No saved theme has that id.");
    return theme;
  }

  private save(themes: Theme[]): void {
    this.store.setSetting(THEMES_KEY, themes);
    this.changed();
  }

  private paired(): { id: string; name: string }[] {
    return this.store.getValue<{ id: string; name: string }[]>(DEVICES_KEY) ?? [];
  }

  /** Devices' own choices, without those of devices no longer paired. */
  private overrides(): Record<string, ThemeChoice> {
    const paired = new Set(this.paired().map((d) => d.id));
    return Object.fromEntries(Object.entries(this.store.getValue<Record<string, ThemeChoice>>(OVERRIDES_KEY) ?? {}).filter(([id]) => paired.has(id)));
  }

  /** `name`, or with the first number that makes it unlike every other theme's and the built-ins'. */
  private freeName(name: string, id?: string): string {
    const taken = new Set([...BUILT_IN_CHOICES, ...this.list().filter((t) => t.id !== id).map((t) => t.name.toLowerCase())]);
    let free = name;
    for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name.slice(0, MAX_NAME - String(n).length - 1)} ${n}`;
    return free;
  }
}

function whole(theme: Theme): Theme {
  if (!theme.light && !theme.dark) throw new Error("A theme needs a light palette, a dark one or both.");
  return theme;
}

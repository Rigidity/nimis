// The user's themes and which one each device shows (see src/shared/theme.ts for what a theme is). They're
// kept in the settings table, as values of Nimis's own rather than Settings: a paired device can have a
// choice of its own, which one shared settings object has no place for.

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { BUILT_IN_CHOICES, BUILT_IN_PALETTES, CODE_COLORS, type Hex, isBuiltInChoice, OPTIONAL_COLORS, REQUIRED_COLORS, type Theme, type ThemeChoice, type ThemeState } from "@shared/theme";
import { DEVICES_KEY } from "./remoteDevices";
import type { ThemeImages } from "./themeImages";

const THEMES_KEY = "themes";
const CHOICE_KEY = "themeChoice";
const OVERRIDES_KEY = "themeOverrides";
export const MAX_THEMES = 50;
const MAX_NAME = 40;
const NO_PALETTE = "A theme needs a light palette, a dark one or both.";

// Agents see this as a plain string with a pattern, so nothing here may be a transform JSON Schema can't say.
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a solid color as #rrggbb.").toLowerCase() as unknown as z.ZodType<Hex, string>;
const colors = <K extends string>(keys: readonly K[]) => z.strictObject(Object.fromEntries(keys.map((k) => [k, hex])) as Record<K, typeof hex>);
/** One appearance of a theme, as an agent gives it. Anything but its colors is refused. */
export const paletteShape = z.strictObject({
  ...colors(REQUIRED_COLORS).shape,
  ...colors(OPTIONAL_COLORS).partial().shape,
  code: colors(CODE_COLORS).partial().optional(),
});
export const themeName = z.string().trim().min(1, "Give the theme a name.").max(MAX_NAME, `Keep the name to ${MAX_NAME} characters.`);

/** What makes or changes a theme. A palette given replaces that palette; null takes it out. */
const themeEdit = z.strictObject({ name: themeName.optional(), light: paletteShape.nullish(), dark: paletteShape.nullish() });
export type ThemeEdit = z.input<typeof themeEdit>;

/** The part of Store themes are kept in. */
export interface ThemeStore {
  getValue<T>(key: string): T | null;
  setSetting(key: string, value: unknown): void;
}

export class Themes {
  constructor(private store: ThemeStore, private changed: () => void, private images: ThemeImages | null = null) {
    // Left by a crash between keeping an image and saving its theme.
    this.dropUnusedImages();
  }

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

  /** Whether anything but the paired device `device` shows this theme: whatever follows the shared one, or another device's own. */
  private shownBeyond(id: string, device: string): boolean {
    return this.state().shared === id || this.devices().some((d) => d.id !== device && d.own === id);
  }

  /** A theme's background image as a data: URL, or null if nimis has none by that name. */
  image(file: unknown): string | null {
    return this.images?.read(file) ?? null;
  }

  /**
   * Puts an image behind the theme `choice`, or takes it away with null. A built-in can't change, so an image
   * for one makes a new theme with its colors. So does one from a paired device whose own theme is shown
   * elsewhere too: that's a change for `device` alone. A new theme is picked in place of the one it's made from.
   */
  setImage(choice: ThemeChoice, data: Buffer | null, device?: string): Theme {
    // A device that follows the shared theme changes it for all, as picking one there does.
    const alone = device !== undefined && this.state(device).own ? device : undefined;
    let theme: Theme;
    if (!isBuiltInChoice(choice)) theme = this.update(choice, {}, data, alone);
    else {
      if (!data) throw new Error("The built-in themes have no image.");
      const { light, dark } = BUILT_IN_PALETTES;
      theme = this.create({ name: "My background", ...(choice !== "dark" && { light }), ...(choice !== "light" && { dark }) }, data);
    }
    if (theme.id !== choice) this.choose(theme.id, { device: alone });
    return theme;
  }

  /** Saves a new theme. A name that's taken gets a number, so no saved theme is replaced. */
  create(input: ThemeEdit, image?: Buffer | null): Theme {
    const { name, light, dark } = themeEdit.parse(input);
    if (name === undefined) throw new Error("Give the theme a name.");
    this.checkRoom();
    if (!light && !dark) throw new Error(NO_PALETTE);
    const theme: Theme = { id: randomUUID(), name: this.freeName(name), ...(light && { light }), ...(dark && { dark }), ...(image && { image: this.keep(image) }) };
    this.save([...this.list(), theme]);
    return theme;
  }

  /**
   * Changes a saved theme, keeping what `input` leaves out. With `device`, the change is for that paired
   * device alone: if anything else shows the theme, it's left as it is and a changed copy is saved instead.
   */
  update(id: string, input: ThemeEdit, image?: Buffer | null, device?: string): Theme {
    const { name, light, dark } = themeEdit.parse(input);
    const before = this.must(id);
    const copy = device !== undefined && this.shownBeyond(id, device);
    if (copy) this.checkRoom();
    const next: Theme = { ...before, ...(copy && { id: randomUUID() }) };
    if (copy || name !== undefined) next.name = this.freeName(name ?? before.name, next.id);
    for (const [mode, palette] of [["light", light], ["dark", dark]] as const) {
      if (palette === null) delete next[mode];
      else if (palette) next[mode] = palette;
    }
    if (!next.light && !next.dark) throw new Error(NO_PALETTE);
    if (image) next.image = this.keep(image);
    else if (image === null) delete next.image;
    this.save(copy ? [...this.list(), next] : this.list().map((t) => (t.id === id ? next : t)));
    return next;
  }

  /** Deletes a theme. Whatever showed it goes back to the shared theme, or to the system's appearance (see state). */
  delete(id: string): void {
    this.must(id);
    this.save(this.list().filter((t) => t.id !== id));
  }

  must(id: string): Theme {
    const theme = this.list().find((t) => t.id === id);
    if (!theme) throw new Error("No saved theme has that id.");
    return theme;
  }

  private save(themes: Theme[]): void {
    this.store.setSetting(THEMES_KEY, themes);
    this.dropUnusedImages();
    this.changed();
  }

  private checkRoom(): void {
    if (this.list().length >= MAX_THEMES) throw new Error(`Nimis keeps up to ${MAX_THEMES} themes. Delete one first.`);
  }

  private keep(image: Buffer) {
    if (!this.images) throw new Error("Images can't be saved here.");
    return this.images.save(image);
  }

  /** Deletes the images no saved theme uses. */
  private dropUnusedImages(): void {
    this.images?.keepOnly(this.list().flatMap((t) => (t.image ? [t.image.file] : [])));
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

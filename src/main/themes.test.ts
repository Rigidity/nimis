import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "../test/helpers";
import { Store } from "./db";
import { MAX_THEMES, Themes, type ThemeEdit } from "./themes";

const dark = { background: "#1f1410", text: "#f5e6d8", accent: "#ff7a3d" };
const light = { background: "#f6efe2", text: "#3b2f22", accent: "#8c3f00" };

function fixture() {
  const path = join(tempDir(), "nimis.db");
  const store = new Store(path);
  let changes = 0;
  const themes = new Themes(store, () => void changes++);
  store.setSetting("remoteDevices", [{ id: "phone", name: "Phone" }, { id: "tablet", name: "Tablet" }]);
  return { store, themes, changes: () => changes, again: () => new Themes(store, () => {}) };
}

it("starts on the system's appearance, with Light and Dark always there to pick", () => {
  const { themes, again } = fixture();
  expect(themes.state()).toEqual({ themes: [], shared: "system" });
  for (const choice of ["light", "dark", "system"]) {
    themes.choose(choice);
    expect(again().state().shared).toBe(choice);
  }
  expect(() => themes.choose("nope")).toThrow("No saved theme");
  expect(() => themes.choose(null)).toThrow("Pick a theme");
});

it("never replaces a saved theme with a new one", () => {
  const { themes, again } = fixture();
  const first = themes.create({ name: "Ember", dark });
  const second = themes.create({ name: " ember ", light });
  expect([first.name, second.name, themes.create({ name: "Dark", dark }).name]).toEqual(["Ember", "ember 2", "Dark 2"]);
  expect(again().must(first.id)).toEqual(first);
  // A long name keeps room for its number, and a theme can keep its own name.
  const long = "x".repeat(40);
  themes.create({ name: long, dark });
  expect(themes.create({ name: long, dark }).name).toBe(`${"x".repeat(38)} 2`);
  expect(themes.update(first.id, { name: "EMBER" }).name).toBe("EMBER");
  expect(themes.update(second.id, { name: "ember 2" }).name).toBe("ember 2");
});

it("changes only what an update gives, and keeps at least one palette", () => {
  const { themes } = fixture();
  const { id } = themes.create({ name: "Ember", dark, light });
  expect(themes.update(id, { dark: { ...dark, accent: "#FFAA00" } })).toMatchObject({ name: "Ember", light, dark: { ...dark, accent: "#ffaa00" } });
  expect(themes.update(id, { light: null })).not.toHaveProperty("light");
  expect(() => themes.update(id, { dark: null })).toThrow("needs a light palette");
  expect(themes.must(id).dark).toBeDefined();
  expect(() => themes.create({ name: "None" })).toThrow("needs a light palette");
  expect(() => themes.create({ dark })).toThrow("name");
});

it("refuses anything that isn't a solid color, and saves none of it", () => {
  const { themes, changes } = fixture();
  const bad: unknown[] = [
    { name: "x", dark: { ...dark, background: "red" } }, { name: "x", dark: { ...dark, background: "#fff" } },
    { name: "x", dark: { ...dark, background: "#00000080" } }, { name: "x", dark: { ...dark, background: "url(https://example.com/a.png)" } },
    { name: "x", dark: { ...dark, css: "body{}" } }, { name: "x", dark: { ...dark, code: { comment: "var(--x)" } } },
    { name: "x", dark: { background: "#000000", text: "#ffffff" } }, { name: "x", dark, image: "https://example.com/a.png" },
    { name: " ", dark }, { name: "x".repeat(41), dark },
  ];
  for (const input of bad) expect(() => themes.create(input as ThemeEdit), JSON.stringify(input)).toThrow();
  expect(themes.list()).toEqual([]);
  expect(changes()).toBe(0);
});

it("lets a paired device differ until it follows again, a theme is picked everywhere or it's unpaired", () => {
  const { store, themes } = fixture();
  const { id } = themes.create({ name: "Ember", dark });
  themes.choose("light", { device: "phone" });
  themes.choose(id);
  expect(themes.state()).not.toHaveProperty("own");
  expect(themes.state("phone")).toMatchObject({ shared: id, own: "light" });
  expect(themes.state("tablet")).toMatchObject({ shared: id, own: null });
  expect(themes.devices()).toEqual([{ id: "phone", name: "Phone", own: "light" }, { id: "tablet", name: "Tablet", own: null }]);
  themes.choose(null, { device: "phone" });
  expect(themes.state("phone").own).toBeNull();
  themes.choose("dark", { device: "phone" });
  themes.choose("light", { everywhere: true });
  expect(themes.state("phone")).toMatchObject({ shared: "light", own: null });
  themes.choose("dark", { device: "phone" });
  store.setSetting("remoteDevices", [{ id: "tablet", name: "Tablet" }]);
  expect(themes.state("phone").own).toBeNull();
  expect(() => themes.choose("dark", { device: "phone" })).toThrow("isn't paired");
});

it("goes back to what's left when a theme in use is deleted", () => {
  const { themes, again } = fixture();
  const { id } = themes.create({ name: "Ember", dark });
  themes.choose(id);
  themes.choose(id, { device: "phone" });
  themes.delete(id);
  expect(again().state("phone")).toEqual({ themes: [], shared: "system", own: null });
  expect(() => themes.delete(id)).toThrow("No saved theme");
});

it("keeps a limited number of themes", () => {
  const { themes } = fixture();
  for (let i = 0; i < MAX_THEMES; i++) themes.create({ name: `T${i}`, dark });
  expect(() => themes.create({ name: "More", dark })).toThrow(`up to ${MAX_THEMES}`);
});

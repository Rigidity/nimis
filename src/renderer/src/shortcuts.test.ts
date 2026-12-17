import { incognitoShortcut } from "@shared/incognito";
import { describe, expect, it } from "vitest";
import { type ShortcutKey, shortcutFor, shortcutLabel } from "./shortcuts";

const press = (key: string, mods: Partial<ShortcutKey> = {}): ShortcutKey => ({ key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...mods });

describe("shortcutFor", () => {
  it("takes ⌘ with the key on a Mac", () => {
    expect(shortcutFor(press("k", { metaKey: true }), true)).toBe("palette");
    expect(shortcutFor(press("K", { metaKey: true }), true)).toBe("palette");
    expect(shortcutFor(press("n", { metaKey: true }), true)).toBe("new-thread");
    expect(shortcutFor(press(",", { metaKey: true }), true)).toBe("settings");
  });

  it("leaves Ctrl alone on a Mac, where text fields edit with it, and takes it elsewhere", () => {
    expect(shortcutFor(press("k", { ctrlKey: true }), true)).toBeNull();
    expect(shortcutFor(press("k", { ctrlKey: true }), false)).toBe("palette");
    expect(shortcutFor(press("k", { metaKey: true }), false)).toBeNull();
  });

  it("ignores other modifiers, other keys, plain keys and composing", () => {
    expect(shortcutFor(press("k", { metaKey: true, shiftKey: true }), true)).toBeNull();
    expect(shortcutFor(press("k", { metaKey: true, altKey: true }), true)).toBeNull();
    expect(shortcutFor(press("k", { metaKey: true, ctrlKey: true }), true)).toBeNull();
    expect(shortcutFor(press("j", { metaKey: true }), true)).toBeNull();
    expect(shortcutFor(press("k"), true)).toBeNull();
    expect(shortcutFor(press("k", { metaKey: true, isComposing: true }), true)).toBeNull();
  });
});

describe("shortcutLabel", () => {
  it("writes the key with ⌘ on a Mac and Ctrl+ elsewhere", () => {
    expect(shortcutLabel("palette", true)).toBe("⌘K");
    expect(shortcutLabel("settings", true)).toBe("⌘,");
    expect(shortcutLabel("new-thread", false)).toBe("Ctrl+N");
  });
});

it.each([true, false])("keeps Incognito separate from ordinary new thread capture (Mac %s)", mac => {
  const input = { type: "keyDown", key: "N", shift: true, alt: false, meta: mac, control: !mac };
  expect(incognitoShortcut(input, mac)).toBe(true);
  expect(shortcutFor(press(input.key, { metaKey: mac, ctrlKey: !mac, shiftKey: true }), mac)).toBeNull();
  for (const change of [{ type: "keyUp" }, { isComposing: true }, { isAutoRepeat: true }, { alt: true }, { shift: false }, { key: "K" }]) {
    expect(incognitoShortcut({ ...input, ...change }, mac)).toBe(false);
  }
  expect(incognitoShortcut(input, !mac)).toBe(false);
});

import { describe, expect, it } from "vitest";
import { holdsKeys, type KeyLike, shouldFocusComposer, SIDE_CHAT, typingSideChat } from "./typeToFocus";

/** A stand-in element that `closest` matches against any of the given selector parts. */
const el = (...matches: string[]) => ({
  closest: (selector: string) => (selector.split(",").some((part) => matches.includes(part.trim())) ? {} : null),
});

const body = el("body");

const key = (k: string, extra: Partial<KeyLike> = {}): KeyLike => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  isComposing: false,
  target: body,
  ...extra,
});

describe("shouldFocusComposer", () => {
  it("takes printable characters typed with nothing focused", () => {
    for (const k of ["a", "Z", "7", "?", "é", "😀"]) expect(shouldFocusComposer(key(k)), k).toBe(true);
  });

  it("takes characters typed with Shift or Option", () => {
    expect(shouldFocusComposer(key("A"))).toBe(true);
    expect(shouldFocusComposer(key("å"))).toBe(true);
  });

  it("leaves named keys alone", () => {
    for (const k of [" ", "Enter", "Escape", "Tab", "Backspace", "ArrowUp", "F5", "Dead", "Process", "Shift"]) {
      expect(shouldFocusComposer(key(k)), k).toBe(false);
    }
  });

  it("leaves file and hunk navigation in the focused review panel", () => {
    const target = el("[data-review-navigation]");
    for (const k of "jknp") expect(shouldFocusComposer(key(k, { target }))).toBe(false);
    expect(shouldFocusComposer(key("a", { target }))).toBe(true);
  });

  it("leaves shortcuts alone", () => {
    expect(shouldFocusComposer(key("c", { metaKey: true }))).toBe(false);
    expect(shouldFocusComposer(key("k", { ctrlKey: true }))).toBe(false);
  });

  it("leaves keys that are mid-composition", () => {
    expect(shouldFocusComposer(key("a", { isComposing: true }))).toBe(false);
  });

  it("leaves typing in fields alone", () => {
    for (const field of ["input", "textarea", "select", "[contenteditable]:not([contenteditable='false'])"]) {
      expect(shouldFocusComposer(key("a", { target: el(field) })), field).toBe(false);
    }
    expect(shouldFocusComposer(key("a", { target: { ...body, isContentEditable: true } }))).toBe(false);
  });

  it("leaves typing in open dialogs and menus alone", () => {
    for (const role of ["[role=dialog]", "[role=alertdialog]", "[role=menu]", "[role=listbox]"]) {
      expect(shouldFocusComposer(key("a", { target: el(role) })), role).toBe(false);
    }
  });

  it("sends letters typed on a focused control to the composer", () => {
    expect(shouldFocusComposer(key("a", { target: el("button") }))).toBe(true);
    // A closed select, which would otherwise pick the first option starting with the letter.
    expect(shouldFocusComposer(key("b", { target: el("button", "[role=combobox]") }))).toBe(true);
  });

  it("takes a key with no element target", () => {
    expect(shouldFocusComposer(key("a", { target: null }))).toBe(true);
  });
});

describe("holdsKeys", () => {
  it("is true in fields, dialogs and menus, and false elsewhere", () => {
    expect(holdsKeys(el("textarea"))).toBe(true);
    expect(holdsKeys(el("[role=alertdialog]"))).toBe(true);
    expect(holdsKeys(el("[role=menu]"))).toBe(true);
    expect(holdsKeys(el("button"))).toBe(false);
    expect(holdsKeys(body)).toBe(false);
    expect(holdsKeys(null)).toBe(false);
  });
});

describe("typingSideChat", () => {
  interface Fake { closest(selector: string): Fake | null; isConnected: boolean }
  const panel: Fake = { closest: (selector) => (selector === SIDE_CHAT ? panel : null), isConnected: true };
  const inside: Fake = { closest: panel.closest, isConnected: true };
  const outside: Fake = { closest: () => null, isConnected: true };

  it("is the one focus is in, wherever was clicked last", () => {
    expect(typingSideChat(inside, null)).toBe(panel);
    expect(typingSideChat(outside, panel)).toBeNull();
  });

  it("is the one clicked last when nothing has focus, while it's open", () => {
    expect(typingSideChat(null, panel)).toBe(panel);
    expect(typingSideChat(null, null)).toBeNull();
    expect(typingSideChat<Fake>(null, { ...panel, isConnected: false })).toBeNull();
  });
});

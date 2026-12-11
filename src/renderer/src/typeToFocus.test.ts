import { describe, expect, it } from "vitest";
import { holdsKeys, type KeyLike, shouldFocusComposer } from "./typeToFocus";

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
    for (const k of ["a", "Z", "7", "?", " ", "é", "😀"]) expect(shouldFocusComposer(key(k)), k).toBe(true);
  });

  it("takes characters typed with Shift or Option", () => {
    expect(shouldFocusComposer(key("A"))).toBe(true);
    expect(shouldFocusComposer(key("å"))).toBe(true);
  });

  it("leaves named keys alone", () => {
    for (const k of ["Enter", "Escape", "Tab", "Backspace", "ArrowUp", "F5", "Dead", "Process", "Shift"]) {
      expect(shouldFocusComposer(key(k)), k).toBe(false);
    }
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

  it("lets Space activate a focused control, but sends letters typed on one to the composer", () => {
    expect(shouldFocusComposer(key(" ", { target: el("button") }))).toBe(false);
    expect(shouldFocusComposer(key(" ", { target: el("[role=checkbox]") }))).toBe(false);
    expect(shouldFocusComposer(key("a", { target: el("button") }))).toBe(true);
  });

  it("takes letters typed on a closed select, so they don't pick an option, but lets Space open it", () => {
    const trigger = el("button", "[role=combobox]");
    expect(shouldFocusComposer(key("b", { target: trigger }))).toBe(true);
    expect(shouldFocusComposer(key(" ", { target: trigger }))).toBe(false);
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

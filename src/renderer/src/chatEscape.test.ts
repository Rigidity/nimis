import { expect, it, onTestFinished, vi } from "vitest";
import { listenForEscape } from "./chatEscape";

const escape = {
  key: "Escape", repeat: false, defaultPrevented: false, isComposing: false, keyCode: 27,
  shiftKey: false, metaKey: false, ctrlKey: false, altKey: false,
};

/** A window and document just real enough for the listener. Keys go to the composer unless told otherwise. */
function chatPage() {
  class Element {
    constructor(private field = false) {}
    closest() { return this.field ? this : null; }
    focus() { state.focused = this; }
  }
  const page = new EventTarget();
  let overlay = false;
  vi.stubGlobal("Element", Element);
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", { querySelector: () => (overlay ? {} : null) });
  const state: { reply: boolean; focused?: Element } = { reply: true };
  const composer = new Element(true);
  const button = new Element();
  const otherField = new Element(true);
  const outside = new Element();
  const unlisten = listenForEscape({ contains: (el: unknown) => el !== outside } as never, composer as never, () => {
    const had = state.reply;
    state.reply = false;
    return had;
  });
  onTestFinished(() => { unlisten(); vi.unstubAllGlobals(); });
  /** Presses Escape and returns whether something took the key. */
  const press = (change: Record<string, unknown> = {}) => {
    const event = new Event("keydown", { cancelable: true });
    for (const [name, value] of Object.entries({ ...escape, target: composer, ...change })) {
      if (name === "defaultPrevented") { if (value) event.preventDefault(); } else Object.defineProperty(event, name, { value });
    }
    page.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { state, press, composer, button, otherField, outside, setOverlay: (open: boolean) => { overlay = open; } };
}

it("removes the reply once and leaves repeated Escape presses unhandled", () => {
  const { state, press, composer, button } = chatPage();
  expect(press({ target: button })).toBe(true);
  expect(state.reply).toBe(false);
  expect(state.focused).toBe(composer);
  expect(press({ repeat: true })).toBe(false);
  expect(press()).toBe(false);
  expect(press()).toBe(false);
});

it("leaves the reply to overlays and other fields", () => {
  const { state, press, otherField, outside, setOverlay } = chatPage();
  setOverlay(true);
  press();
  setOverlay(false);
  press({ target: otherField });
  press({ target: outside });
  expect(state.reply).toBe(true);
});

it.each([
  { defaultPrevented: true }, { isComposing: true }, { keyCode: 229 }, { key: "a" },
  { metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { repeat: true },
])("keeps the reply on handled, composing, modified or held keys %o", (change) => {
  const { state, press } = chatPage();
  press(change);
  expect(state.reply).toBe(true);
});

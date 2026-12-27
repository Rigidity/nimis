import { expect, it, onTestFinished, vi } from "vitest";
import { listenForEscape, stopAction } from "./stopShortcut";

const escape = {
  key: "Escape", repeat: false, defaultPrevented: false, isComposing: false, keyCode: 27,
  shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, timeStamp: 2000,
};

it("requires a second distinct Escape within 1.5 seconds", () => {
  expect(stopAction(escape, null)).toBe("arm");
  expect(stopAction({ ...escape, repeat: true }, 1000)).toBe("ignore");
  expect(stopAction(escape, 500)).toBe("arm");
  expect(stopAction(escape, 1000)).toBe("stop");
});

it.each([
  { defaultPrevented: true }, { isComposing: true }, { keyCode: 229 }, { key: "a" },
  { metaKey: true }, { ctrlKey: true }, { altKey: true }, { shiftKey: true },
])("disarms on intervening, consumed, composing or modified keys %o", (change) => {
  expect(stopAction({ ...escape, ...change }, 1000)).toBe("reset");
});

/** A window and document just real enough for the listener. Keys go to the composer unless told otherwise. */
function chatPage({ reply = false, running = true } = {}) {
  class Element {
    constructor(private field = false) {}
    closest() { return this.field ? this : null; }
    focus() { state.focused = this; }
  }
  const page = new EventTarget();
  let overlay = false;
  vi.stubGlobal("Element", Element);
  vi.stubGlobal("window", Object.assign(page, { setTimeout, clearTimeout }));
  vi.stubGlobal("document", { querySelector: () => (overlay ? {} : null) });
  const state: { reply: boolean; prompts: number; stops: number; focused?: Element } = { reply, prompts: 0, stops: 0 };
  const composer = new Element(true);
  const button = new Element();
  const otherField = new Element(true);
  const outside = new Element();
  const unlisten = listenForEscape({ contains: (el: unknown) => el !== outside } as never, composer as never, () => {
    const had = state.reply;
    state.reply = false;
    return had;
  }, running ? { prompt: () => (state.prompts++, () => {}), stop: () => void state.stops++ } : null);
  onTestFinished(() => { unlisten(); vi.unstubAllGlobals(); });
  let now = 1000;
  /** Presses Escape and returns whether something took the key. */
  const press = (change: Record<string, unknown> = {}) => {
    const event = new Event("keydown", { cancelable: true });
    for (const [name, value] of Object.entries({ ...escape, target: composer, timeStamp: now += 100, ...change })) {
      if (name === "defaultPrevented") { if (value) event.preventDefault(); } else Object.defineProperty(event, name, { value });
    }
    page.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { state, press, composer, button, otherField, outside, setOverlay: (open: boolean) => { overlay = open; } };
}

it("takes off the reply without arming the stop, then stops as usual", () => {
  const { state, press } = chatPage({ reply: true });
  expect(press()).toBe(true);
  expect(state).toMatchObject({ reply: false, prompts: 0, stops: 0 });
  // Held down, the same press does nothing more.
  for (let i = 0; i < 5; i++) press({ repeat: true });
  expect(state).toMatchObject({ reply: false, prompts: 0, stops: 0 });
  press();
  expect(state).toMatchObject({ reply: false, prompts: 1, stops: 0 });
  press();
  expect(state).toMatchObject({ reply: false, prompts: 1, stops: 1 });
});

it("drops an armed stop when Escape takes off a reply picked since", () => {
  const { state, press } = chatPage();
  press();
  state.reply = true;
  press();
  press();
  expect(state).toMatchObject({ reply: false, prompts: 2, stops: 0 });
});

it("takes off the reply from a button in the chat and with no turn running", () => {
  const { state, press, composer, button } = chatPage({ reply: true, running: false });
  expect(press({ target: button })).toBe(true);
  expect(state.reply).toBe(false);
  // The button may have been the quote itself, now gone.
  expect(state.focused).toBe(composer);
  // With nothing to take off or stop, the key is left alone.
  expect(press()).toBe(false);
  expect(state).toMatchObject({ reply: false, prompts: 0, stops: 0 });
});

it("leaves the reply to overlays, other fields and keys already handled", () => {
  const { state, press, otherField, outside, setOverlay } = chatPage({ reply: true });
  setOverlay(true);
  press();
  setOverlay(false);
  press({ target: otherField });
  press({ target: outside });
  press({ defaultPrevented: true });
  press({ isComposing: true });
  press({ shiftKey: true });
  // Still held from closing a menu.
  press({ repeat: true });
  expect(state).toMatchObject({ reply: true, prompts: 0, stops: 0 });
});

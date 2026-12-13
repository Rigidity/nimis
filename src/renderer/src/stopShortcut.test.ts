import { expect, it } from "vitest";
import { stopAction } from "./stopShortcut";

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

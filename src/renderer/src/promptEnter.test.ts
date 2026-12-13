import { describe, expect, it } from "vitest";
import { shouldSubmitOnEnter } from "./promptEnter";

const enter = { shiftKey: false, ctrlKey: false, metaKey: false, isComposing: false };

describe("prompt Return key", () => {
  it("leaves plain Return to the touch keyboard and submits on desktop", () => {
    expect(shouldSubmitOnEnter(enter, true, false)).toBe(false);
    expect(shouldSubmitOnEnter(enter, false, false)).toBe(true);
  });

  it.each([true, false])("preserves shortcuts and composition with touch=%s", (touch) => {
    const ctrl = { ...enter, ctrlKey: true };
    expect(shouldSubmitOnEnter(ctrl, touch, false)).toBe(true);
    expect(shouldSubmitOnEnter({ ...enter, metaKey: true }, touch, false)).toBe(true);
    expect(shouldSubmitOnEnter({ ...enter, shiftKey: true }, touch, false)).toBe(false);
    expect(shouldSubmitOnEnter({ ...ctrl, isComposing: true }, touch, false)).toBe(false);
    expect(shouldSubmitOnEnter(ctrl, touch, true)).toBe(false);
  });
});

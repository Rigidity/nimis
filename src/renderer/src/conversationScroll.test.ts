import { describe, expect, it } from "vitest";
import { updateScroll } from "./conversationScroll";

function viewport(top = 600) {
  return {
    scrollHeight: 1000, clientHeight: 400,
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.min(value, this.scrollHeight - this.clientHeight); },
  };
}

describe("conversation scrolling", () => {
  const bottom = { top: 600, following: true };

  it("follows a smaller viewport and subsequent late content growth", () => {
    const view = viewport();
    view.clientHeight -= 54;
    const next = updateScroll(view, bottom);
    expect(next).toEqual({ top: 654, following: true });
    view.scrollHeight += 2000;
    expect(updateScroll(view, next)).toEqual({ top: 2654, following: true });
  });

  it("honors even a one-pixel scroll up before a resize callback", () => {
    const view = viewport(599);
    view.scrollHeight += 50;
    const next = updateScroll(view, bottom);
    expect(next).toEqual({ top: 599, following: false });
    view.scrollTop = 640;
    expect(updateScroll(view, next)).toEqual({ top: 640, following: false });
    view.scrollTop = 650;
    expect(updateScroll(view, next)).toEqual({ top: 650, following: true });
  });

  it("does not reattach on a shrink until the position is clamped to the end", () => {
    const view = viewport(520);
    const detached = updateScroll(view, bottom);
    view.scrollHeight -= 60;
    expect(updateScroll(view, detached)).toEqual(detached);
    view.scrollHeight -= 20;
    expect(updateScroll(view, detached).following).toBe(true);
  });
});

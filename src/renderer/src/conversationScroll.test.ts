import { describe, expect, it } from "vitest";
import { updateScroll } from "./conversationScroll";

function viewport(top = 600, rounding = 0) {
  return {
    scrollHeight: 1000, clientHeight: 400,
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.min(value, this.scrollHeight - this.clientHeight - rounding); },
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

  it("reattaches at a fractional maximum and follows the next reply", () => {
    const view = viewport(599.5, 0.5);
    const next = updateScroll(view, { top: 540, following: false });
    expect(next.following).toBe(true);
    view.scrollHeight += 100;
    expect(updateScroll(view, next).top).toBe(699.5);
  });

  it("keeps the reading position while another tab hides the chat", () => {
    const hidden = { scrollHeight: 0, clientHeight: 0, scrollTop: 0 };
    const detached = { top: 200, following: false };
    const saved = updateScroll(hidden, detached);
    expect(updateScroll(viewport(0), saved)).toEqual(detached);
    expect(updateScroll(viewport(0), updateScroll(hidden, bottom))).toEqual(bottom);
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

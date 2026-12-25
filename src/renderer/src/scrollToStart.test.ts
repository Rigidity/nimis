import { afterEach, expect, it, vi } from "vitest";
import { scrollToStart } from "./scrollToStart";

afterEach(() => vi.unstubAllGlobals());

const at = (top: number, rest = {}) => ({ getBoundingClientRect: () => ({ top }), ...rest }) as unknown as Element;

it("brings the target to the top of the list's box, below its scroll margin", () => {
  vi.stubGlobal("getComputedStyle", () => ({ scrollMarginTop: "56px" }));
  const list = at(100, { scrollTop: 40, clientTop: 1 });
  scrollToStart(list, at(500));
  expect(list.scrollTop).toBe(40 + 500 - 100 - 1 - 56);
  scrollToStart(list, at(-200));
  expect(list.scrollTop).toBe(383 - 200 - 100 - 1 - 56);
});

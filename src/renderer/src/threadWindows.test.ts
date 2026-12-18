import { expect, it } from "vitest";
import { pinnedThread } from "./threadWindows";

it("pins a desktop window to the thread its address names, and never a page over HTTP", () => {
  expect(pinnedThread("?thread=abc", true)).toBe("abc");
  expect(pinnedThread("", true)).toBeNull();
  expect(pinnedThread("?thread=", true)).toBeNull();
  expect(pinnedThread("?thread=abc", false)).toBeNull();
});

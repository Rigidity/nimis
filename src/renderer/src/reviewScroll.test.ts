import { expect, it } from "vitest";
import { reviewAnchor } from "./reviewScroll";

it.each([
  // natural row offset before, after layout, expected scroll
  [-850, -850, 70], // sticky row
  [120, 120, 920], // visible header
  [-100, -810, 110], // collapse earlier files too
  [0, 400, 1320], // expand above the anchor
])("keeps a row at %i in place after layout moves it to %i", (before, after, expected) => {
  let offset = before;
  const row = { getBoundingClientRect: () => ({ top: 220 + offset, bottom: 500 }) };
  const content = { style: { minHeight: "" } };
  const list = {
    scrollTop: 920,
    clientHeight: 580,
    scrollHeight: 580,
    firstElementChild: content,
    getBoundingClientRect: () => ({ top: 220 }),
    querySelectorAll: () => [{ hidden: true }, row],
    contains: (item: unknown) => item === row,
  };
  const root = list as unknown as HTMLElement;
  const restore = reviewAnchor(root, before === after ? row as unknown as HTMLElement : undefined);
  offset = after;
  expect(restore!()).toBe(row);
  expect(list.scrollTop).toBe(expected);
  expect(content.style.minHeight).toBe(expected + 580 + "px");
  list.scrollHeight = 4000;
  reviewAnchor(root, row as unknown as HTMLElement)!();
  expect(content.style.minHeight).toBe("");
});

import { describe, it, expect } from "vitest";
import { reviewModel, contextRanges, wordRanges, generated } from "./reviewModel";

describe("review model", () => {
  const input = { before: "a\nb\n", after: "aa\nbb\n", viewed: "aa\nb\n", since: true, ignore: false };
  it("compares to the exact snapshot until cleared, including empty snapshots", () => {
    expect(reviewModel(input).hunks).toEqual([[1, 2]]);
    expect(reviewModel({ ...input, since: false }).hunks).toEqual([[0, 2]]);
    expect(reviewModel({ ...input, viewed: null }).hunks).toEqual([[0, 2]]);
    expect(reviewModel({ ...input, viewed: input.after }).hunks).toEqual([]);
    expect(reviewModel({ ...input, viewed: "" }).old).toEqual([]);
  });
  it("ignores whitespace without altering quoted lines or losing final newline changes", () => {
    const m = reviewModel({ ...input, after: " a a \nb\n", ignore: true });
    expect(m.hunks).toEqual([]);
    expect(m.next[0]).toBe(" a a \n");
    expect(reviewModel({ ...input, after: "aa\nb" }).hunks).toEqual([[1, 2]]);
  });
  it("expands above and below without double-counting overlap", () => {
    const before = Array.from({ length: 50 }, (_, n) => n + "\n").join("");
    const m = reviewModel({ ...input, viewed: before, after: before.replace("10", "x").replace("30", "y") });
    expect(contextRanges(m, false, {})).toEqual([
      [7, 14],
      [27, 34],
    ]);
    expect(contextRanges(m, false, { 0: 20, 1: 20, 2: 20, 3: 20 })).toEqual([
      [0, 30],
      [30, 50],
    ]);
    expect(contextRanges(m, true, {})).toEqual([[0, 50]]);
  });
  it("marks just replaced words", () => expect(wordRanges("return total", "return amount")).toEqual({ old: [[7, 12]], next: [[7, 13]] }));
  it("recognizes generated paths", () =>
    expect(["a/yarn.lock", "package-lock.json", "pnpm-lock.yaml", "src/generated/x", "main.min.js", "src/x.ts"].map(generated)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]));
});

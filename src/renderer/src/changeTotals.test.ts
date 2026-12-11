import { describe, expect, it } from "vitest";
import { mergeLoaded } from "./changeTotals";

const t = (added: number) => ({ added, removed: 0, files: 1 });

describe("mergeLoaded", () => {
  it("takes what loaded, but keeps totals that arrived live while it loaded", () => {
    expect(mergeLoaded({ a: t(1), b: t(2) }, { b: t(5) }, new Set(["b"]))).toEqual({ a: t(1), b: t(5) });
  });

  it("replaces what was shown before the load, as after a resync", () => {
    expect(mergeLoaded({ a: t(1) }, { a: t(9), gone: t(3) }, new Set())).toEqual({ a: t(1) });
  });

  it("doesn't bring back totals cleared while it loaded", () => {
    expect(mergeLoaded({ a: t(1), b: t(2) }, {}, new Set(["b"]))).toEqual({ a: t(1) });
  });
});

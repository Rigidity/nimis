import { describe, expect, it } from "vitest";
import { clampSidebarWidth, loadSidebarWidth, saveSidebarWidth, SIDEBAR_WIDTH, SIDEBAR_WIDTH_KEY } from "./sidebarWidth";

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

describe("clampSidebarWidth", () => {
  it("keeps the width between the minimum and maximum, in whole pixels", () => {
    expect(clampSidebarWidth(0)).toBe(SIDEBAR_WIDTH.min);
    expect(clampSidebarWidth(10_000)).toBe(SIDEBAR_WIDTH.max);
    expect(clampSidebarWidth(333.6)).toBe(334);
  });
});

describe("loadSidebarWidth", () => {
  it("falls back to the default with nothing saved, no storage, or a value that isn't a number", () => {
    expect(loadSidebarWidth(memoryStorage())).toBe(SIDEBAR_WIDTH.default);
    expect(loadSidebarWidth(undefined)).toBe(SIDEBAR_WIDTH.default);
    expect(loadSidebarWidth(memoryStorage({ [SIDEBAR_WIDTH_KEY]: "wide" }))).toBe(SIDEBAR_WIDTH.default);
    expect(loadSidebarWidth(memoryStorage({ [SIDEBAR_WIDTH_KEY]: "" }))).toBe(SIDEBAR_WIDTH.default);
  });

  it("clamps a saved width that's out of range", () => {
    expect(loadSidebarWidth(memoryStorage({ [SIDEBAR_WIDTH_KEY]: "360" }))).toBe(360);
    expect(loadSidebarWidth(memoryStorage({ [SIDEBAR_WIDTH_KEY]: "5" }))).toBe(SIDEBAR_WIDTH.min);
    expect(loadSidebarWidth(memoryStorage({ [SIDEBAR_WIDTH_KEY]: "9000" }))).toBe(SIDEBAR_WIDTH.max);
  });

  it("falls back to the default when storage throws", () => {
    const throwing = { getItem: () => { throw new Error("denied"); } };
    expect(loadSidebarWidth(throwing)).toBe(SIDEBAR_WIDTH.default);
  });
});

describe("saveSidebarWidth", () => {
  it("round-trips a width, and stores the default as no value", () => {
    const storage = memoryStorage();
    saveSidebarWidth(storage, 400);
    expect(loadSidebarWidth(storage)).toBe(400);
    saveSidebarWidth(storage, SIDEBAR_WIDTH.default);
    expect(storage.items.has(SIDEBAR_WIDTH_KEY)).toBe(false);
  });

  it("ignores storage that throws", () => {
    const throwing = { setItem: () => { throw new Error("full"); }, removeItem: () => {} };
    expect(() => saveSidebarWidth(throwing, 400)).not.toThrow();
  });
});

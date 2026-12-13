import { expect, it } from "vitest";

// The page loads this module before httpBridge.ts (or the preload) puts window.nimis in place, so
// loading it mustn't reach for window.nimis: that left the window blank.
it("loads before window.nimis is there", async () => {
  expect((globalThis as { window?: unknown }).window).toBeUndefined();
  const { player } = await import("./ReadAloud");
  expect(player.getState().reading).toBeNull();
});

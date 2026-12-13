import { expect, it, vi } from "vitest";

// The page loads this module before httpBridge.ts (or the preload) puts window.nimis in place, so
// loading it mustn't reach for window.nimis: that left the window blank.
it("loads before window.nimis is there", async () => {
  expect((globalThis as { window?: unknown }).window).toBeUndefined();
  const { player } = await import("./ReadAloud");
  expect(player.getState().reading).toBeNull();
});

it("renews while connected, prepares on return, and cleans up each auto-read page independently", async () => {
  const { keepReadAloudWarm } = await import("./ReadAloud");
  const prepareReadAloud = vi.fn(async (_renew?: boolean) => {});
  const off = vi.fn();
  const onEvent = vi.fn((_listener: (event: { type: "resync" }) => void) => off);
  const phone = new EventTarget();
  vi.useFakeTimers();
  try {
    const stopPhone = keepReadAloudWarm({ prepareReadAloud, onEvent }, phone);
    const stopDesktop = keepReadAloudWarm({ prepareReadAloud, onEvent }, new EventTarget());
    expect(prepareReadAloud.mock.calls).toEqual([[false], [false]]);
    phone.dispatchEvent(new Event("pagehide"));
    const reconnect = onEvent.mock.calls[0]![0];
    reconnect({ type: "resync" });
    vi.advanceTimersByTime(3 * 60_000);
    expect(prepareReadAloud.mock.calls).toEqual([[false], [false], [true]]);
    stopDesktop();
    phone.dispatchEvent(new Event("pageshow"));
    phone.dispatchEvent(new Event("pageshow"));
    reconnect({ type: "resync" });
    expect(prepareReadAloud.mock.calls.slice(3)).toEqual([[false], [true]]);
    stopPhone();
    phone.dispatchEvent(new Event("pageshow"));
    vi.advanceTimersByTime(20 * 60_000);
    expect(prepareReadAloud).toHaveBeenCalledTimes(5);
    expect(off).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

import { afterEach, expect, it, vi } from "vitest";
import { recheckUsageOnFocus } from "./usageRecheck";

afterEach(() => vi.unstubAllGlobals());

it("rechecks usage when the window comes back, at most every 30 seconds, and stops when told", () => {
  const listeners = { window: new EventTarget(), document: Object.assign(new EventTarget(), { hidden: false }) };
  vi.stubGlobal("window", listeners.window);
  vi.stubGlobal("document", listeners.document);
  let now = 0;
  const refresh = vi.fn();
  const stop = recheckUsageOnFocus(refresh, () => now);
  listeners.window.dispatchEvent(new Event("focus"));
  expect(refresh).not.toHaveBeenCalled(); // just loaded
  now = 30_000;
  listeners.document.dispatchEvent(new Event("visibilitychange"));
  listeners.window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(1);
  // Hidden (asleep, minimized): nothing until it's shown again.
  now = 120_000;
  listeners.document.hidden = true;
  listeners.document.dispatchEvent(new Event("visibilitychange"));
  expect(refresh).toHaveBeenCalledTimes(1);
  listeners.document.hidden = false;
  listeners.document.dispatchEvent(new Event("visibilitychange"));
  expect(refresh).toHaveBeenCalledTimes(2);
  stop();
  now = 1_000_000;
  listeners.window.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(2);
});

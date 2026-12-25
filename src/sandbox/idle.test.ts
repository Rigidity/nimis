import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IDLE_STOP_MS, stopWhenIdle } from "./idle";

const MINUTE = 60_000;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("stops once, after 30 unused minutes", () => {
  const stop = vi.fn();
  stopWhenIdle(() => false, stop);
  vi.advanceTimersByTime(IDLE_STOP_MS - MINUTE);
  expect(stop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  expect(stop).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(2 * IDLE_STOP_MS);
  expect(stop).toHaveBeenCalledOnce();
});

it("starts the 30 minutes over with each call", () => {
  const stop = vi.fn();
  const idle = stopWhenIdle(() => false, stop);
  vi.advanceTimersByTime(IDLE_STOP_MS - MINUTE);
  idle.used();
  vi.advanceTimersByTime(IDLE_STOP_MS - MINUTE);
  expect(stop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  expect(stop).toHaveBeenCalledOnce();
});

it("waits while a page is open or a turn runs, then 30 minutes more", () => {
  const stop = vi.fn();
  let inUse = true;
  stopWhenIdle(() => inUse, stop);
  vi.advanceTimersByTime(3 * IDLE_STOP_MS);
  inUse = false;
  vi.advanceTimersByTime(IDLE_STOP_MS - MINUTE);
  expect(stop).not.toHaveBeenCalled();
  vi.advanceTimersByTime(MINUTE);
  expect(stop).toHaveBeenCalledOnce();
});

import { expect, it, onTestFinished, vi } from "vitest";
import type { BackendEvent } from "@shared/types";
import { percentages, watchComputerStats } from "./ComputerStats";
import { eventsConnected } from "./httpBridge";

vi.mock("./httpBridge", () => ({ eventsConnected: vi.fn() }));

it("shows capacity used and CPU busy since the last visible sample", () => {
  const sample = { disk: { free: 1, total: 3 }, cpu: { idle: 110, total: 240 }, ram: { free: 0, total: 100 } };
  expect(percentages(sample, null)).toEqual({ SSD: "67%", CPU: "—", RAM: "100%" });
  expect(percentages(sample, { idle: 100, total: 200 }).CPU).toBe("75%");
});

it("distinguishes idle from unavailable, empty or reset counters", () => {
  const cpu = { idle: 10, total: 20 };
  const sample = { disk: null, cpu, ram: { free: 0, total: 0 } };
  expect(percentages(sample, { idle: 0, total: 10 })).toEqual({ SSD: "—", CPU: "0%", RAM: "—" });
  expect(percentages(sample, cpu).CPU).toBe("—");
  expect(percentages(sample, { idle: 20, total: 30 }).CPU).toBe("—");
  expect(percentages(null, cpu)).toEqual({ SSD: "—", CPU: "—", RAM: "—" });
});

it("samples only while visible and connected, dropping late results and restarting CPU on reconnect", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
  const page = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", page);
  let emit!: (event: BackendEvent) => void;
  const off = vi.fn();
  let total = 0;
  const sample = () => ({ disk: null, cpu: { idle: 0, total: ++total }, ram: { free: 1, total: 4 } });
  const read = vi.fn(async () => sample());
  vi.stubGlobal("window", { nimis: { getComputerStats: read, onEvent: (fn: typeof emit) => { emit = fn; return off; } } });
  const connected = vi.mocked(eventsConnected).mockReturnValue(false);
  const show = vi.fn();
  const stop = watchComputerStats(show);
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).not.toHaveBeenCalled();
  connected.mockReturnValue(true);
  emit({ type: "events-connected" });
  await vi.advanceTimersByTimeAsync(2500);
  expect(show).toHaveBeenLastCalledWith({ SSD: "—", CPU: "100%", RAM: "75%" });
  let finish!: (value: ReturnType<typeof sample>) => void;
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await vi.advanceTimersByTimeAsync(2500);
  connected.mockReturnValue(false);
  emit({ type: "events-disconnected" });
  finish(sample());
  await vi.advanceTimersByTimeAsync(5000);
  expect(show).toHaveBeenLastCalledWith(percentages(null, null));
  expect(read).toHaveBeenCalledTimes(3);
  connected.mockReturnValue(true);
  emit({ type: "resync" });
  await vi.advanceTimersByTimeAsync(0);
  expect(show).toHaveBeenLastCalledWith({ SSD: "—", CPU: "—", RAM: "75%" });
  await vi.advanceTimersByTimeAsync(2500);
  expect(show).toHaveBeenLastCalledWith({ SSD: "—", CPU: "100%", RAM: "75%" });
  read.mockRejectedValueOnce(new Error("offline"));
  await vi.advanceTimersByTimeAsync(2500);
  expect(show).toHaveBeenLastCalledWith(percentages(null, null));
  await vi.advanceTimersByTimeAsync(2500);
  expect(show).toHaveBeenLastCalledWith({ SSD: "—", CPU: "—", RAM: "75%" });
  page.hidden = true;
  page.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).toHaveBeenCalledTimes(7);
  page.hidden = false;
  page.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(0);
  expect(show).toHaveBeenLastCalledWith({ SSD: "—", CPU: "—", RAM: "75%" });
  stop();
  expect(off).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

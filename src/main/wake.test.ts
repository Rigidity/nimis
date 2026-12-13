import { afterEach, expect, it, vi } from "vitest";
import { WakeAlarm } from "./wake";

const request = { requestId: "batch", thread: "Assistant", message: "Both builds passed." };
afterEach(() => { vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers();
  const panel = { update: vi.fn(), close: vi.fn() };
  const play = vi.fn(async (_volume: number, _signal: AbortSignal) => {});
  const open = vi.fn(async (_stop: () => void, _failed: () => void) => panel);
  const alarm = new WakeAlarm({ play, open });
  return { alarm, panel, open, play };
}

it("shares one loop, caps escalation and remembers acknowledged requests", async () => {
  const { alarm, panel, play, open } = setup();
  const other = { ...request, requestId: "other" };
  expect(await Promise.all([request, request, other].map((r) => alarm.ring(r)))).toEqual(["started", "duplicate", "joined"]);
  expect(open).toHaveBeenCalledTimes(1);
  expect(panel.update).toHaveBeenCalledWith([request, other], false);
  await vi.advanceTimersByTimeAsync(80000);
  const levels = play.mock.calls.map(([volume]) => volume);
  expect(levels.slice(0, 2)).toEqual([0.06, 0.09]);
  expect(levels.slice(-2)).toEqual([0.45, 0.45]);
  expect(Math.max(...levels)).toBe(0.45);
  open.mock.calls[0][0]();
  expect(play.mock.calls[0][1].aborted).toBe(true);
  expect(panel.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(8000);
  expect(play).toHaveBeenCalledTimes(levels.length);
  expect(await alarm.ring(request)).toBe("duplicate");
});

it("reports player failure and retries, and stops in-flight playback on quit", async () => {
  const { alarm, play, panel } = setup();
  play.mockRejectedValueOnce(new Error("player failed"));
  expect(await alarm.ring(request)).toMatch(/failed/);
  expect(panel.update).toHaveBeenLastCalledWith([request], true);
  await vi.advanceTimersByTimeAsync(4000);
  expect(panel.update).toHaveBeenLastCalledWith([request], false);
  play.mockImplementationOnce(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(4000);
  alarm.stop();
  expect(play.mock.calls[2][1].aborted).toBe(true);
});

it("never plays without an acknowledgement window, even on a late load", async () => {
  const { alarm, open, panel, play } = setup();
  let loaded!: () => void;
  open.mockImplementationOnce(() => new Promise((resolve) => { loaded = () => resolve(panel); }));
  const result = alarm.ring(request);
  await vi.advanceTimersByTimeAsync(10000);
  expect(await result).toBe("alarm unavailable");
  loaded();
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.close).toHaveBeenCalledOnce();
  expect(play).not.toHaveBeenCalled();
});

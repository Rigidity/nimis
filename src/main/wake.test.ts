import { afterEach, expect, it, vi } from "vitest";
import { Rpc } from "@shared/rpc";
import { WakeClient, ringOnMac } from "./wakeRpc";
import { WakeAlarm, type WakeRequest } from "./wake";
import { existsSync, readFileSync } from "node:fs";
import { alarmGain, alarmTones, macAlarmAudio, RATE } from "./wakeAudio";

const request: WakeRequest = { requestId: "batch", thread: "Private title", message: "Private details", spokenReason: "The build passed." };
afterEach(() => { vi.useRealTimers(); });

function setup() {
  vi.useFakeTimers();
  const panel = { update: vi.fn(), close: vi.fn() };
  const play = vi.fn(async (_kind: "tones" | "speech", _gain: number) => {});
  const prepare = vi.fn(async (_phrase: string) => {});
  const audio = vi.fn((_signal: AbortSignal) => ({ prepare, play }));
  const open = vi.fn(async (_stop: () => void, _failed: () => void) => panel);
  const alarm = new WakeAlarm({ audio, open });
  return { alarm, panel, open, audio, play, prepare };
}

it("alternates notes with smooth edges, headroom and a 30 second ramp", () => {
  const samples = alarmTones();
  const beat = RATE * 0.36;
  const peaks = [];
  for (let at = 0; at < samples.length; at += beat) {
    const note = samples.slice(at, at + beat);
    expect(note[0]).toBe(0);
    expect(note.at(-1)).toBe(0);
    expect(Math.max(...note.map(Math.abs))).toBeLessThan(0.85);
    peaks.push(note.filter((s, i) => s > 0 && note[i - 1] <= 0).length);
  }
  expect(peaks).toEqual([192, 256, 192, 256, 192, 256]);
  expect([0, 15000, 30000, 120000].map(alarmGain)).toEqual([0.25, 0.625, 1, 1]);
});

it("deduplicates before backup, speaks only a public reason and repeats at unity until stopped", async () => {
  const { alarm, panel, play, open, audio, prepare } = setup();
  const other = { ...request, requestId: "other" };
  const accepted = vi.fn();
  expect(await Promise.all([request, request, other].map((r) => alarm.ring(r, accepted)))).toEqual(["started", "duplicate", "joined"]);
  expect(accepted).toHaveBeenCalledTimes(2);
  expect(open).toHaveBeenCalledOnce();
  expect(panel.update).toHaveBeenCalledWith([request, other], false);
  expect(prepare.mock.calls).toEqual([["The build passed."]]);
  expect(play.mock.calls.slice(0, 2)).toEqual([["tones", 0.25], ["speech", 0.25]]);
  await vi.advanceTimersByTimeAsync(40000);
  expect(play.mock.calls.at(-1)?.[1]).toBe(1);
  expect(play.mock.calls.filter(([kind]) => kind === "speech").length).toBeGreaterThan(1);
  open.mock.calls[0][0]();
  expect(audio.mock.calls[0][0].aborted).toBe(true);
  expect(panel.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  expect(await alarm.ring(request, accepted)).toBe("duplicate");
  expect(accepted).toHaveBeenCalledTimes(2);
});

it("keeps playing tones during slow synthesis, retries audio errors and cancels in-flight work", async () => {
  const { alarm, play, panel, prepare, audio } = setup();
  prepare.mockImplementationOnce(() => new Promise(() => {}));
  play.mockRejectedValueOnce(new Error("player failed"));
  expect(await alarm.ring({ ...request, spokenReason: undefined })).toMatch(/failed/);
  expect(prepare).toHaveBeenCalledWith("It is time to wake up.");
  expect(panel.update).toHaveBeenLastCalledWith([expect.anything()], true);
  await vi.advanceTimersByTimeAsync(1500);
  expect(panel.update).toHaveBeenLastCalledWith([expect.anything()], false);
  play.mockImplementationOnce(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(180);
  expect(play.mock.calls.map(([kind]) => kind)).toEqual(["tones", "tones", "tones"]);
  alarm.stop();
  expect(audio.mock.calls[0][0].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("falls back to tones on speech failure and cancels speech on stop", async () => {
  const { alarm, play, audio } = setup();
  play.mockResolvedValueOnce().mockRejectedValueOnce(new Error("speech timed out"));
  await alarm.ring(request);
  await vi.advanceTimersByTimeAsync(1000);
  expect(play.mock.calls.filter(([kind]) => kind === "speech")).toHaveLength(1);
  expect(play.mock.calls.at(-1)?.[0]).toBe("tones");
  alarm.stop();
  play.mockResolvedValueOnce().mockImplementationOnce(() => new Promise(() => {}));
  await alarm.ring({ ...request, requestId: "new" });
  expect(play.mock.calls.at(-1)?.[0]).toBe("speech");
  alarm.stop();
  expect(audio.mock.calls[1][0].aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds local tests, refuses overlap and gives a real request priority over a test", async () => {
  const { alarm, audio, open } = setup();
  const first = alarm.test();
  await expect(alarm.test()).rejects.toThrow(/already active/);
  await vi.advanceTimersByTimeAsync(34999);
  expect(audio.mock.calls[0][0].aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  expect(audio.mock.calls[0][0].aborted).toBe(true);
  const second = alarm.test();
  await vi.advanceTimersByTimeAsync(0);
  await alarm.ring(request);
  await second;
  expect(audio.mock.calls[1][0].aborted).toBe(true);
  alarm.stopTest();
  open.mock.calls[1][0]();
  await expect(alarm.test()).rejects.toThrow(/already active/);
  expect(audio.mock.calls[2][0].aborted).toBe(false);
  alarm.stop();
  expect(vi.getTimerCount()).toBe(0);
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

it("renders speech offline and passes both files to a bounded, cancellable player at app gain", async () => {
  const run = vi.fn(async (_file: string, _args: string[], _options: { signal: AbortSignal; timeout: number }) => {});
  const controller = new AbortController();
  const { signal } = controller;
  const audio = macAlarmAudio(signal, run);
  const phrase = "The build passed.";
  let tones: string;
  try {
    await audio.prepare(phrase);
    await audio.play("tones", 1);
    await audio.play("speech", 0.5);
    const speech = run.mock.calls[0][1][1];
    tones = run.mock.calls[1][1][2];
    expect(run.mock.calls).toEqual([
      ["/usr/bin/say", ["-o", speech, phrase], { signal, timeout: 3000 }],
      ["/usr/bin/afplay", ["-v", "1", tones], { signal, timeout: 6000 }],
      ["/usr/bin/afplay", ["-v", "0.5", speech], { signal, timeout: 6000 }],
    ]);
    expect(readFileSync(tones).toString("ascii", 0, 4)).toBe("RIFF");
  } finally {
    controller.abort();
  }
  expect(existsSync(tones)).toBe(false);
});

it("reports the latest playback status when another request joins", async () => {
  const { alarm, play } = setup();
  await alarm.ring(request);
  play.mockRejectedValueOnce(new Error("player failed"));
  await vi.advanceTimersByTimeAsync(180);
  expect(await alarm.ring({ ...request, requestId: "two" })).toMatch(/failed/);
  await vi.advanceTimersByTimeAsync(1500);
  expect(await alarm.ring({ ...request, requestId: "three" })).toBe("joined");
  alarm.stop();
});

it("signals exactly one phone backup over RPC before the Mac finishes playback", async () => {
  const { alarm, play } = setup();
  const client = new WakeClient();
  let receiveMain!: (message: unknown) => void;
  let receiveBackend!: (message: unknown) => void;
  const backend = new Rpc({
    listen: (fn) => { receiveBackend = fn; },
    send: (message) => queueMicrotask(() => receiveMain(structuredClone(message))),
  }, {}, client.event);
  const main = new Rpc({
    listen: (fn) => { receiveMain = fn; },
    send: (message) => queueMicrotask(() => receiveBackend(structuredClone(message))),
  }, { wake: (r: WakeRequest, id: number) => ringOnMac(main, alarm, r, id) });
  const first = vi.fn();
  const retry = vi.fn();
  let finish!: () => void;
  play.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  const result = client.ring(backend, request, first);
  expect(await client.ring(backend, request, retry)).toBe("duplicate");
  expect(first).toHaveBeenCalledOnce();
  expect(retry).not.toHaveBeenCalled();
  finish();
  expect(await result).toBe("started");
  alarm.stop();
});

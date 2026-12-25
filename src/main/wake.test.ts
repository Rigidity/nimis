import { afterEach, expect, it, vi } from "vitest";
import { Rpc } from "@shared/rpc";
import { WakeClient, ringOnMac } from "./wakeRpc";
import { WakeAlarm, type WakeRequest } from "./wake";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { alarmGain, alarmTones, linuxAlarmAudio, macAlarmAudio, RATE } from "./wakeAudio";
import { tempDir } from "../test/helpers";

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

it("says the user is up when they stop an alarm, not for a test or when Nimis stops it", async () => {
  const { alarm, open, audio, panel } = setup();
  const acknowledged = vi.fn();
  const heard = new WakeAlarm({ audio, open, acknowledged });
  const stopLast = () => open.mock.lastCall![0]();
  await heard.ring(request);
  stopLast();
  // The window closing after that is no second time.
  stopLast();
  expect(acknowledged).toHaveBeenCalledOnce();
  void heard.test();
  stopLast();
  await heard.ring({ ...request, requestId: "quit" });
  heard.stop();
  stopLast();
  expect(acknowledged).toHaveBeenCalledOnce();
  expect(panel.close).toHaveBeenCalled();
  await alarm.ring(request);
  expect(stopLast).not.toThrow();
});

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

/** Linux's alarm audio with every command faked: `failing` ones reject as given, and pactl names `sink`. */
function onLinux(speak = async (_phrase: string) => new Uint8Array([1, 2, 3])) {
  const controller = new AbortController();
  const failing = new Map<string, { code?: string; killed?: boolean }>();
  const state = { sink: "alsa_output.speakers" };
  const run = vi.fn(async (file: string, _args: string[], options: { signal: AbortSignal; timeout: number }) => {
    options.signal.throwIfAborted();
    if (failing.has(file)) throw Object.assign(new Error(`${file} failed`), failing.get(file));
    return { stdout: file === "pactl" ? `${state.sink}\n` : "" };
  });
  const audio = linuxAlarmAudio(controller.signal, run, speak);
  /** The players run since the last call, with their arguments. */
  const played = () => {
    const calls = run.mock.calls.filter(([file]) => file !== "pactl").map(([file, args]) => [file, ...args]);
    run.mockClear();
    return calls;
  };
  return { controller, failing, state, run, audio, played };
}

it("plays the tones and the speech on Linux at the same gain as the Mac", async () => {
  const t = onLinux();
  await t.audio.prepare("The build passed.");
  await t.audio.play("speech", 1);
  const [[player, volume, speech]] = t.played() as [string[]];
  expect([player, volume, ...readFileSync(speech!)]).toEqual(["paplay", "--volume=65536", 1, 2, 3]);
  // paplay's volume is the cube root of the gain: half of 65536 is an eighth as loud.
  await t.audio.play("tones", 0.125);
  const tones = t.run.mock.calls[1]![1][1]!;
  const options = { signal: t.controller.signal, killSignal: "SIGKILL", env: expect.objectContaining({ LC_ALL: "C", PATH: process.env.PATH }) };
  expect(t.run.mock.calls).toEqual([
    ["pactl", ["get-default-sink"], { ...options, timeout: 1000 }],
    ["paplay", ["--volume=32768", tones], { ...options, timeout: 6000 }],
  ]);
  expect(readFileSync(tones).toString("ascii", 0, 4)).toBe("RIFF");
  t.controller.abort();
  expect(existsSync(tones)).toBe(false);
});

it("falls back to the next Linux player and fails when none works", async () => {
  const t = onLinux();
  const tones = expect.stringMatching(/tones\.wav$/);
  const missing = { code: "ENOENT" };
  t.failing.set("paplay", missing).set("pactl", missing);
  await t.audio.play("tones", 0.5);
  expect(t.played()).toEqual([["paplay", "--volume=52016", tones], ["pw-play", "--volume=0.5", tones]]);
  t.failing.set("pw-play", missing);
  await t.audio.play("tones", 0.5);
  expect(t.played().at(-1)).toEqual(["aplay", "-q", tones]);
  t.failing.set("aplay", missing);
  await expect(t.audio.play("tones", 0.5)).rejects.toThrow("Nothing could play");
  expect(t.played()).toHaveLength(3);
  // A failure that passes doesn't leave it on aplay, which can't play softly.
  t.failing.clear();
  await t.audio.play("tones", 0.5);
  expect(t.played().map(([file]) => file)).toEqual(["paplay"]);
  t.controller.abort();
});

it("tries a Linux player that hung last from then on", async () => {
  const t = onLinux();
  t.failing.set("paplay", { killed: true });
  await t.audio.play("tones", 0.5);
  expect(t.played().map(([file]) => file)).toEqual(["paplay", "pw-play"]);
  t.failing.clear();
  t.failing.set("pw-play", {});
  await t.audio.play("tones", 0.5);
  expect(t.played().map(([file]) => file)).toEqual(["pw-play", "aplay"]);
  t.controller.abort();
});

it("doesn't take a hung Linux player that exits cleanly when stopped for one that played", async () => {
  const dir = tempDir();
  const log = join(dir, "log");
  const script = (name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  script("pactl", "echo speakers");
  // As paplay does: exit 0 when asked to stop.
  script("paplay", `trap "exit 0" TERM; echo ready >> ${log}; while :; do sleep 0.05; done > /dev/null 2>&1`);
  script("pw-play", `echo "pw-play $1 $LC_ALL" >> ${log}`);
  const controller = new AbortController();
  // The time limit passes once the script is ready, however slow this machine is.
  const audio = linuxAlarmAudio(controller.signal, (file, args, options) => {
    const done = promisify(execFile)(join(dir, file), args, { ...options, timeout: 0 });
    if (file === "paplay") void vi.waitFor(() => readFileSync(log), { timeout: 15_000 }).then(() => done.child.kill(options.killSignal));
    return done;
  }, async () => new Uint8Array());
  try {
    await audio.play("tones", 0.25);
    expect(readFileSync(log, "utf8")).toBe("ready\npw-play --volume=0.25 C\n");
  } finally {
    controller.abort();
  }
});

it("counts a dummy Linux output as no sound", async () => {
  const t = onLinux();
  t.state.sink = "auto_null";
  await expect(t.audio.play("tones", 1)).rejects.toThrow("No sound output");
  expect(t.played()).toEqual([]);
  t.state.sink = "alsa_output.hdmi";
  await t.audio.play("tones", 1);
  expect(t.played()).toHaveLength(1);
  t.controller.abort();
});

it("starts no other Linux player, and keeps no speech, once stopped", async () => {
  let speak!: () => void;
  const t = onLinux(() => new Promise((resolve) => { speak = () => resolve(new Uint8Array(1)); }));
  const prepared = t.audio.prepare("The build passed.");
  t.run.mockImplementation((_file, _args, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  }));
  t.run.mockImplementationOnce(async () => ({ stdout: "speakers" }));
  const playing = t.audio.play("tones", 1);
  await vi.waitFor(() => expect(t.run).toHaveBeenCalledTimes(2));
  t.controller.abort();
  speak();
  await expect(playing).rejects.toThrow();
  await expect(prepared).rejects.toThrow();
  expect(t.played().map(([file]) => file)).toEqual(["paplay"]);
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

import { afterEach, expect, it, vi } from "vitest";
import { pcm16 } from "../shared/pcm";
import { connect } from "./plugin";
import type { Result } from "./conversation";

// Stand in for BLE and the host, retaining the real SDK's event types.
function tone(hz: number) {
  const pcm = new Float32Array(24_000);
  for (let i = 3200; i < 12800; i++) pcm[i] = Math.sin(i * 2 * Math.PI * hz / 16000) * 0.2;
  return pcm16(pcm);
}

async function setup() {
  vi.useFakeTimers();
  let event!: (e: unknown) => void, status!: (s: unknown) => void;
  let screen = "";
  let finish!: (value: Result) => void;
  const ask = vi.fn((_pcm: Float32Array, _stopOnly: boolean, _signal: AbortSignal) => new Promise<Result>(done => { finish = done; }));
  const audioControl = vi.fn(async (_on: boolean, _source?: string) => true);
  const bridge = {
    createStartUpPageContainer: () => 0,
    onEvenHubEvent(fn: typeof event) { event = fn; },
    onDeviceStatusChanged(fn: typeof status) { status = fn; },
    textContainerUpgrade: vi.fn(async () => true),
    audioControl,
  };
  await connect(bridge as never, ask, text => { screen = text; }, { setInterval, addEventListener() {} } as never);
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const tap = async () => {
    await vi.advanceTimersByTimeAsync(400);
    event({ sysEvent: {} });
    await settle();
  };
  const speak = async (hz: number, source = "glasses") => {
    const pcm = tone(hz);
    for (let i = 0; i < pcm.length; i += 1024) event({ audioEvent: { source, audioPcm: pcm.subarray(i, i + 1024) } });
    await settle();
  };
  const listen = async () => {
    await tap();
    await speak(500);
    await speak(1500);
    await speak(500);
    expect(screen).toMatch(/^Listening/);
    expect(ask).not.toHaveBeenCalled();
  };
  return { ask, tap, speak, listen, settle, audioControl, screen: () => screen, status, event, finish: (r: Result) => finish(r) };
}

afterEach(() => vi.useRealTimers());

it("keeps training and waiting local, starts a new clip after wake, shows the reply and stops even during a request", async () => {
  const g = await setup();
  expect(g.screen()).toMatch(/^Off/);
  await g.listen();
  expect(g.audioControl).toHaveBeenCalledWith(true, "glasses");
  await g.speak(2600);
  expect(g.ask).toHaveBeenCalledTimes(1);
  const samples = g.ask.mock.calls[0][0];
  expect(samples.length).toBeLessThan(24_000);
  g.finish({ reply: "A short answer" });
  await g.settle();
  expect(g.screen()).toContain("A short answer");
  await g.speak(2600);
  await g.speak(1500);
  expect(g.ask).toHaveBeenCalledTimes(2);
  expect(g.ask.mock.calls[1][2].aborted).toBe(true);
  g.finish({ reply: "stale" });
  await g.speak(2600);
  expect(g.screen()).toMatch(/^Waiting/);
  expect(g.ask).toHaveBeenCalledTimes(2);
  await g.tap();
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  await g.speak(500);
  expect(g.screen()).toMatch(/^Off/);
  await vi.advanceTimersByTimeAsync(2000);
  await g.tap();
  expect(g.screen()).toContain('Say "Hey Nimis"');
});

it("checks for stop while waiting for an answer and fails closed on errors", async () => {
  const g = await setup();
  await g.listen();
  await g.speak(2600);
  await g.speak(2700);
  expect(g.ask.mock.calls[1][1]).toBe(true);
  g.finish({ stop: true });
  await g.settle();
  expect(g.screen()).toMatch(/^Waiting/);
  await g.speak(500);
  await g.speak(2600);
  g.finish({ error: "Can't reach Nimis" });
  await g.settle();
  expect(g.screen()).toContain("Can't reach Nimis");
  expect(g.screen()).toMatch(/^Waiting/);
});

it("stops a late open, reconnects off, and refuses phone audio or stale frames", async () => {
  const g = await setup();
  let complete!: (ok: boolean) => void;
  g.audioControl.mockReturnValueOnce(new Promise(done => { complete = done; }));
  await g.tap();
  await g.tap();
  complete(true);
  await g.settle();
  expect(g.audioControl.mock.calls.map(c => c[0])).toEqual([true, false, false]);
  await g.listen();
  g.status({ connectType: "disconnected" });
  g.status({ connectType: "connected" });
  await g.settle();
  expect(g.screen()).toMatch(/^Off.*\nReconnected/);
  await g.tap();
  await g.speak(500, "phone");
  expect(g.screen()).toMatch(/^Off/);
  await g.tap();
  await vi.advanceTimersByTimeAsync(6100);
  expect(g.screen()).toMatch(/^Off/);
  expect(g.ask).not.toHaveBeenCalled();
});

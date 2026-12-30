import { afterEach, expect, it, vi } from "vitest";
import { DeviceStatus, evenHubEventFromJson, OsEventTypeList } from "@evenrealities/even_hub_sdk";
import { pcm16 } from "../shared/pcm";
import { connect, openDisplay } from "./plugin";
import { loadPatterns, savePatterns, type Templates } from "./storage";
import type { Result } from "./conversation";

// Stand in for BLE and the host, retaining the real SDK's event types.
function tone(hz: number) {
  const pcm = new Float32Array(24_000);
  for (let i = 3200; i < 12800; i++) pcm[i] = Math.sin(i * 2 * Math.PI * hz / 16000) * 0.2;
  return pcm16(pcm);
}

async function setup(initialDisplay = Promise.resolve(true), templates?: Templates, learned?: (patterns: Templates) => void, initiallyWorn = false) {
  vi.useFakeTimers();
  let event!: (e: unknown) => void, status!: (s: unknown) => void;
  let screen = "";
  const pending: Array<(value: Result) => void> = [];
  const ask = vi.fn((_pcm: Float32Array, _stopOnly: boolean, _signal: AbortSignal) => new Promise<Result>(done => pending.push(done)));
  const finish = (result: Result, index = pending.length - 1) => pending[index](result);
  const audioControl = vi.fn(async (_on: boolean, _source?: string) => true);
  const bridge = {
    getDeviceInfo: async () => initiallyWorn ? { status: { connectType: "connected", isWearing: true } } : null,
    createStartUpPageContainer: () => 0,
    onEvenHubEvent(fn: typeof event) { event = fn; },
    onDeviceStatusChanged(fn: typeof status) { status = fn; },
    textContainerUpgrade: vi.fn(async (_value: { content: string }) => true).mockReturnValueOnce(initialDisplay),
    audioControl,
  };
  const close = await connect(bridge as never, ask, text => { screen = text; }, { setInterval, addEventListener() {} } as never, templates, learned);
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
  return { ask, tap, speak, listen, settle, audioControl, close: close!, display: bridge.textContainerUpgrade, screen: () => screen, status, event, finish };
}

afterEach(() => vi.useRealTimers());

it("wakes and stops locally with templates restored after reopening", async () => {
  let saved = "";
  const storage = {
    async getLocalStorage() { return saved; },
    async setLocalStorage(_key: string, value: string) { saved = value; return true; },
  };
  const first = await setup(undefined, undefined, patterns => void savePatterns(storage, patterns));
  await first.listen();
  await first.close();
  const g = await setup(undefined, await loadPatterns(storage));
  await g.tap();
  await g.speak(2600);
  expect(g.screen()).toContain('Say "Hey Nimis"');
  await g.speak(500);
  expect(g.screen()).toMatch(/^Listening/);
  await g.speak(2600);
  await g.speak(1500);
  expect(g.ask).toHaveBeenCalledTimes(1);
  expect(g.screen()).toContain("Stopped");
});

it.each(["failed", "stalled"])("shows recovery while the first Off prompt is %s", async mode => {
  const g = await setup(mode === "failed" ? Promise.resolve(false) : new Promise<boolean>(() => {}));
  await g.tap();
  expect(g.audioControl).not.toHaveBeenCalled();
  expect(g.screen()).toContain("reconnect glasses");
  await vi.advanceTimersByTimeAsync(5500);
  expect(g.screen()).toContain("Tap temple to start");
  expect(g.audioControl).not.toHaveBeenCalled();
  await g.tap();
  expect(g.screen()).toMatch(/^Waiting/);
});

it("keeps a full emoji on the phone and trims its split preview on the glasses", async () => {
  const g = await setup();
  await g.listen();
  await g.speak(2600);
  const reply = "a".repeat(81) + "🙂 End";
  g.finish({ reply });
  await g.settle();
  expect(g.screen()).toContain(reply);
  expect(g.display.mock.calls.at(-1)![0].content).toContain("a".repeat(81) + "...");
});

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
  expect(g.ask.mock.calls[1][1]).toBe(false);
  g.finish({ reply: "Follow-up answer" });
  await g.settle();
  expect(g.screen()).toContain("Follow-up answer");
  await g.speak(2600);
  await g.speak(1500);
  expect(g.ask).toHaveBeenCalledTimes(3);
  expect(g.ask.mock.calls[2][2].aborted).toBe(true);
  g.finish({ reply: "stale" });
  await g.speak(2600);
  expect(g.screen()).toMatch(/^Waiting/);
  expect(g.ask).toHaveBeenCalledTimes(3);
  await g.tap();
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  await g.speak(500);
  expect(g.screen()).toContain("Checking stop");
  await vi.advanceTimersByTimeAsync(2000);
  expect(g.screen()).toMatch(/^Off/);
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
  await g.settle();
  expect(g.screen()).toContain("Reconnect G2");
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

it("ignores an extra stop tap until the glasses acknowledge the Off prompt", async () => {
  const g = await setup();
  await g.listen();
  let deliver!: (ok: boolean) => void;
  g.display.mockReturnValueOnce(new Promise(done => { deliver = done; }));
  await g.tap();
  await g.tap();
  expect(g.audioControl.mock.calls.map(c => c[0])).toEqual([true, false]);
  deliver(true);
  await g.settle();
  expect(g.display.mock.calls.at(-1)![0].content).toContain("Tap temple to start");
  await g.tap();
  expect(g.screen()).toMatch(/^Waiting/);
});

it.each([18000, 6720, 6080])("protects speech but drops quiet pre-roll at reply byte %i", async split => {
  const g = await setup();
  await g.listen();
  await g.speak(2600);
  let deliver!: (ok: boolean) => void;
  g.display.mockReturnValueOnce(new Promise(done => { deliver = done; }));
  g.finish({ reply: "Unfinished. " + "Long partial reply ".repeat(20) });
  await g.settle();
  const content = g.display.mock.calls.at(-1)![0].content;
  expect(content).toMatch(/^Listening.*\nUnfinished\..*\.\.\.$/);
  const bytes = tone(2300);
  const feed = (audioPcm: Uint8Array) => g.event({ audioEvent: { source: "glasses", audioPcm } });
  feed(bytes.subarray(0, split));
  deliver(true);
  await g.settle();
  feed(bytes.subarray(split));
  // The tone begins at byte 6400, half a frame before the 6720 split.
  expect(g.ask.mock.calls[1][1]).toBe(split > 6400);
  if (split < 6400) return;
  g.finish({ ignored: true });
  await g.settle();
  expect(g.screen()).toContain("Unfinished.");
  expect(g.display.mock.calls.at(-1)![0].content).toBe(content);
});

it.each([true, false])("preserves the answer if a stop check completes first (%s) or last", async first => {
  const g = await setup();
  await g.listen();
  await g.speak(2600);
  await g.speak(2700);
  expect(g.ask.mock.calls[1][1]).toBe(true);
  if (first) g.finish({ ignored: true }, 1);
  g.finish({ reply: "Appointment added" }, 0);
  await g.settle();
  if (!first) g.finish({ ignored: true }, 1);
  await g.settle();
  expect(g.screen()).toContain("Appointment added");
  expect(g.display.mock.calls.at(-1)![0].content).toBe(g.screen());
});

it.each(["case", "removed", "background"])("stops on %s and requires a fresh tap when back", async reason => {
  const g = await setup();
  await g.listen();
  const status = (fields = {}) => g.status(DeviceStatus.fromJson({ connectType: "connected", ...fields }));
  status();
  expect(g.screen()).toMatch(/^Listening/);
  await g.speak(2600);
  if (reason === "case") status({ isInCase: true });
  else if (reason === "background") g.event({ sysEvent: { eventType: OsEventTypeList.FOREGROUND_EXIT_EVENT } });
  else {
    status({ isWearing: true });
    status({ isWearing: false });
  }
  await g.settle();
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  expect(g.ask.mock.calls[0][2].aborted).toBe(true);
  await g.tap();
  expect(g.audioControl).toHaveBeenCalledTimes(2);
  status({ isWearing: true });
  g.event({ sysEvent: { eventType: OsEventTypeList.FOREGROUND_ENTER_EVENT } });
  await g.settle();
  expect(g.screen()).toContain("Tap temple to start");
  await g.tap();
  expect(g.screen()).toMatch(/^Waiting/);
  expect(g.ask).toHaveBeenCalledTimes(1);
});

it("stops if removal is the first event after a worn startup reading", async () => {
  const g = await setup(undefined, undefined, undefined, true);
  await g.listen();
  g.status(DeviceStatus.fromJson({ connectType: "connected", isWearing: false }));
  await g.settle();
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  expect(g.screen()).toContain("Put on G2");
  await g.speak(2600);
  expect(g.ask).not.toHaveBeenCalled();
});

it("allows a fresh tap out of the case on hosts that never report wear", async () => {
  const g = await setup();
  await g.listen();
  g.status(DeviceStatus.fromJson({ connectType: "connected", isInCase: true }));
  await g.settle();
  await g.tap();
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  g.status(DeviceStatus.fromJson({ connectType: "disconnected" }));
  g.status(DeviceStatus.fromJson({ connectType: "connected", isInCase: false }));
  await g.settle();
  expect(g.screen()).toContain("Tap temple to start");
  await g.tap();
  expect(g.screen()).toMatch(/^Waiting/);
});

it("handles foreground changes delivered through the captured text container", async () => {
  const g = await setup();
  const text = (eventType?: OsEventTypeList) =>
    g.event(evenHubEventFromJson({ type: "textEvent", jsonData: { containerID: 1, eventType } }));
  text();
  expect(g.audioControl).not.toHaveBeenCalled();
  await g.listen();
  await g.speak(2600);
  text(OsEventTypeList.FOREGROUND_EXIT_EVENT);
  expect(g.ask.mock.calls[0][2].aborted).toBe(true);
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  await g.speak(2600);
  expect(g.ask).toHaveBeenCalledTimes(1);
  await g.tap();
  expect(g.audioControl).toHaveBeenCalledTimes(2);
  text(OsEventTypeList.FOREGROUND_ENTER_EVENT);
  await g.settle();
  expect(g.screen()).toContain("Tap temple to start");
  await g.tap();
  expect(g.screen()).toMatch(/^Waiting/);
});

it("offers recovery on disconnect and avoids a dead tap prompt after closing", async () => {
  const g = await setup();
  await g.tap();
  g.audioControl.mockRejectedValueOnce(new Error("offline"));
  g.status({ connectType: "disconnected" });
  await g.settle();
  expect(g.screen()).toContain("Reconnect G2 or exit");
  g.status({ connectType: "connected" });
  await g.settle();
  expect(g.screen()).toContain("Tap temple to start");
  expect(await g.close()).toBe(true);
  expect(g.screen()).toBe("Off  /  Check phone");
});

it("keeps teaching available on a steady baseline below the speech threshold", async () => {
  const g = await setup();
  await g.tap();
  // Above the old continuous-noise gate, below the initial speech threshold of 0.0175.
  const audioPcm = pcm16(new Float32Array(320).fill(0.016));
  for (let i = 0; i < 160; i++) g.event({ audioEvent: { source: "glasses", audioPcm } });
  await g.settle();
  expect(g.screen()).toContain("Teach 1/2");
  expect(g.ask).not.toHaveBeenCalled();
});

it("refuses noisy teaching and waits for the second instruction to reach the glasses", async () => {
  const g = await setup();
  await g.tap();
  const feed = (bytes: Uint8Array) => g.event({ audioEvent: { source: "glasses", audioPcm: bytes } });
  feed(pcm16(new Float32Array(51_200).fill(0.1)));
  await g.settle();
  expect(g.screen()).toContain("No clear pause");
  for (let i = 0; i < 40; i++) feed(pcm16(new Float32Array(320).fill(0.1)));
  await g.settle();
  expect(g.screen()).toContain("Wait for Ready");
  for (let i = 0; i < 30; i++) feed(new Uint8Array(640));
  await g.settle();
  expect(g.screen()).toContain("Teach 1/2");
  expect(g.screen()).toContain("Ready.");
  let acknowledge!: (ok: boolean) => void;
  g.display.mockReturnValueOnce(new Promise(done => { acknowledge = done; }));
  await g.speak(500);
  await g.speak(1500);
  expect(g.screen()).toContain("Wait for G2 display");
  acknowledge(true);
  await g.settle();
  expect(g.screen()).toContain("Teach 2/2");
  await g.speak(1500);
  expect(g.screen()).toContain('Say "Hey Nimis"');
  expect(g.ask).not.toHaveBeenCalled();
});

it("keeps an onset in the question packet stop-only even with an immediate reply", async () => {
  const g = await setup();
  await g.listen();
  g.ask.mockResolvedValueOnce({ reply: "Done" });
  const bytes = new Uint8Array([...tone(2600).subarray(0, 41600), ...tone(3900).subarray(6400)]);
  for (let i = 0; i < bytes.length; i += 1024) {
    g.event({ audioEvent: { source: "glasses", audioPcm: bytes.subarray(i, i + 1024) } });
    await g.settle();
  }
  expect(g.ask.mock.calls.map(call => call[1])).toEqual([false, true]);
  g.finish({ ignored: true });
  await g.settle();
  expect(g.screen()).toContain("Done");
  await g.speak(2600);
  expect(g.ask.mock.calls[2][1]).toBe(false);
});

it("keeps an onset in the wake packet local even with immediate display delivery", async () => {
  const g = await setup();
  await g.tap();
  await g.speak(500);
  await g.speak(1500);
  // 800 ms through the last wake tone plus 500 ms silence. The packet
  // finishing the wake also contains 192 samples of the next phrase.
  const bytes = new Uint8Array([...tone(500).subarray(0, 41600), ...tone(2600).subarray(6400)]);
  for (let i = 0; i < bytes.length; i += 1024) {
    g.event({ audioEvent: { source: "glasses", audioPcm: bytes.subarray(i, i + 1024) } });
    await g.settle();
  }
  expect(g.ask).not.toHaveBeenCalled();
  expect(g.screen()).toContain("Too early");
});

it.each([1500, 2600])("keeps speech crossing the first Listening prompt local (%i Hz)", async hz => {
  const g = await setup();
  await g.tap();
  await g.speak(500);
  await g.speak(1500);
  let deliver!: (ok: boolean) => void;
  g.display.mockReturnValueOnce(new Promise(done => { deliver = done; }));
  await g.speak(500);
  expect(g.screen()).toContain("Wait for G2 display");
  expect(g.screen()).not.toContain("Ask, then pause");
  const bytes = tone(hz);
  const feed = (audioPcm: Uint8Array) => g.event({ audioEvent: { source: "glasses", audioPcm } });
  feed(bytes.subarray(0, 17000));
  deliver(true);
  await g.settle();
  expect(g.screen()).toContain("Ask, then pause");
  feed(bytes.subarray(17000));
  await g.settle();
  expect(g.ask).not.toHaveBeenCalled();
  expect(g.screen()).toContain(hz === 1500 ? "Stopped" : "Too early");
  await g.speak(500);
  await g.speak(2600);
  expect(g.ask.mock.calls[0][1]).toBe(false);
});

it("ignores unknown system events, deduplicates taps, and bounds a stuck shutdown on Forget", async () => {
  const g = await setup();
  for (const jsonData of [{ eventType: 99 }, { event_type: 99 }, { EventType: 99 }, { eventType: null }]) {
    g.event(evenHubEventFromJson({ type: "sysEvent", jsonData }));
  }
  expect(g.audioControl).not.toHaveBeenCalled();
  g.event({ textEvent: { containerID: 1, eventType: 0 } });
  g.event({ sysEvent: { eventType: 0 } });
  await g.settle();
  expect(g.audioControl).toHaveBeenCalledTimes(1);
  g.audioControl.mockReturnValueOnce(new Promise(() => {}));
  const closing = g.close();
  await vi.advanceTimersByTimeAsync(5100);
  expect(await closing).toBe(false);
  expect(g.screen()).toContain("Exit plugin");
  await g.tap();
  expect(g.audioControl).toHaveBeenCalledTimes(2);
});

it("warns about sustained glasses audio after stop and lets the wearer retry", async () => {
  const g = await setup();
  await g.listen();
  await g.tap();
  const audioPcm = new Uint8Array(640);
  for (let i = 0; i < 100; i++) {
    await vi.advanceTimersByTimeAsync(20);
    g.event({ audioEvent: { source: "glasses", audioPcm } });
  }
  expect(g.screen()).toContain("Audio after stop");
  expect(g.ask).not.toHaveBeenCalled();
  await g.tap();
  expect(g.audioControl).toHaveBeenLastCalledWith(false);
  expect(g.screen()).toMatch(/^Off/);
});

it.each(["update", "rebuild", "failure"])("recovers a retained page with one startup attempt (%s)", async mode => {
  vi.useFakeTimers();
  const bridge = {
    createStartUpPageContainer: vi.fn(async () => 1 as const),
    textContainerUpgrade: vi.fn(async () => mode === "update"),
    rebuildPageContainer: vi.fn(async () => mode === "rebuild"),
  };
  const display = openDisplay(bridge);
  const check = mode === "failure" ? expect(display).rejects.toThrow("Display unavailable") : expect(display).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  await check;
  expect(bridge.createStartUpPageContainer).toHaveBeenCalledTimes(1);
  expect(bridge.rebuildPageContainer).toHaveBeenCalledTimes(mode === "update" ? 0 : 1);
});

it.each([[0.021, 0.001], [0.14, 0.011], [0.22, 0.028]])("learns with low gain or steady noise (%f, %f) without uploading", async (gain, noise) => {
  const g = await setup();
  await g.tap();
  async function say(hz: number) {
    const pcm = Float32Array.from({ length: 36000 }, (_, i) =>
      noise * Math.sin(2 * Math.PI * 180 * i / 16000) +
      (i > 11200 && i < 22080 ? gain * Math.sin(2 * Math.PI * hz * i / 16000) : 0));
    const bytes = pcm16(pcm);
    for (let i = 0; i < bytes.length; i += 1024) g.event({ audioEvent: { source: "glasses", audioPcm: bytes.subarray(i, i + 1024) } });
    await g.settle();
  }
  if (noise === 0.028) {
    // This starts above the initial speech threshold. Keep the same fan
    // running through recovery, both lessons, wake and stop.
    const audioPcm = pcm16(Float32Array.from({ length: 1600 }, (_, i) => noise * Math.sin(2 * Math.PI * 180 * i / 16000)));
    for (let i = 0; i < 80; i++) {
      g.event({ audioEvent: { source: "glasses", audioPcm } });
      await g.settle();
      if (i === 30) expect(g.screen()).toContain("No clear pause");
    }
    expect(g.screen()).toContain("Ready.");
  }
  await say(500);
  expect(g.screen()).toContain("Teach 2/2");
  await say(1500);
  await say(500);
  expect(g.screen()).toMatch(/^Listening/);
  await say(1500);
  expect(g.screen()).toContain("Stopped");
  expect(g.ask).not.toHaveBeenCalled();
});

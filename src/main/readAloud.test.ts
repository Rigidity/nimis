import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ReadAloudState } from "@shared/types";
import { FakeReadAloud } from "../sandbox/fakeReadAloud";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices } from "./api";
import { KokoroReadAloud, MAX_SPEAK_CHARS, MODEL_NAME, readingPage, SUPERSEDED, type Tts } from "./readAloud";
import { removePartialDownloads } from "./speech";

// The model's archive comes from a local server: a real .tar.bz2 holding the folder the real one
// does, with stand-in files. Loading it is a stand-in too: sherpa-onnx itself isn't run in tests.
let server: Server;
let baseUrl: string;
let requests: string[] = [];
beforeAll(async () => {
  const src = tempDir();
  mkdirSync(join(src, MODEL_NAME));
  for (const file of ["model.onnx", "voices.bin", "tokens.txt"]) writeFileSync(join(src, MODEL_NAME, file), file);
  const archive = join(tempDir(), "model.tar.bz2");
  execFileSync("tar", ["-cjf", archive, "-C", src, MODEL_NAME]);
  const good = readFileSync(archive);
  server = createServer(async (req, res) => {
    requests.push(req.url!);
    if (req.url === "/good.tar.bz2") return res.writeHead(200, { "content-length": String(good.length) }).end(good);
    // The same archive in pieces over about half a second, like a slow connection.
    if (req.url === "/slow.tar.bz2") {
      res.writeHead(200, { "content-length": String(good.length) });
      const step = Math.ceil(good.length / 10);
      for (let i = 0; i < good.length; i += step) {
        res.write(good.subarray(i, i + step));
        await new Promise((r) => setTimeout(r, 50));
      }
      return res.end();
    }
    if (req.url === "/garbage.tar.bz2") return res.writeHead(200).end("not an archive");
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

/**
 * A model that "speaks" each text as one sample per character, after `delayMs` (or, for a text
 * `gates` has, once the test opens that gate), and records what it was asked and how many texts it
 * was speaking at once at most.
 */
function fakeModel(delayMs = 0, gates = new Map<string, Promise<void>>()) {
  const spoken: { text: string; sid: number; cancelled: boolean }[] = [];
  let loads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const loadModel = async (dir: string): Promise<Tts> => {
    loads++;
    expect(existsSync(join(dir, "model.onnx"))).toBe(true);
    return {
      sampleRate: 24_000,
      async generate(text, sid, keepGoing) {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await (gates.get(text) ?? new Promise((r) => setTimeout(r, delayMs)));
        inFlight--;
        spoken.push({ text, sid, cancelled: !keepGoing() });
        return new Float32Array(text.length).fill(0.5);
      },
    };
  };
  return { spoken, loadModel, loads: () => loads, maxInFlight: () => maxInFlight };
}

/** A promise the test resolves when it likes. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

function makeEngine(options: { url?: string; delayMs?: number; idleMs?: number; modelsDir?: string; gates?: Map<string, Promise<void>> } = {}) {
  const states: ReadAloudState[] = [];
  const model = fakeModel(options.delayMs, options.gates);
  const modelsDir = options.modelsDir ?? tempDir();
  const engine = new KokoroReadAloud({
    modelsDir,
    emit: (s) => states.push(s),
    modelUrl: `${baseUrl}/${options.url ?? "good.tar.bz2"}`,
    loadModel: model.loadModel,
    idleMs: options.idleMs,
  });
  return { engine, states, modelsDir, ...model };
}

describe("KokoroReadAloud", () => {
  it("downloads and unpacks the model the first time, then speaks a WAV file at the model's rate", async () => {
    requests = [];
    const { engine, states, modelsDir, spoken } = makeEngine();
    expect(engine.installed()).toBe(false);
    const wav = await engine.speak("Hello.", "bm_george", "r1");
    expect(engine.installed()).toBe(true);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(24_000);
    expect(wav.readUInt32LE(40)).toBe("Hello.".length * 2);
    expect(spoken).toEqual([{ text: "Hello.", sid: 26, cancelled: false }]);
    expect(states.map((s) => s.status)).toContain("downloading");
    expect(states.at(-1)).toEqual({ status: "ready" });
    // Unpacked into its own folder; the archive and the unpacking folder are gone.
    expect(readdirSync(modelsDir).sort()).toEqual([MODEL_NAME]);
    expect(requests).toEqual(["/good.tar.bz2"]);
    engine.close();
  });

  it("uses the model already there without downloading it again", async () => {
    const modelsDir = tempDir();
    const first = makeEngine({ modelsDir });
    await first.engine.speak("One.", "af_heart", "r1");
    first.engine.close();
    requests = [];
    const second = makeEngine({ modelsDir, url: "missing.tar.bz2" });
    await second.engine.speak("Two.", "af_heart", "r1");
    expect(requests).toEqual([]);
    expect(second.states.map((s) => s.status)).not.toContain("downloading");
    second.engine.close();
  });

  it("speaks one text at a time, in order", async () => {
    // The first takes longest: run at once, the others would finish first.
    const slow = gate();
    const { engine, spoken, maxInFlight } = makeEngine({ delayMs: 5, gates: new Map([["A.", slow.promise]]) });
    const results = Promise.all(["A.", "Bb.", "Ccc."].map((t) => engine.speak(t, "af_heart", "p/r1")));
    await new Promise((r) => setTimeout(r, 50));
    expect(spoken).toEqual([]);
    slow.open();
    expect((await results).map((w) => w.readUInt32LE(40) / 2)).toEqual([2, 3, 4]);
    expect(spoken.map((s) => s.text)).toEqual(["A.", "Bb.", "Ccc."]);
    expect(maxInFlight()).toBe(1);
    engine.close();
  });

  it("drops what's left of a page's reading when the page starts another", async () => {
    const speaking = gate();
    const { engine, spoken } = makeEngine({ gates: new Map([["Old one.", speaking.promise]]) });
    await engine.speak("Warm up.", "af_heart", "page/r0");
    // Caught as they're made: the waiting one is turned down before anything awaits it.
    const old = [engine.speak("Old one.", "af_heart", "page/r1"), engine.speak("Old two.", "af_heart", "page/r1")].map((p) => p.then(() => null, (err: Error) => err.message));
    await waitFor(() => engine["running"]?.text === "Old one.", "the first to be spoken");
    const fresh = engine.speak("New.", "af_heart", "page/r2");
    speaking.open();
    expect(await Promise.all(old)).toEqual([SUPERSEDED, SUPERSEDED]);
    expect((await fresh).readUInt32LE(40)).toBe("New.".length * 2);
    // The one being spoken was told to stop; the one waiting never started.
    expect(spoken.slice(1)).toEqual([
      { text: "Old one.", sid: 3, cancelled: true },
      { text: "New.", sid: 3, cancelled: false },
    ]);
    engine.close();
  });

  it("leaves another page's reading alone: two devices reading at once both finish", async () => {
    const speaking = gate();
    const { engine, spoken } = makeEngine({ gates: new Map([["Phone one.", speaking.promise]]) });
    const phone = [engine.speak("Phone one.", "af_heart", "phone/r1"), engine.speak("Phone two.", "af_heart", "phone/r1")];
    await waitFor(() => engine["running"]?.text === "Phone one.", "the phone's first to be spoken");
    const mac = engine.speak("Mac one.", "af_heart", "mac/r7");
    speaking.open();
    await Promise.all([...phone, mac]);
    expect(spoken.map((s) => [s.text, s.cancelled])).toEqual([
      ["Phone one.", false],
      ["Phone two.", false],
      ["Mac one.", false],
    ]);
    expect(readingPage("phone/t:3:1")).toBe("phone");
    engine.close();
  });

  it("isn't unloaded for being idle while the model downloads", async () => {
    requests = [];
    const { engine, states } = makeEngine({ url: "slow.tar.bz2", idleMs: 30 });
    await engine.speak("Hi.", "af_heart", "p/r1");
    expect(requests).toEqual(["/slow.tar.bz2"]);
    expect(states.slice(0, states.findIndex((s) => s.status === "ready")).filter((s) => s.status === "idle")).toEqual([]);
    engine.close();
  });

  it("isn't unloaded for being idle while getting ready ahead of time, with nothing to speak yet", async () => {
    requests = [];
    const { engine, states } = makeEngine({ url: "slow.tar.bz2", idleMs: 30 });
    engine.prepare();
    // Unused once it's ready, it may well be unloaded again before this looks: only before counts.
    await waitFor(() => states.some((s) => s.status === "ready"), "the model to be ready");
    expect(requests).toEqual(["/slow.tar.bz2"]);
    expect(states.slice(0, states.findIndex((s) => s.status === "ready")).filter((s) => s.status === "idle")).toEqual([]);
    engine.close();
  });

  it("keeps its download apart from voice input's, which clears its own cut-short ones", async () => {
    const models = tempDir();
    const { engine } = makeEngine({ url: "slow.tar.bz2", modelsDir: join(models, "read-aloud") });
    const spoken = engine.speak("Hi.", "af_heart", "p/r1");
    await waitFor(() => existsSync(join(models, "read-aloud", `${MODEL_NAME}.tar.bz2.part`)), "the download to start");
    // What voice input does each time it loads its model.
    removePartialDownloads(models);
    expect((await spoken).toString("ascii", 0, 4)).toBe("RIFF");
    engine.close();
  });

  it("refuses a voice it doesn't offer, and text that's too long", async () => {
    const { engine } = makeEngine();
    await expect(engine.speak("Hi.", "nobody" as never, "r1")).rejects.toThrow(/isn't one of the voices/);
    await expect(engine.speak("x".repeat(MAX_SPEAK_CHARS + 1), "af_heart", "r1")).rejects.toThrow(/at most/);
    engine.close();
  });

  it("reports a model that can't be downloaded or unpacked, and tries again next time", async () => {
    const missing = makeEngine({ url: "missing.tar.bz2" });
    await expect(missing.engine.speak("Hi.", "af_heart", "r1")).rejects.toThrow(/couldn't be downloaded.*404/);
    expect(missing.states.at(-1)).toMatchObject({ status: "failed" });
    expect(readdirSync(missing.modelsDir)).toEqual([]);
    missing.engine.close();

    const garbage = makeEngine({ url: "garbage.tar.bz2" });
    await expect(garbage.engine.speak("Hi.", "af_heart", "r1")).rejects.toThrow(/couldn't be unpacked/);
    // Neither the bad archive nor a half-unpacked model is kept.
    expect(readdirSync(garbage.modelsDir)).toEqual([]);
    requests = [];
    await expect(garbage.engine.speak("Hi.", "af_heart", "r1")).rejects.toThrow(/couldn't be unpacked/);
    expect(requests).toEqual(["/garbage.tar.bz2"]);
    garbage.engine.close();
  });

  it("unloads the model after a while unused, and loads it again when it's next needed", async () => {
    const { engine, states, loads } = makeEngine({ idleMs: 50 });
    await engine.speak("Hi.", "af_heart", "r1");
    await waitFor(() => states.at(-1)?.status === "idle", "the model to be unloaded");
    await engine.speak("Again.", "af_heart", "r1");
    expect(loads()).toBe(2);
    engine.close();
  });

  it("shares one silent prewarm across pages, then idles after the last renewal", async () => {
    const { engine, modelsDir, loads, spoken } = makeEngine({ idleMs: 100 });
    mkdirSync(join(modelsDir, MODEL_NAME));
    writeFileSync(join(modelsDir, MODEL_NAME, "model.onnx"), "");
    vi.useFakeTimers();
    try {
      engine.prepare();
      engine.prepare();
      await vi.advanceTimersByTimeAsync(80);
      expect(engine.state().status).toBe("ready");
      engine.prepare();
      await vi.advanceTimersByTimeAsync(80);
      expect(engine.state().status).toBe("ready");
      expect(loads()).toBe(1);
      expect(spoken).toEqual([]);
      await vi.advanceTimersByTimeAsync(20);
      expect(engine.state().status).toBe("idle");
    } finally {
      engine.close();
      vi.useRealTimers();
    }
  });

  it("can restart a download immediately after a global disable without racing the old partial file", async () => {
    const { engine, modelsDir, states, loads } = makeEngine({ url: "slow.tar.bz2" });
    engine.prepare();
    await waitFor(() => existsSync(join(modelsDir, MODEL_NAME + ".tar.bz2.part")), "the first partial file");
    engine.reset();
    engine.prepare();
    await engine.speak("Hi.", "af_heart", "p/r");
    expect(loads()).toBe(1);
    expect(states.some((s) => s.status === "failed")).toBe(false);
    expect(readdirSync(modelsDir)).toEqual([MODEL_NAME]);
    engine.close();
  });

  it("waits for an abandoned load on re-enable and ignores late completions after shutdown", async () => {
    const modelsDir = tempDir();
    mkdirSync(join(modelsDir, MODEL_NAME));
    let loading = gate();
    const loadModel = vi.fn(async () => {
      await loading.promise;
      return { sampleRate: 24000, generate: async () => new Float32Array(1) };
    });
    const states: ReadAloudState[] = [];
    const engine = new KokoroReadAloud({ modelsDir, loadModel, emit: (s) => states.push(s) });
    engine.prepare();
    engine.reset();
    engine.prepare();
    await Promise.resolve();
    expect(loadModel).toHaveBeenCalledTimes(1);
    loading.open();
    await engine.speak("Hi.", "af_heart", "p/r");
    expect(loadModel).toHaveBeenCalledTimes(2);
    expect(states.filter((s) => s.status === "ready")).toHaveLength(1);
    engine.reset();
    loading = gate();
    engine.prepare();
    await waitFor(() => loadModel.mock.calls.length === 3, "a new load");
    engine.close();
    engine.prepare();
    loading.open();
    await new Promise((resolve) => setImmediate(resolve));
    expect(states.filter((s) => s.status === "ready")).toHaveLength(1);
    expect(engine.state().status).toBe("idle");
    expect(loadModel).toHaveBeenCalledTimes(3);
  });

  it("waits for cancelled generation before prewarming again and drops queued work from every page", async () => {
    const generating = gate();
    const { engine, loads, spoken } = makeEngine({ gates: new Map([["Prefetch.", generating.promise]]) });
    const old = engine.speak("Prefetch.", "af_heart", "phone/next");
    await waitFor(() => engine.state().status === "ready", "generation to start");
    const queued = engine.speak("Queued.", "af_heart", "desktop/current");
    engine.reset();
    engine.prepare();
    engine.prepare();
    await expect(queued).rejects.toThrow(/stopped/);
    expect(loads()).toBe(1);
    generating.open();
    await expect(old).rejects.toThrow(SUPERSEDED);
    await waitFor(() => engine.state().status === "ready", "prewarm after cancellation");
    expect(loads()).toBe(2);
    expect(spoken).toEqual([{ text: "Prefetch.", sid: 3, cancelled: true }]);
    engine.close();
  });

  it("refuses to speak once closed", async () => {
    const { engine } = makeEngine();
    engine.close();
    await expect(engine.speak("Hi.", "af_heart", "r1")).rejects.toThrow(/stopped/);
  });
});

describe("Read aloud through the API", () => {
  async function setup(readAloud = true, fail = false) {
    const t = await makeProject();
    const states: ReadAloudState[] = [];
    const host: HostServices = {
      pickDirectory: async () => null,
      openPath: async () => {},
      launch: async () => {},
      speech: new FakeSpeech(() => {}),
      ...(readAloud ? { readAloud: new FakeReadAloud((s) => states.push(s), { download: 0, speak: 0 }, fail) } : {}),
    };
    return { ...t, states, handlers: createHandlers(t.backend, host) };
  }

  it("speaks a WAV file as base64, and reports the model's state", async () => {
    const { backend, handlers, states } = await setup();
    expect(backend.getSettings().readAloud).toBe(true);
    const wav = Buffer.from((await handlers.readAloud("Hello there.", "af_heart", "r1")) as string, "base64");
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(states.at(-1)).toEqual({ status: "ready" });
    expect(await handlers.readAloudState()).toEqual({ status: "ready" });
  });

  it("broadcasts the global switch and releases a prewarmed model until re-enabled", async () => {
    const { handlers, events, states } = await setup();
    await handlers.prepareReadAloud();
    await waitFor(() => states.at(-1)?.status === "ready", "preparation");
    await handlers.updateSettings({ readAloud: false });
    expect(await handlers.readAloudState()).toEqual({ status: "idle" });
    await expect(handlers.prepareReadAloud(true)).rejects.toThrow(/off in Settings/);
    await handlers.updateSettings({ readAloud: true });
    expect(events.filter((e) => e.type === "read-aloud-enabled")).toEqual([
      { type: "read-aloud-enabled", enabled: false },
      { type: "read-aloud-enabled", enabled: true },
    ]);
    expect(states.at(-1)?.status).toBe("idle");
    await handlers.prepareReadAloud(true);
    await waitFor(() => states.at(-1)?.status === "ready", "preparation after re-enable");
  });

  it("doesn't repeat a failed download on background renewals", async () => {
    const { handlers, states } = await setup(true, true);
    await handlers.prepareReadAloud();
    await waitFor(() => states.at(-1)?.status === "failed", "failed download");
    const count = states.length;
    await handlers.prepareReadAloud(true);
    expect(states).toHaveLength(count);
    await handlers.prepareReadAloud();
    expect(states.at(-1)?.status).toBe("downloading");
    await waitFor(() => states.at(-1)?.status === "failed", "explicit retry");
  });

  it("refuses while Read aloud is off in Settings, or where there's no engine", async () => {
    const { backend, handlers } = await setup();
    await backend.updateSettings({ readAloud: false });
    await expect(handlers.prepareReadAloud()).rejects.toThrow(/off in Settings/);
    await expect(handlers.readAloud("Hi.", "af_heart", "r1")).rejects.toThrow(/off in Settings/);
    const none = await setup(false);
    await expect(none.handlers.readAloud("Hi.", "af_heart", "r1")).rejects.toThrow(/isn't available/);
    expect(await none.handlers.readAloudState()).toEqual({ status: "idle" });
  });
});

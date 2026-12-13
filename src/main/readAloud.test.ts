import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReadAloudState } from "@shared/types";
import { FakeReadAloud } from "../sandbox/fakeReadAloud";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { makeProject, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices } from "./api";
import { KokoroReadAloud, MAX_SPEAK_CHARS, MODEL_NAME, SUPERSEDED, type Tts } from "./readAloud";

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
  server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === "/good.tar.bz2") return res.writeHead(200, { "content-length": String(good.length) }).end(good);
    if (req.url === "/garbage.tar.bz2") return res.writeHead(200).end("not an archive");
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

/** A model that "speaks" each text as one sample per character, after `delayMs`, and records what it was asked. */
function fakeModel(delayMs = 0) {
  const spoken: { text: string; sid: number; cancelled: boolean }[] = [];
  let loads = 0;
  const loadModel = async (dir: string): Promise<Tts> => {
    loads++;
    expect(existsSync(join(dir, "model.onnx"))).toBe(true);
    return {
      sampleRate: 24_000,
      async generate(text, sid, keepGoing) {
        await new Promise((r) => setTimeout(r, delayMs));
        spoken.push({ text, sid, cancelled: !keepGoing() });
        return new Float32Array(text.length).fill(0.5);
      },
    };
  };
  return { spoken, loadModel, loads: () => loads };
}

function makeEngine(options: { url?: string; delayMs?: number; idleMs?: number; modelsDir?: string } = {}) {
  const states: ReadAloudState[] = [];
  const model = fakeModel(options.delayMs);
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
    const wav = await engine.speak("Hello.", "bm_george", "r1");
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
    const { engine, spoken } = makeEngine({ delayMs: 20 });
    const results = await Promise.all(["A.", "Bb.", "Ccc."].map((t) => engine.speak(t, "af_heart", "r1")));
    expect(spoken.map((s) => s.text)).toEqual(["A.", "Bb.", "Ccc."]);
    expect(results.map((w) => w.readUInt32LE(40) / 2)).toEqual([2, 3, 4]);
    engine.close();
  });

  it("drops what's left of a reading when another one starts", async () => {
    const { engine, spoken } = makeEngine({ delayMs: 30 });
    await engine.speak("Warm up.", "af_heart", "r0");
    // Caught as they're made: the waiting one is turned down before anything awaits it.
    const old = [engine.speak("Old one.", "af_heart", "r1"), engine.speak("Old two.", "af_heart", "r1")].map((p) => p.then(() => null, (err: Error) => err.message));
    await new Promise((r) => setTimeout(r, 5)); // "Old one." is being spoken.
    const fresh = engine.speak("New.", "af_heart", "r2");
    expect(await Promise.all(old)).toEqual([SUPERSEDED, SUPERSEDED]);
    expect((await fresh).readUInt32LE(40)).toBe("New.".length * 2);
    // The one being spoken was told to stop; the one waiting never started.
    expect(spoken.slice(1)).toEqual([
      { text: "Old one.", sid: 3, cancelled: true },
      { text: "New.", sid: 3, cancelled: false },
    ]);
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

  it("refuses to speak once closed", async () => {
    const { engine } = makeEngine();
    engine.close();
    await expect(engine.speak("Hi.", "af_heart", "r1")).rejects.toThrow(/stopped/);
  });
});

describe("Read aloud through the API", () => {
  async function setup(readAloud = true) {
    const t = await makeProject();
    const states: ReadAloudState[] = [];
    const host: HostServices = {
      pickDirectory: async () => null,
      openPath: async () => {},
      launch: async () => {},
      speech: new FakeSpeech(() => {}),
      ...(readAloud ? { readAloud: new FakeReadAloud((s) => states.push(s), { download: 0, speak: 0 }) } : {}),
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

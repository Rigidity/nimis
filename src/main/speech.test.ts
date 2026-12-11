import { createServer, type Server } from "node:http";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SpeechState, VoiceModel } from "@shared/types";
import { encodePcm16 } from "@shared/pcm";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { makeBackend, makeProject, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices, speechPrompt } from "./api";
import { download, INSTALL_HINT, removePartialDownloads, wavFile, WhisperCppSpeech } from "./speech";

// whisper-server is a stand-in that takes the same arguments and answers the same requests (see
// fakeWhisperServer.mjs), and models come from a local server rather than Hugging Face.
const fakeServer = fileURLToPath(new URL("../test/fakeWhisperServer.mjs", import.meta.url));

/** A `whisper-server` to run, behaving as `mode` says (see fakeWhisperServer.mjs). */
function serverScript(mode: "ok" | "slow" | "crash" | "broken"): string {
  const file = join(tempDir(), "whisper-server");
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${fakeServer}" --mode ${mode} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}

/** Serves each model file as its name and some padding, 100 bytes in all, in a few pieces. Anything else is a 404. */
let models: Server;
let modelsUrl: string;
let requests: string[] = [];
beforeAll(async () => {
  models = createServer(async (req, res) => {
    requests.push(req.url!);
    const name = req.url!.slice(1);
    if (!name.startsWith("ggml-")) return res.writeHead(404).end();
    const body = `${name}\n`.padEnd(100, "x");
    res.writeHead(200, { "content-length": String(body.length) });
    for (let i = 0; i < body.length; i += 40) {
      res.write(body.slice(i, i + 40));
      await new Promise((r) => setTimeout(r, 5));
    }
    res.end();
  });
  await new Promise<void>((r) => models.listen(0, "127.0.0.1", r));
  modelsUrl = `http://127.0.0.1:${(models.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => models.close(() => r())));

function makeSpeech(mode: Parameters<typeof serverScript>[0] = "ok", options: { idleMs?: number; url?: string; modelsDir?: string } = {}) {
  const states: SpeechState[] = [];
  const server = serverScript(mode);
  const modelsDir = options.modelsDir ?? tempDir();
  const speech = new WhisperCppSpeech({ modelsDir, emit: (s) => states.push(s), findServer: () => server, modelsUrl: options.url ?? modelsUrl, idleMs: options.idleMs });
  return { speech, states, modelsDir };
}

const samples = (n: number) => new Float32Array(n);

describe("WhisperCppSpeech", () => {
  it("downloads the model, reports its progress, starts the server and transcribes with the prompt", async () => {
    const { speech, states, modelsDir } = makeSpeech();
    try {
      speech.prepare("base.en");
      await waitFor(() => speech.state().status === "ready", "the model to be ready");
      expect(states[0]).toEqual({ status: "loading", model: "base.en" });
      expect(states.filter((s) => s.status === "downloading").at(-1)).toEqual({ status: "downloading", model: "base.en", loaded: 100, total: 100 });
      expect(states.slice(-2)).toEqual([
        { status: "loading", model: "base.en" },
        { status: "ready", model: "base.en" },
      ]);
      expect(readdirSync(modelsDir).sort()).toEqual(["ggml-base.en.bin", "whisper-server.pid"]);
      expect(await speech.transcribe("base.en", samples(1600), "nimis, SQLite")).toBe('ggml-base.en.bin (en) heard 1600 samples, prompted with "nimis, SQLite"');
    } finally {
      speech.close();
    }
    expect(existsSync(join(modelsDir, "whisper-server.pid"))).toBe(false);
  });

  it("uses a model already downloaded, and runs turbo-any with the language detected", async () => {
    const modelsDir = tempDir();
    writeFileSync(join(modelsDir, "ggml-large-v3-turbo-q5_0.bin"), "cached turbo\n");
    const { speech, states } = makeSpeech("ok", { modelsDir });
    requests = [];
    try {
      expect(await speech.transcribe("turbo-any", samples(10))).toBe('cached turbo (auto) heard 10 samples, prompted with ""');
      expect(states.map((s) => s.status)).toEqual(["loading", "ready"]);
      expect(requests).toEqual([]);
    } finally {
      speech.close();
    }
  });

  it("transcribes without being prepared first, keeping one server for the model", async () => {
    const { speech, states } = makeSpeech();
    try {
      const [a, b] = await Promise.all([speech.transcribe("base.en", samples(1)), speech.transcribe("base.en", samples(2))]);
      expect([a, b]).toEqual([expect.stringContaining("heard 1 samples"), expect.stringContaining("heard 2 samples")]);
      speech.prepare("base.en");
      expect(states.filter((s) => s.status === "ready")).toHaveLength(1);
    } finally {
      speech.close();
    }
  });

  it("switches models, failing what was waiting on the old one", async () => {
    const { speech } = makeSpeech("slow");
    try {
      const waiting = expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/changed in Settings/);
      await waitFor(() => speech.state().status === "ready", "the first model to load");
      const other = await speech.transcribe("turbo", samples(5));
      await waiting;
      expect(other).toContain("ggml-large-v3-turbo-q5_0.bin (en) heard 5 samples");
      expect(speech.state()).toEqual({ status: "ready", model: "turbo" });
    } finally {
      speech.close();
    }
  });

  it("reports a model that can't be downloaded, leaves nothing behind, and tries again on the next use", async () => {
    const { speech, modelsDir } = makeSpeech("ok", { url: `${modelsUrl}/missing` });
    try {
      await expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/couldn't be downloaded: .*\(404\)/);
      expect(speech.state()).toMatchObject({ status: "failed", model: "base.en", error: expect.stringMatching(/404/) });
      expect(readdirSync(modelsDir)).toEqual([]);
      // Another try starts over rather than giving up for good.
      speech.prepare("base.en");
      expect(speech.state()).toEqual({ status: "loading", model: "base.en" });
      await waitFor(() => speech.state().status === "failed", "the second try to fail");
    } finally {
      speech.close();
    }
  });

  it("reports a server that won't start, with what it said", async () => {
    const { speech } = makeSpeech("crash");
    try {
      await expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/exit code 3\): whisper_init_from_file: failed to load model/);
      expect(speech.state()).toMatchObject({ status: "failed", model: "base.en" });
    } finally {
      speech.close();
    }
  });

  it("fails a transcription the server can't do, and keeps the server", async () => {
    const { speech } = makeSpeech("broken");
    try {
      await expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/Transcription failed: failed to process audio/);
      expect(speech.state()).toEqual({ status: "ready", model: "base.en" });
    } finally {
      speech.close();
    }
  });

  it("is unavailable, and says how to install whisper.cpp, when whisper-server isn't installed", () => {
    const states: SpeechState[] = [];
    const speech = new WhisperCppSpeech({ modelsDir: tempDir(), emit: (s) => states.push(s), findServer: () => null });
    expect(speech.state()).toEqual({ status: "unavailable", error: INSTALL_HINT });
    expect(() => speech.prepare("turbo")).toThrow(/brew install whisper-cpp/);
    return expect(speech.transcribe("turbo", samples(1))).rejects.toThrow(/brew install whisper-cpp/);
  });

  it("unloads the model after a while unused, but not while it's transcribing", async () => {
    const { speech } = makeSpeech("slow", { idleMs: 200 });
    try {
      // Starting and transcribing take longer than the idle time.
      expect(await speech.transcribe("base.en", samples(3))).toContain("heard 3 samples");
      expect(speech.state().status).toBe("ready");
      await waitFor(() => speech.state().status === "idle", "the model to be unloaded");
    } finally {
      speech.close();
    }
  });

  it("starts the server again after it stops on its own", async () => {
    const { speech, modelsDir } = makeSpeech();
    try {
      await speech.transcribe("base.en", samples(1));
      process.kill(Number(readFileSync(join(modelsDir, "whisper-server.pid"), "utf8")));
      await waitFor(() => speech.state().status === "failed", "the stop to be reported");
      expect(await speech.transcribe("base.en", samples(2))).toContain("heard 2 samples");
    } finally {
      speech.close();
    }
  });

  it("fails what's waiting when it's closed", async () => {
    const { speech } = makeSpeech("slow");
    const waiting = expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/stopped/);
    speech.close();
    await waiting;
    expect(speech.state()).toEqual({ status: "idle" });
  });
});

describe("download", () => {
  it("leaves no file behind when it's stopped", async () => {
    const dir = tempDir();
    const abort = new AbortController();
    const done = download(`${modelsUrl}/ggml-base.en.bin`, join(dir, "model.bin"), abort.signal, (loaded) => {
      if (loaded > 0) abort.abort(new Error("stopped"));
    });
    await expect(done).rejects.toThrow("stopped");
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("removePartialDownloads", () => {
  it("deletes downloads cut short and nothing else", () => {
    const dir = tempDir();
    mkdirSync(dir, { recursive: true });
    for (const f of ["ggml-base.en.bin", "ggml-large-v3-turbo-q5_0.bin.part"]) writeFileSync(join(dir, f), "x");
    removePartialDownloads(dir);
    expect(readdirSync(dir)).toEqual(["ggml-base.en.bin"]);
  });

  it("is fine before anything was downloaded", () => {
    expect(() => removePartialDownloads(join(tempDir(), "models"))).not.toThrow();
  });
});

describe("wavFile", () => {
  it("writes 16 kHz mono 16-bit PCM", () => {
    const wav = wavFile(new Float32Array([0, 1, -1, 0.5]));
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt32LE(40)).toBe(8);
    expect([0, 1, 2, 3].map((i) => wav.readInt16LE(44 + i * 2))).toEqual([0, 32767, -32768, 16384]);
  });
});

describe("voice input through the API", () => {
  async function setup() {
    const t = await makeProject();
    const states: SpeechState[] = [];
    const host: HostServices = {
      pickDirectory: async () => null,
      openPath: async () => {},
      launch: async () => {},
      speech: new FakeSpeech((s) => states.push(s), { download: 0, transcribe: 0 }),
    };
    return { ...t, states, handlers: createHandlers(t.backend, host) };
  }

  it("transcribes the recording with the model chosen in Settings", async () => {
    const { backend, handlers } = await setup();
    expect(backend.getSettings().voiceModel).toBe("turbo");
    await backend.updateSettings({ voiceModel: "base.en" });
    // A second of audio.
    const text = await handlers.transcribe(encodePcm16(new Float32Array(16_000).fill(0.1)));
    expect(text).toMatch(/1\.0 seconds/);
    expect(await handlers.speechState()).toEqual({ status: "ready", model: "base.en" });
  });

  it("prompts with the vocabulary from Settings and the thread's and project's names", async () => {
    const { backend, handlers, project } = await setup();
    await backend.updateSettings({ voiceVocabulary: " Tailwind, shadcn " });
    const thread = await backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await backend.renameThread(thread.id, "Voice input");
    expect(speechPrompt(backend, { threadId: thread.id })).toBe(`Tailwind, shadcn, ${project.name}, Voice input`);
    expect(speechPrompt(backend, { projectId: project.id })).toBe(`Tailwind, shadcn, ${project.name}`);
    expect(speechPrompt(backend)).toBe("Tailwind, shadcn");
    expect(await handlers.transcribe(encodePcm16(new Float32Array(10)), { projectId: project.id })).toContain(`prompted with "Tailwind, shadcn, ${project.name}"`);
  });

  it("prepares the chosen model, and refuses while voice input is off", async () => {
    const { backend, handlers, states } = await setup();
    await handlers.prepareSpeech();
    await waitFor(() => states.at(-1)?.status === "ready", "the model to be ready");
    expect(states[0]).toMatchObject({ status: "downloading", model: "turbo", loaded: 0 });
    await backend.updateSettings({ voiceModel: "off" });
    await expect(handlers.prepareSpeech()).rejects.toThrow(/off in Settings/);
    await expect(handlers.transcribe(encodePcm16(new Float32Array(10)))).rejects.toThrow(/off in Settings/);
  });

  it("only takes a model it offers, and forgets one it no longer offers", async () => {
    const dir = tempDir();
    const { backend, store } = await makeBackend(dir);
    await expect(backend.updateSettings({ voiceModel: "whisper-huge" as VoiceModel })).rejects.toThrow(/speech models/);
    expect(backend.getSettings().voiceModel).toBe("turbo");
    store.setSetting("voiceModel", "whisper-small.en" as VoiceModel);
    expect(backend.getSettings().voiceModel).toBe("turbo");
  });
});

describe("the fake sandbox's voice input", () => {
  it("fails the download with --speech-fail, reports it, and tries again on the next use", async () => {
    const states: SpeechState[] = [];
    const speech = new FakeSpeech((s) => states.push(s), { download: 0, transcribe: 0 }, "fail");
    await expect(speech.transcribe("base.en", new Float32Array(10))).rejects.toThrow(/couldn't be loaded/);
    expect(speech.state()).toMatchObject({ status: "failed", model: "base.en" });
    const failures = states.filter((s) => s.status === "failed").length;
    speech.prepare("base.en");
    await waitFor(() => states.filter((s) => s.status === "failed").length > failures, "the second try to fail too");
  });

  it("acts as if whisper.cpp isn't installed with --speech-missing", async () => {
    const speech = new FakeSpeech(() => {}, { download: 0, transcribe: 0 }, "missing");
    expect(speech.state()).toEqual({ status: "unavailable", error: INSTALL_HINT });
    expect(() => speech.prepare("turbo")).toThrow(/brew install/);
    await expect(speech.transcribe("turbo", new Float32Array(10))).rejects.toThrow(/brew install/);
  });
});

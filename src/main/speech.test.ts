import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { SpeechModel, SpeechState, VoiceModel } from "@shared/types";
import { encodePcm16 } from "@shared/pcm";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { makeBackend, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices } from "./api";
import { removePartialDownloads, WhisperSpeech } from "./speech";

// The worker is a stand-in that speaks the same messages (see fakeSpeechWorker.mjs); the real one
// would download a model.
const workerFile = new URL("../test/fakeSpeechWorker.mjs", import.meta.url);

function makeSpeech(idleMs?: number) {
  const states: SpeechState[] = [];
  const speech = new WhisperSpeech({ workerFile, modelsDir: tempDir(), emit: (s) => states.push(s), idleMs });
  return { speech, states };
}

const model = (name: string) => name as SpeechModel;
const samples = (n: number) => new Float32Array(n);

describe("WhisperSpeech", () => {
  it("downloads the model, reports its progress, and transcribes", async () => {
    const { speech, states } = makeSpeech();
    try {
      speech.prepare(model("whisper-base.en"));
      await waitFor(() => speech.state().status === "ready", "the model to be ready");
      expect(states).toEqual([
        { status: "loading", model: "whisper-base.en" },
        { status: "downloading", model: "whisper-base.en", loaded: 40, total: 100 },
        { status: "loading", model: "whisper-base.en" },
        { status: "ready", model: "whisper-base.en" },
      ]);
      expect(await speech.transcribe(model("whisper-base.en"), samples(1600))).toBe("onnx-community/whisper-base.en heard 1600 samples");
    } finally {
      speech.close();
    }
  });

  it("goes straight from loading to ready when the worker reports no download", async () => {
    const { speech, states } = makeSpeech();
    try {
      await speech.transcribe(model("whisper-cached"), samples(10));
      expect(states.map((s) => s.status)).toEqual(["loading", "ready"]);
    } finally {
      speech.close();
    }
  });

  it("transcribes without being prepared first, keeping one worker for the model", async () => {
    const { speech, states } = makeSpeech();
    try {
      const [a, b] = await Promise.all([speech.transcribe(model("whisper-base.en"), samples(1)), speech.transcribe(model("whisper-base.en"), samples(2))]);
      expect([a, b]).toEqual(["onnx-community/whisper-base.en heard 1 samples", "onnx-community/whisper-base.en heard 2 samples"]);
      speech.prepare(model("whisper-base.en"));
      expect(states.filter((s) => s.status === "ready")).toHaveLength(1);
    } finally {
      speech.close();
    }
  });

  it("switches models, failing what was waiting on the old one", async () => {
    const { speech } = makeSpeech();
    try {
      const waiting = expect(speech.transcribe(model("whisper-slow"), samples(1))).rejects.toThrow(/changed in Settings/);
      await waitFor(() => speech.state().status === "ready", "the slow model to load");
      const other = await speech.transcribe(model("whisper-small.en"), samples(5));
      await waiting;
      expect(other).toBe("onnx-community/whisper-small.en heard 5 samples");
      expect(speech.state()).toEqual({ status: "ready", model: "whisper-small.en" });
    } finally {
      speech.close();
    }
  });

  it("reports a model that won't load, and tries again on the next use", async () => {
    const { speech } = makeSpeech();
    try {
      await expect(speech.transcribe(model("whisper-fail"), samples(1))).rejects.toThrow(/couldn't be loaded: no network/);
      expect(speech.state()).toEqual({ status: "failed", model: "whisper-fail", error: "no network" });
      // Another try starts a fresh worker rather than giving up for good.
      speech.prepare(model("whisper-fail"));
      expect(speech.state()).toEqual({ status: "loading", model: "whisper-fail" });
      await waitFor(() => speech.state().status === "failed", "the second load to fail");
    } finally {
      speech.close();
    }
  });

  it("fails a transcription whose worker dies", async () => {
    const { speech } = makeSpeech();
    try {
      await expect(speech.transcribe(model("whisper-crash"), samples(1))).rejects.toThrow(/exit code 3/);
      expect(speech.state()).toMatchObject({ status: "failed", model: "whisper-crash" });
    } finally {
      speech.close();
    }
  });

  it("unloads the model after a while unused, but not while it's transcribing", async () => {
    const { speech } = makeSpeech(200);
    try {
      // The transcription takes longer than the idle time.
      expect(await speech.transcribe(model("whisper-slow"), samples(3))).toBe("onnx-community/whisper-slow heard 3 samples");
      expect(speech.state().status).toBe("ready");
      await waitFor(() => speech.state().status === "idle", "the model to be unloaded");
    } finally {
      speech.close();
    }
  });

  it("doesn't unload a model that's still loading", async () => {
    const { speech, states } = makeSpeech(100);
    try {
      // Loading takes longer than the idle time, with nothing waiting on it.
      speech.prepare(model("whisper-lazy"));
      await waitFor(() => speech.state().status === "ready", "the model to load");
      expect(states.map((s) => s.status)).not.toContain("idle");
      await waitFor(() => speech.state().status === "idle", "the model to be unloaded once it's ready and unused");
    } finally {
      speech.close();
    }
  });

  it("fails what's waiting when it's closed", async () => {
    const { speech } = makeSpeech();
    const waiting = expect(speech.transcribe(model("whisper-slow"), samples(1))).rejects.toThrow(/stopped/);
    speech.close();
    await waiting;
    expect(speech.state()).toEqual({ status: "idle" });
  });
});

describe("removePartialDownloads", () => {
  it("deletes downloads cut short and nothing else", () => {
    const dir = tempDir();
    const folder = join(dir, "onnx-community", "whisper-base.en", "onnx");
    mkdirSync(folder, { recursive: true });
    const done = join(folder, "encoder_model_quantized.onnx");
    const partial = join(folder, "decoder_model_merged_quantized.onnx.tmp.4242.k3j9x");
    const unrelated = join(folder, "notes.tmp");
    for (const f of [done, partial, unrelated]) writeFileSync(f, "x");
    removePartialDownloads(dir);
    expect([existsSync(done), existsSync(partial), existsSync(unrelated)]).toEqual([true, false, true]);
  });

  it("is fine before anything was downloaded", () => {
    expect(() => removePartialDownloads(join(tempDir(), "models"))).not.toThrow();
  });
});

describe("voice input through the API", () => {
  async function setup() {
    const { backend } = await makeBackend(tempDir());
    const states: SpeechState[] = [];
    const host: HostServices = {
      pickDirectory: async () => null,
      openPath: async () => {},
      launch: async () => {},
      speech: new FakeSpeech((s) => states.push(s), { download: 0, transcribe: 0 }),
    };
    return { backend, states, handlers: createHandlers(backend, host) };
  }

  it("transcribes the recording with the model chosen in Settings", async () => {
    const { backend, handlers } = await setup();
    expect(backend.getSettings().voiceModel).toBe("whisper-base.en");
    await backend.updateSettings({ voiceModel: "whisper-small.en" });
    // A second of audio.
    const text = await handlers.transcribe(encodePcm16(new Float32Array(16_000).fill(0.1)));
    expect(text).toMatch(/1\.0 seconds/);
    expect(await handlers.speechState()).toEqual({ status: "ready", model: "whisper-small.en" });
  });

  it("prepares the chosen model, and refuses while voice input is off", async () => {
    const { backend, handlers, states } = await setup();
    await handlers.prepareSpeech();
    await waitFor(() => states.at(-1)?.status === "ready", "the model to be ready");
    expect(states[0]).toMatchObject({ status: "downloading", model: "whisper-base.en", loaded: 0 });
    await backend.updateSettings({ voiceModel: "off" });
    await expect(handlers.prepareSpeech()).rejects.toThrow(/off in Settings/);
    await expect(handlers.transcribe(encodePcm16(new Float32Array(10)))).rejects.toThrow(/off in Settings/);
  });

  it("only takes a model it offers", async () => {
    const { backend } = await setup();
    await expect(backend.updateSettings({ voiceModel: "whisper-huge" as VoiceModel })).rejects.toThrow(/speech models/);
    expect(backend.getSettings().voiceModel).toBe("whisper-base.en");
  });
});

describe("the fake sandbox's failing model (--speech-fail)", () => {
  it("fails the download, reports it, and tries again on the next use", async () => {
    const states: SpeechState[] = [];
    const speech = new FakeSpeech((s) => states.push(s), { download: 0, transcribe: 0 }, true);
    await expect(speech.transcribe("whisper-base.en", new Float32Array(10))).rejects.toThrow(/couldn't be loaded/);
    expect(speech.state()).toMatchObject({ status: "failed", model: "whisper-base.en" });
    const failures = states.filter((s) => s.status === "failed").length;
    speech.prepare("whisper-base.en");
    await waitFor(() => states.filter((s) => s.status === "failed").length > failures, "the second try to fail too");
  });
});

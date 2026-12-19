import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SpeechState, VoiceModel } from "@shared/types";
import { encodePcm16 } from "@shared/pcm";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { isAlive, makeBackend, makeProject, tempDir, waitFor } from "../test/helpers";
import { createHandlers, type HostServices, speechPrompt } from "./api";
import { download, INSTALL_HINT, removePartialDownloads, wavFile, WhisperCppSpeech } from "./speech";

// whisper-server is a stand-in that takes the same arguments and answers the same requests (see
// fakeWhisperServer.mjs), and models come from a local server rather than Hugging Face.
const fakeServer = fileURLToPath(new URL("../test/fakeWhisperServer.mjs", import.meta.url));

/** A `whisper-server` to run, behaving as `mode` says (see fakeWhisperServer.mjs). */
function serverScript(mode: "ok" | "slow" | "crash" | "broken" | "invalid"): string {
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

/** The running server's pid, from the file it's kept in. */
const serverPid = (modelsDir: string) => Number(readFileSync(join(modelsDir, "whisper-server.pid"), "utf8"));

describe("WhisperCppSpeech", () => {
  it("downloads the model, reports its progress, starts the server and transcribes with the prompt", async () => {
    const { speech, states, modelsDir } = makeSpeech();
    try {
      speech.prepare("base.en");
      await waitFor(() => speech.state().status === "ready", "the model to be ready");
      expect(states[0]).toEqual({ status: "loading", model: "base.en" });
      // From nothing to all of it, once per whole percent at most (the 100 bytes arrive in a few pieces).
      const loaded = states.flatMap((s) => (s.status === "downloading" ? [s.loaded] : []));
      expect(loaded[0]).toBe(0);
      expect(loaded.at(-1)).toBe(100);
      expect(new Set(loaded).size).toBe(loaded.length);
      expect(states.find((s) => s.status === "downloading")).toEqual({ status: "downloading", model: "base.en", loaded: 0, total: 100 });
      expect(states.slice(-2)).toEqual([
        { status: "loading", model: "base.en" },
        { status: "ready", model: "base.en" },
      ]);
      expect(readdirSync(modelsDir).sort()).toEqual(["ggml-base.en.bin", "whisper-server.pid"]);
      expect(await speech.transcribe("base.en", samples(1600), "nimis, SQLite")).toBe('ggml-base.en.bin (en) heard 1600 samples, prompted with "nimis, SQLite"');
    } finally {
      speech.close();
    }
    await waitFor(() => !existsSync(join(modelsDir, "whisper-server.pid")), "the pid file to go once the server has stopped");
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

  it("switches models, failing what was waiting on the old one and stopping its server", async () => {
    const { speech, modelsDir } = makeSpeech("slow");
    try {
      const waiting = expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/changed in Settings/);
      await waitFor(() => speech.state().status === "ready", "the first model to load");
      const first = serverPid(modelsDir);
      const other = await speech.transcribe("turbo", samples(5));
      await waiting;
      expect(other).toContain("ggml-large-v3-turbo-q5_0.bin (en) heard 5 samples");
      expect(speech.state()).toEqual({ status: "ready", model: "turbo" });
      await waitFor(() => !isAlive(first), "the first model's server to stop");
      expect(isAlive(serverPid(modelsDir))).toBe(true);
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

  it("reports a transcription the server refuses without JSON", async () => {
    const { speech } = makeSpeech("invalid");
    try {
      await expect(speech.transcribe("base.en", samples(1))).rejects.toThrow(/whisper-server answered 400/);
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

  it("is unavailable, and says how to install whisper.cpp, until whisper-server is installed", async () => {
    let server: string | null = null;
    const speech = new WhisperCppSpeech({ modelsDir: tempDir(), emit: () => {}, findServer: () => server, modelsUrl });
    try {
      expect(speech.state()).toEqual({ status: "unavailable", error: INSTALL_HINT });
      expect(() => speech.prepare("turbo")).toThrow(/brew install whisper-cpp/);
      await expect(speech.transcribe("turbo", samples(1))).rejects.toThrow(/brew install whisper-cpp/);
      // Installed meanwhile: no longer reported missing, and it works.
      server = serverScript("ok");
      expect(speech.state()).toEqual({ status: "idle" });
      expect(await speech.transcribe("base.en", samples(1))).toContain("heard 1 samples");
    } finally {
      speech.close();
    }
  });

  it("unloads the model after a while unused, but not while it's transcribing, stopping its server", async () => {
    const { speech, modelsDir } = makeSpeech("slow", { idleMs: 200 });
    try {
      // Starting and transcribing take longer than the idle time.
      expect(await speech.transcribe("base.en", samples(3))).toContain("heard 3 samples");
      expect(speech.state().status).toBe("ready");
      // The idle time counts from when it finished, not when it started.
      await new Promise((r) => setTimeout(r, 100));
      expect(speech.state().status).toBe("ready");
      const pid = serverPid(modelsDir);
      await waitFor(() => speech.state().status === "idle", "the model to be unloaded");
      await waitFor(() => !isAlive(pid), "the server to stop");
    } finally {
      speech.close();
    }
  });

  it("doesn't unload a model that's still loading, with nothing waiting on it", async () => {
    const { speech, states } = makeSpeech("slow", { idleMs: 100 });
    try {
      // Starting takes longer than the idle time.
      speech.prepare("base.en");
      // Read from the states reported, since once it's ready and unused it's unloaded soon after.
      await waitFor(() => states.some((s) => s.status === "idle"), "the model to be unloaded once it's ready and unused");
      expect(states.map((s) => s.status).filter((s) => s !== "downloading")).toEqual(["loading", "loading", "ready", "idle"]);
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

  it("stops its server when it's closed, and starts none after", async () => {
    const { speech, modelsDir } = makeSpeech();
    await speech.transcribe("base.en", samples(1));
    const pid = serverPid(modelsDir);
    speech.close();
    await waitFor(() => !isAlive(pid), "the server to stop");
    // A call already on its way as nimis quits.
    await expect(speech.transcribe("turbo", samples(1))).rejects.toThrow(/stopped/);
    expect(() => speech.prepare("base.en")).toThrow(/stopped/);
    expect(existsSync(join(modelsDir, "whisper-server.pid"))).toBe(false);
  });

  it("stops a server a crash left behind when it starts, and nothing else the pid file might name", async () => {
    // A process whose name is whisper-server, as a crashed nimis would leave.
    const dir = tempDir();
    const leftover = join(dir, "whisper-server");
    // On Linux the symlinked Node doesn't show up as whisper-server, so run a copy of sleep by that name.
    if (process.platform === "linux") copyFileSync("/bin/sleep", leftover);
    else symlinkSync(process.execPath, leftover);
    const crashed = spawn(leftover, process.platform === "linux" ? ["30"] : ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const other = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      await waitFor(() => isAlive(crashed.pid!), "the leftover to start");
      const modelsDir = tempDir();
      writeFileSync(join(modelsDir, "whisper-server.pid"), String(crashed.pid));
      new WhisperCppSpeech({ modelsDir, emit: () => {}, findServer: () => null }).close();
      await waitFor(() => !isAlive(crashed.pid!), "the leftover to be stopped");
      // A pid since taken by another program is left alone.
      writeFileSync(join(modelsDir, "whisper-server.pid"), String(other.pid));
      new WhisperCppSpeech({ modelsDir, emit: () => {}, findServer: () => null }).close();
      expect(isAlive(other.pid!)).toBe(true);
      expect(existsSync(join(modelsDir, "whisper-server.pid"))).toBe(false);
    } finally {
      crashed.kill();
      other.kill();
    }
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
    // Whisper only reads so much of it.
    await backend.updateSettings({ voiceVocabulary: "word, ".repeat(200) });
    expect(speechPrompt(backend, { threadId: thread.id })).toHaveLength(600);
  });

  it("prompts the assistant with distinct active work terms and reserves the suffix for project names", async () => {
    const { backend, store, handlers, project, dir } = await setup();
    const assistant = await backend.createAssistant({});
    store.updateProject(project.id, { name: "Nimis" });
    store.insertProject({ id: "sage", name: "Sage", path: join(dir, "sage"), setupScript: "", createdAt: 1 });
    await backend.updateSettings({ voiceVocabulary: " Tailwind, SQLite " });
    for (const [id, title, parentId] of [
      ["worker", "Fix Beads for Nimis and chia_rs", assistant.id],
      ["old", "Remove OldName", assistant.id],
      ["other", "Add Unrelated", null],
    ] as const) {
      store.insertThread({ ...assistant, id, title, parentId, projectId: project.id, assistant: false });
    }
    store.updateThread("old", { settledAt: 1 });
    for (const [kind, title] of [["github-pr", "Use Rue with BEADS"], ["github-issue", "Update Coinset and sqlite"]] as const) {
      store.saveLink({
        id: kind, threadId: "worker", kind, ref: kind, title, url: null, role: "implementing", source: "agent",
        state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false,
      });
    }
    const context = { threadId: assistant.id };
    const prompt = speechPrompt(backend, context);
    expect(prompt).toMatch(/^Tailwind, SQLite, Beads, chia_rs, Rue, Coinset, Assistant, /);
    expect(prompt.split(", ").slice(7).sort()).toEqual(["Nimis", "Sage"]);
    expect(await handlers.transcribe(encodePcm16(new Float32Array(10)), context)).toContain(prompt);
    expect(speechPrompt(backend, { threadId: "worker" })).toBe("Tailwind, SQLite, Nimis, Fix Beads for Nimis and chia_rs");

    store.updateThread("worker", { updatedAt: 1 });
    store.updateThread("old", { settledAt: null, updatedAt: 2, title: "Kokoro Whisper Vite Vitest TypeScript" });
    const suffix = prompt.slice(prompt.indexOf(", Assistant"));
    expect(speechPrompt(backend, context)).toBe(
      "Tailwind, SQLite, Kokoro, Whisper, Vite, Vitest, TypeScript, Beads, chia_rs, Rue" + suffix,
    );

    const vocabulary = "é".repeat(99);
    await backend.updateSettings({ voiceVocabulary: vocabulary });
    expect(speechPrompt(backend, context)).toBe(vocabulary + suffix);
    await backend.updateSettings({ voiceVocabulary: vocabulary.repeat(4) });
    expect(speechPrompt(backend, context)).toBe(vocabulary.repeat(4));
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

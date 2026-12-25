import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";

const { execFile, scripts, windows } = vi.hoisted(() => ({ execFile: vi.fn(), scripts: [] as string[], windows: [] as EventEmitter[] }));
// Never the real players: these tests would sound an alarm.
vi.mock("node:child_process", () => ({ execFile }));
vi.mock("electron", () => ({
  dialog: { showErrorBox: vi.fn() },
  BrowserWindow: class extends EventEmitter {
    constructor() {
      super();
      windows.push(this);
    }
    webContents = Object.assign(new EventEmitter(), { executeJavaScript: vi.fn(async (script: string) => void scripts.push(script)) });
    loadURL = vi.fn(async () => {});
    setVisibleOnAllWorkspaces = vi.fn();
    show = vi.fn();
    destroy = vi.fn();
    isDestroyed = () => false;
  },
}));

type Done = (error: Error | null, result?: { stdout: string }) => void;
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  execFile.mockReset();
  scripts.splice(0);
});

async function load(platform: string) {
  vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
  return import("./electronWake");
}

async function ring(platform: string) {
  const { canRing, createWakeAlarm } = await load(platform);
  const speak = vi.fn(async (_phrase: string) => new Uint8Array(1));
  const alarm = createWakeAlarm(speak);
  const result = await alarm.ring({ requestId: "one", thread: "Thread", message: "Message", spokenReason: "The build passed." });
  alarm.stop();
  return { canRing, result, spoken: speak.mock.calls };
}

it.each([
  ["linux", ["pactl", "paplay"], [["The build passed."]]],
  ["darwin", ["/usr/bin/say", "/usr/bin/afplay"], []],
])("rings with %s's own player and voice", async (platform, files, spoken) => {
  execFile.mockImplementation((_file: string, _args: string[], _options: object, done: Done) => done(null, { stdout: "" }));
  expect(await ring(platform)).toEqual({ canRing: true, result: "started", spoken });
  expect(execFile.mock.calls.slice(0, 2).map(([file]) => file)).toEqual(files);
});

it("hears once that the user closed the alarm, and not when Nimis stops it", async () => {
  execFile.mockImplementation((_file: string, _args: string[], _options: object, done: Done) => done(null, { stdout: "" }));
  const { createWakeAlarm } = await load("darwin");
  const acknowledged = vi.fn();
  const alarm = createWakeAlarm(vi.fn(), acknowledged);
  const request = { thread: "Thread", message: "Message", spokenReason: "The build passed." as const };
  await alarm.ring({ ...request, requestId: "quit" });
  alarm.stop();
  windows.at(-1)!.emit("closed");
  expect(acknowledged).not.toHaveBeenCalled();
  await alarm.ring({ ...request, requestId: "heard" });
  windows.at(-1)!.emit("closed");
  expect(acknowledged).toHaveBeenCalledOnce();
});

it("can't ring elsewhere", async () => {
  expect((await load("win32")).canRing).toBe(false);
});

it.each([
  ["linux", "Sound failed. Check the sound output, and that paplay is installed. Retrying in a few seconds."],
  ["darwin", "Sound failed. Retrying in a few seconds."],
])("says when nothing can play on %s", async (platform, status) => {
  execFile.mockImplementation((_file: string, _args: string[], _options: object, done: Done) => done(new Error("failed")));
  expect((await ring(platform)).result).toBe("audio failed, retrying");
  expect(scripts.at(-1)).toContain(JSON.stringify(status));
});

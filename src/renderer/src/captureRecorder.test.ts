import { afterEach, expect, it, vi } from "vitest";
import { tone } from "../../test/audio";
import { VoiceInput } from "./VoiceInput";
import { transferCapture } from "./captureTransfer";
import { isMac } from "./shortcuts";
import type { CaptureRequest } from "@shared/captureDestination";

const cleanup = vi.hoisted(() => [] as (() => void)[]);
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => () => void) => cleanup.push(effect()),
  useLayoutEffect: (effect: () => () => void) => cleanup.push(effect()),
  useState: (value: unknown) => [value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
}));
vi.mock("./audio", () => ({ openMicrophone: async () => ({ getTracks: () => [] }) }));
vi.mock("./ReadAloud", () => ({ player: {} }));
vi.mock("./modelState", () => ({ useModelState: () => ({ status: "idle" }) }));
vi.mock("@/components/ai-elements/prompt-input", () => ({ PromptInputButton: "button" }));

function unmount() {
  for (const off of cleanup.splice(0)) off();
}
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

it("unmounting the recorder while checking the host withholds audio", async () => {
  const add = vi.fn();
  const start = vi.fn();
  vi.stubGlobal("window", {
    nimis: { prepareSpeech: vi.fn() }, addEventListener: add, removeEventListener: vi.fn(), setTimeout: vi.fn(),
  });
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("MediaRecorder", class extends EventTarget {
    start = start;
    stop() { this.dispatchEvent(new Event("stop")); }
  });
  vi.stubGlobal("AudioContext", class {
    createAnalyser() { return { getFloatTimeDomainData: vi.fn() }; }
    createMediaStreamSource() { return { connect: vi.fn() }; }
    close() {}
  });
  vi.stubGlobal("OfflineAudioContext", class {
    decodeAudioData() { return { numberOfChannels: 1, getChannelData: () => tone(0.1, 0.4) }; }
  });
  const onText = vi.fn();
  const target = { scopeId: "phone", assistantId: "second", name: "Second" };
  const capture = vi.fn(async (_request: CaptureRequest) => {
    unmount();
    return { ok: true };
  });
  const done = vi.fn();
  VoiceInput({ enabled: true, onText, capture: {
    onBusy: vi.fn(),
    transcribe: async (audio, active) => {
      done(await transferCapture({ capture }, target, { op: "transcribe", audio }, active));
      return "hidden";
    },
  } });
  const key = add.mock.calls.find(([name]) => name === "keydown")![1];
  const toggle = () => key({ code: "Space", shiftKey: true, metaKey: isMac, ctrlKey: !isMac, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  toggle();
  await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
  toggle();
  await vi.waitFor(() => expect(done).toHaveBeenCalledWith({ ok: false }));
  expect(capture).toHaveBeenCalledOnce();
  expect(capture.mock.calls[0][0].op).toBe("check");
  expect(onText).not.toHaveBeenCalled();
});

it.each([true, false])("blocks the dictation shortcut while an alert dialog is open (quick capture %s)", quick => {
  const add = vi.fn();
  const prepareSpeech = vi.fn();
  vi.stubGlobal("window", { nimis: { prepareSpeech }, addEventListener: add, removeEventListener: vi.fn() });
  vi.stubGlobal("document", { querySelector: (selector: string) => selector.includes("[role=alertdialog]") ? {} : null });
  const capture = { onBusy: vi.fn(), transcribe: vi.fn() };
  VoiceInput({ enabled: true, onText: vi.fn(), capture: quick ? capture : undefined });
  const key = add.mock.calls.find(([name]) => name === "keydown")![1];
  key({ code: "Space", shiftKey: true, metaKey: isMac, ctrlKey: !isMac, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  expect(prepareSpeech).not.toHaveBeenCalled();
  expect(capture.onBusy).not.toHaveBeenCalled();
});

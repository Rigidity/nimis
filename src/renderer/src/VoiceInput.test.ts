import { afterEach, expect, it, vi } from "vitest";
import { pendingTranscripts } from "./voice";
import { drafts } from "./drafts";
import { boxEntered } from "./insertion";
import { insertIntoDraft, VoiceInput } from "./VoiceInput";
import { isMac } from "./shortcuts";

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

it("blocks the dictation shortcut while an alert dialog is open", () => {
  const add = vi.fn();
  const prepareSpeech = vi.fn();
  vi.stubGlobal("window", { nimis: { prepareSpeech }, addEventListener: add, removeEventListener: vi.fn() });
  vi.stubGlobal("document", { querySelector: (selector: string) => selector.includes("[role=alertdialog]") ? {} : null });
  VoiceInput({ enabled: true, draftKey: "thread:t", onText: vi.fn() });
  const key = add.mock.calls.find(([name]) => name === "keydown")![1];
  key({ code: "Space", shiftKey: true, metaKey: isMac, ctrlKey: !isMac, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  expect(prepareSpeech).not.toHaveBeenCalled();
});

/** Dictates into a composer for the draft "thread:t", stopping the recording; `heard` gives the transcript. */
async function dictate(onText: (text: string) => void) {
  let heard!: (text: string) => void;
  const transcribe = vi.fn(() => new Promise<string>((resolve) => { heard = resolve; }));
  const add = vi.fn();
  vi.stubGlobal("window", { nimis: { prepareSpeech: async () => {}, transcribe }, addEventListener: add, removeEventListener: vi.fn(), setTimeout: () => 1 });
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const recorders: EventTarget[] = [];
  vi.stubGlobal("MediaRecorder", class extends EventTarget {
    state = "inactive";
    mimeType = "audio/webm";
    ondataavailable?: (e: { data: Blob }) => void;
    start() { this.state = "recording"; recorders.push(this); }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["x".repeat(2000)]) });
      // As in a browser, once whoever stopped it is done.
      queueMicrotask(() => this.dispatchEvent(new Event("stop")));
    }
  });
  vi.stubGlobal("AudioContext", class {
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: () => {} });
    createMediaStreamSource = () => ({ connect: () => {} });
    close = async () => {};
  });
  vi.stubGlobal("OfflineAudioContext", class {
    decodeAudioData = async () => ({ numberOfChannels: 1, getChannelData: () => new Float32Array(1600).fill(0.5) });
  });
  VoiceInput({ enabled: true, draftKey: "thread:t", onText });
  const key = add.mock.calls.find(([name]) => name === "keydown")![1];
  const press = () => key({ code: "Space", shiftKey: true, metaKey: isMac, ctrlKey: !isMac, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  press();
  await vi.waitFor(() => expect(recorders).toHaveLength(1));
  return { stop: press, transcribe, heard: (text: string) => heard(text) };
}

it("adds a finished dictation to the draft when its composer was left while it was transcribed", async () => {
  drafts.set("thread:t", "Look at this.");
  const onText = vi.fn();
  const t = await dictate(onText);
  t.stop();
  unmount();
  await vi.waitFor(() => expect(t.transcribe).toHaveBeenCalledOnce());
  expect(pendingTranscripts.size).toBe(1);
  t.heard("It fails twice.");
  await vi.waitFor(() => expect(drafts.get("thread:t")).toBe("Look at this. It fails twice."));
  expect(pendingTranscripts.size).toBe(0);
  expect(onText).not.toHaveBeenCalled();
  drafts.set("thread:t", "");
});

it("drops a recording still going when its composer is left", async () => {
  const t = await dictate(vi.fn());
  unmount();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(t.transcribe).not.toHaveBeenCalled();
  expect(drafts.get("thread:t")).toBe("");
});

/** A message box with the caret (or selection) at `start`, as it is untouched or once `entered`. */
function box(start: number, { end = start, entered = true, readOnly = false } = {}) {
  const el = {
    value: "Existing draft.", selectionStart: 0, selectionEnd: 0, readOnly, disabled: false, focus: vi.fn(),
    setSelectionRange(from: number, to: number) { Object.assign(this, { selectionStart: from, selectionEnd: to }); },
  };
  const current = el as unknown as HTMLTextAreaElement;
  if (entered) boxEntered(current);
  if (start || end) current.setSelectionRange(start, end);
  return { current };
}

it("puts dictated text at the caret, or after a draft nobody has been in yet", () => {
  const set = vi.fn();
  insertIntoDraft(box(4), "send me", set)("this to");
  expect(set.mock.lastCall![0]).toBe("send this to me");
  insertIntoDraft(box(0, { end: 4 }), "send me", set)("Give");
  expect(set.mock.lastCall![0]).toBe("Give me");
  insertIntoDraft(box(0, { entered: false }), "Existing draft.", set)("And more.");
  expect(set.mock.lastCall![0]).toBe("Existing draft. And more.");
  // Given the focus without a click, as the new-thread page does.
  const { current } = box(0);
  expect(current.selectionStart).toBe("Existing draft.".length);
  // Only the first time.
  current.setSelectionRange(0, 0);
  boxEntered(current);
  expect(current.selectionStart).toBe(0);
  // Text dragged in has its place before the focus comes.
  const dropped = box(4, { entered: false }).current;
  boxEntered(dropped);
  expect(dropped.selectionStart).toBe(4);
});

it("keeps only the dictated text when it arrives while the message is being sent", () => {
  const key = "thread:t";
  drafts.set(key, "send me");
  const sent = drafts.snapshot(key);
  insertIntoDraft(box(4, { readOnly: true }), "send me", (text) => drafts.set(key, text))("One more thing.");
  drafts.clearSent(key, sent);
  expect(drafts.get(key)).toBe("One more thing.");
  drafts.set(key, "");
});

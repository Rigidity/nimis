import { afterEach, expect, it, vi } from "vitest";
import { Children, isValidElement, type ReactNode } from "react";
import type { CaptureRequest } from "@shared/captureDestination";
import { QuickCapture } from "./QuickCapture";

// Exercise the dialog handlers in Node with a fake bridge. As in state.test.ts,
// rerender explicitly after event and promise jobs. No DOM or media devices.
const hooks = vi.hoisted(() => ({
  values: [] as unknown[], index: 0, mounted: false, cleanup: [] as (() => void)[], connected: false, http: true,
}));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect(effect: () => (() => void) | void, deps: unknown[]) {
    const i = hooks.index++;
    const previous = hooks.values[i] as unknown[] | undefined;
    if (!previous || deps.some((value, j) => value !== previous[j])) {
      hooks.cleanup[i]?.();
      hooks.values[i] = deps;
      hooks.cleanup[i] = effect() || (() => {});
    }
  },
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!hooks.mounted) hooks.values[i] = initial;
    return [hooks.values[i], (value: unknown) => {
      hooks.values[i] = typeof value === "function" ? value(hooks.values[i]) : value;
    }];
  },
  useRef(current: unknown) {
    const i = hooks.index++;
    return hooks.values[i] ??= { current };
  },
}));
vi.mock("./httpBridge", () => ({ viaHttp: () => hooks.http, eventsConnected: () => hooks.connected }));
vi.mock("./VoiceInput", () => ({ VoiceInput: "voice-input" }));
vi.mock("sonner", () => ({ toast: { success: vi.fn() } }));

function unmount() {
  for (const off of hooks.cleanup.splice(0)) off?.();
  hooks.mounted = false;
  hooks.values.length = 0;
}

afterEach(() => {
  unmount();
  hooks.connected = false;
  hooks.http = true;
  vi.unstubAllGlobals();
});

function render(close: () => void) {
  hooks.index = 0;
  const tree = QuickCapture({ voice: true, close });
  hooks.mounted = true;
  const controls = new Map<string, {
    capture: { onBusy(busy: boolean): void; transcribe(audio: string, mounted: () => boolean): Promise<string> };
    onText(text: string): void;
    onPaste(event: unknown): void;
    value: string; disabled: boolean; onChange(event: unknown): void; onClick(): Promise<void> }>();
  function visit(node: ReactNode) {
    Children.forEach(node, child => {
      if (!isValidElement<ReturnType<typeof controls.get> & { children: ReactNode }>(child)) return;
      const key = typeof child.type === "string" ? child.type : child.props.children;
      if (typeof key === "string") controls.set(key, child.props);
      visit(child.props.children);
    });
  }
  visit(tree);
  return (key: string) => controls.get(key)!;
}

it("opens before pairing connects, overrides only once, and blocks stale mobile sends while editing", async () => {
  const choices = ["first", "second"].map(assistantId => ({ scopeId: "phone", assistantId, name: assistantId }));
  let visible = choices;
  const capture = vi.fn(async (request: CaptureRequest) => request.op === "choices" ? { ok: true, choices: visible } : { ok: true });
  let emit!: (event: { type: string }) => void;
  const close = vi.fn();
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    nimis: { capture, onEvent: (fn: typeof emit) => { emit = fn; return vi.fn(); } },
  });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => key === "nimis.capture.phone.mobileShare" ? "first" : null, setItem: vi.fn(),
  });
  const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  render(close);
  hooks.connected = true;
  emit({ type: "events-connected" });
  await drain();
  const first = render(close);
  expect(first("select").value).toBe("first");
  first("select").onChange({ target: { value: "second" } });
  first("textarea").onChange({ target: { value: "thought" } });
  first("input").onChange({ target: { files: [new File([Uint8Array.of(137,80,78,71,13,10,26,10)], "note.png", { type: "image/png" })] } });
  await render(close)("Send").onClick();
  const target = { scopeId: "phone", assistantId: "second" };
  expect(capture.mock.calls.slice(-2)).toEqual([
    [{ op: "check", operation: "send", target }],
    [{ op: "send", target, text: "thought", image: expect.objectContaining({ name: "note.png" }) }],
  ]);
  expect(close).toHaveBeenCalledOnce();
  expect(localStorage.setItem).not.toHaveBeenCalled();
  unmount();
  render(close);
  await drain();
  expect(render(close)("select").value).toBe("first");
  render(close)("textarea").onChange({ target: { value: "keep me" } });
  visible = choices.slice(1);
  emit({ type: "projects-changed" });
  await drain();
  const edited = render(close);
  expect(edited("select").value).toBe("");
  expect(edited("textarea").value).toBe("keep me");
  expect(edited("Send").disabled).toBe(true);
  visible = choices;
  emit({ type: "projects-changed" });
  await drain();
  expect(render(close)("select").value).toBe("");
  expect(render(close)("Send").disabled).toBe(true);
  render(close)("select").onChange({ target: { value: "second" } });
  hooks.connected = false;
  emit({ type: "events-disconnected" });
  expect(render(close)("select").value).toBe("");
  hooks.connected = true;
  emit({ type: "resync" });
  await drain();
  expect(render(close)("select").value).toBe("");
  expect(render(close)("Send").disabled).toBe(true);
});

it("checks voice before transfer, waits for review and cancels when the recorder is removed", async () => {
  hooks.connected = true;
  const target = { scopeId: "phone", assistantId: "voice-home" };
  const choices = [{ ...target, name: "Voice" }];
  const capture = vi.fn(async (request: CaptureRequest) =>
    request.op === "choices" ? { ok: true, choices } :
      request.op === "transcribe" ? { ok: true, transcript: "Review me" } : { ok: true });
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(), nimis: { capture, onEvent: () => vi.fn() },
  });
  vi.stubGlobal("localStorage", { getItem: (key: string) => key.endsWith(".voice") ? target.assistantId : null });
  const close = vi.fn();
  const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  render(close);
  await drain();
  await render(close)("Voice note").onClick();
  render(close);
  await drain();
  const mic = render(close)("voice-input");
  let mounted = true;
  const pending = mic.capture.transcribe("cancelled", () => mounted);
  mounted = false;
  expect(await pending).toBe("");
  expect(capture.mock.calls.at(-1)).toEqual([{ op: "check", operation: "transcribe", target }]);
  mic.onText(await mic.capture.transcribe("samples", () => true));
  expect(render(close)("textarea").value).toBe("Review me");
  expect(capture.mock.calls.slice(-2)).toEqual([
    [{ op: "check", operation: "transcribe", target }], [{ op: "transcribe", target, audio: "samples" }],
  ]);
  expect(capture.mock.calls.some(([request]) => request.op === "send")).toBe(false);
  await render(close)("Send").onClick();
  expect(capture.mock.calls.at(-1)).toEqual([{ op: "send", target, text: "Review me", image: undefined }]);
});

it("uses the desktop default and clears a pasted image after an invalid replacement", async () => {
  hooks.http = false;
  hooks.connected = true;
  const choices = [{ scopeId: "desktop", assistantId: "home", name: "Home" }];
  const capture = vi.fn(async () => ({ ok: true, choices }));
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(), nimis: { capture, onEvent: () => vi.fn() },
  });
  vi.stubGlobal("localStorage", { getItem: (key: string) => key === "nimis.capture.desktop.shortcut" ? "home" : null });
  const close = vi.fn();
  render(close);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(render(close)("select").value).toBe("home");
  const paste = (type: string) => render(close)("textarea").onPaste({
    preventDefault: vi.fn(), clipboardData: { files: [new File(["test"], "note", { type })] },
  });
  paste("image/png");
  expect(render(close)("Send").disabled).toBe(false);
  paste("text/plain");
  expect(render(close)("Send").disabled).toBe(true);
  expect(capture).toHaveBeenCalledOnce();
});

it("removes a recording on access loss and never revives it on reconnect", async () => {
  hooks.connected = true;
  let emit!: (event: { type: string }) => void;
  const choice = { scopeId: "phone", assistantId: "home", name: "Home" };
  const capture = vi.fn(async (_request: CaptureRequest) => ({ ok: true, choices: [choice] }));
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    nimis: { capture, onEvent: (listener: typeof emit) => { emit = listener; return vi.fn(); } },
  });
  vi.stubGlobal("localStorage", { getItem: () => choice.assistantId });
  const close = vi.fn();
  const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  render(close);
  await drain();
  await render(close)("Voice note").onClick();
  render(close);
  await drain();
  const mic = render(close)("voice-input");
  mic.capture.onBusy(true);
  expect(render(close)("select").disabled).toBe(true);
  hooks.connected = false;
  emit({ type: "events-disconnected" });
  expect(render(close)("voice-input")).toBeUndefined();
  hooks.connected = true;
  emit({ type: "resync" });
  await drain();
  expect(render(close)("voice-input")).toBeUndefined();
  expect(render(close)("select").disabled).toBe(false);
  expect(capture.mock.calls.every(([request]) => request.op === "choices")).toBe(true);
});

it("never resumes an in-flight send after disconnect and resync with the same home", async () => {
  hooks.connected = true;
  let emit!: (event: { type: string }) => void;
  let allow!: () => void;
  const choice = { scopeId: "phone", assistantId: "home", name: "Home" };
  const capture = vi.fn(async (request: CaptureRequest) => {
    if (request.op === "choices") return { ok: true, choices: [choice] };
    if (request.op === "check") await new Promise<void>(resolve => { allow = resolve; });
    return { ok: true };
  });
  vi.stubGlobal("window", {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    nimis: { capture, onEvent: (listener: typeof emit) => { emit = listener; return vi.fn(); } },
  });
  vi.stubGlobal("localStorage", { getItem: () => choice.assistantId });
  const close = vi.fn();
  const drain = () => new Promise<void>(resolve => setTimeout(resolve, 0));
  render(close);
  await drain();
  render(close)("textarea").onChange({ target: { value: "keep me" } });
  const pending = render(close)("Send").onClick();
  expect(capture.mock.calls.at(-1)![0].op).toBe("check");
  hooks.connected = false;
  emit({ type: "events-disconnected" });
  hooks.connected = true;
  emit({ type: "resync" });
  await drain();
  allow();
  await pending;
  expect(capture.mock.calls.some(([request]) => request.op === "send")).toBe(false);
  expect(close).not.toHaveBeenCalled();
  expect(render(close)("textarea").value).toBe("keep me");
  expect(render(close)("select").value).toBe("");
});

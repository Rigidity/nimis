import { afterEach, expect, it, vi } from "vitest";
import { VoiceInput } from "./VoiceInput";
import { isMac } from "./shortcuts";

const cleanup = vi.hoisted(() => [] as (() => void)[]);
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useEffect: (effect: () => () => void) => cleanup.push(effect()),
  useLayoutEffect: (effect: () => () => void) => cleanup.push(effect()),
  useState: (value: unknown) => [value, vi.fn()],
  useRef: (current: unknown) => ({ current }),
}));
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
  VoiceInput({ enabled: true, onText: vi.fn() });
  const key = add.mock.calls.find(([name]) => name === "keydown")![1];
  key({ code: "Space", shiftKey: true, metaKey: isMac, ctrlKey: !isMac, preventDefault: vi.fn(), stopPropagation: vi.fn() });
  expect(prepareSpeech).not.toHaveBeenCalled();
});

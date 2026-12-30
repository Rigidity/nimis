import { createElement, createRef, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ComposerAction } from "@shared/types";

let text = "use tabs";
let submit: (message: { files: [] }, event: object) => Promise<void>;
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useSyncExternalStore: (_: unknown, get: () => unknown) => get() }));
vi.mock("@/components/ai-elements/prompt-input", async (original) => ({
  ...(await original<object>()),
  PromptInput: (props: { onSubmit: typeof submit; onSubmitCapture: (e: object) => void; children: ReactNode }) => { submit = (...args) => { props.onSubmitCapture({}); return props.onSubmit(...args); }; return null; },
}));
vi.mock("./drafts", async (original) => ({ ...(await original<object>()), readDraft: () => ({ text }), useDraft: () => [text, () => {}, ""] }));

const sendMessage = vi.fn(async () => {});
async function render(quotes: object[] = [], extra: object = {}) {
  vi.stubGlobal("window", { nimis: { sendMessage }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  const { Composer } = await import("./Composer");
  renderToStaticMarkup(createElement(Composer, { threadId: "t", provider: "claude", permissionMode: "auto", effort: "medium", model: null, sessionId: "s", queue: null, quotes, removeQuotes() {},
    busy: true, joinsTurn: true, preferred: "steer", settingUp: false, waiting: false, canSend: true, placeholder: "", textareaRef: createRef(), voice: false, readAloud: false, assistant: false, dropZone: createRef(), ...extra } as never));
}

async function sent(extra: object, button?: ComposerAction, quotes: object[] = []) {
  sendMessage.mockClear();
  await render(quotes, extra);
  await submit({ files: [] }, { nativeEvent: { submitter: button ? { getAttribute: () => button } : null } });
  expect(sendMessage).toHaveBeenCalledOnce();
  return (sendMessage.mock.calls[0] as unknown[])[5];
}

it.each(["steer", "queue"])("sends the displayed %s default or its alternative, even if the turn changes before delivery", async (preferred) => {
  expect(await sent({ preferred })).toBe(preferred === "queue");
  expect(await sent({ preferred }, "steer")).toBe(false);
  expect(await sent({ preferred }, "queue")).toBe(true);
  // Queue alone never becomes Steer. Idle Send doesn't explicitly steer a linked turn.
  expect(await sent({ preferred, joinsTurn: false })).toBe(true);
  expect(await sent({ preferred, joinsTurn: false }, "queue")).toBe(true);
  expect(await sent({ preferred, busy: false })).toBeUndefined();
});

it("queues a slash command unless a quote makes it ordinary text", async () => {
  text = "/context";
  expect(await sent({})).toBe(true);
  expect(await sent({}, undefined, [{ path: "a.ts", start: 1, lines: ["x"] }])).toBe(false);
  text = "use tabs";
});

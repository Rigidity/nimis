import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { QUEUE_LATER } from "./queueLater";

let submit: (message: { files: [] }, event: object) => Promise<void>;
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useSyncExternalStore: (_: unknown, get: () => unknown) => get() }));
vi.mock("@/components/ai-elements/prompt-input", async (original) => ({
  ...(await original<object>()),
  PromptInput: (props: { onSubmit: typeof submit; onSubmitCapture: (e: object) => void }) => { submit = (...args) => { props.onSubmitCapture({}); return props.onSubmit(...args); }; return null; },
}));
vi.mock("./drafts", async (original) => ({ ...(await original<object>()), readDraft: () => ({ text: "use tabs" }) }));

it("queues a message only when the queue button sent it", async () => {
  const sendMessage = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { sendMessage }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  const { Composer } = await import("./Composer");
  renderToStaticMarkup(createElement(Composer, { threadId: "t", provider: "claude", permissionMode: "auto", effort: "medium", model: null, sessionId: "s", queue: null, quotes: [], removeQuotes() {},
    busy: true, joinsTurn: true, settingUp: false, waiting: false, canSend: true, placeholder: "", textareaRef: createRef(), voice: false, readAloud: false, assistant: false, dropZone: createRef() } as never));
  await submit({ files: [] }, { nativeEvent: { submitter: { getAttribute: () => QUEUE_LATER } } });
  await submit({ files: [] }, { nativeEvent: { submitter: null } });
  expect((sendMessage.mock.calls as unknown[][]).map((args) => [args[1], args[5]])).toEqual([["use tabs", true], ["use tabs", false]]);
});

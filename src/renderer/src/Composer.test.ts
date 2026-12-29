import { Children, createElement, createRef, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { QUEUE_LATER } from "./queueLater";

let text = "use tabs";
let children: ReactNode;
let submit: (message: { files: [] }, event: object) => Promise<void>;
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), useSyncExternalStore: (_: unknown, get: () => unknown) => get() }));
vi.mock("@/components/ai-elements/prompt-input", async (original) => ({
  ...(await original<object>()),
  PromptInput: (props: { onSubmit: typeof submit; onSubmitCapture: (e: object) => void; children: ReactNode }) => { children = props.children; submit = (...args) => { props.onSubmitCapture({}); return props.onSubmit(...args); }; return null; },
}));
vi.mock("./drafts", async (original) => ({ ...(await original<object>()), readDraft: () => ({ text }), useDraft: () => [text, () => {}, ""] }));

const sendMessage = vi.fn(async () => {});
async function render(quotes: object[] = [], extra: object = {}) {
  vi.stubGlobal("window", { nimis: { sendMessage }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  const { Composer } = await import("./Composer");
  renderToStaticMarkup(createElement(Composer, { threadId: "t", provider: "claude", permissionMode: "auto", effort: "medium", model: null, sessionId: "s", queue: null, quotes, removeQuotes() {},
    busy: true, joinsTurn: true, settingUp: false, waiting: false, canSend: true, placeholder: "", textareaRef: createRef(), voice: false, readAloud: false, assistant: false, dropZone: createRef(), ...extra } as never));
}

/** What the composer tells its send button about the message joining the turn. */
function joins(node: ReactNode): boolean | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ joinsTurn?: boolean; children?: ReactNode }>(child)) continue;
    const found = child.props.joinsTurn ?? joins(child.props.children);
    if (found !== undefined) return found;
  }
  return undefined;
}

it("queues a message only when the queue button sent it", async () => {
  await render();
  await submit({ files: [] }, { nativeEvent: { submitter: { getAttribute: () => QUEUE_LATER } } });
  await submit({ files: [] }, { nativeEvent: { submitter: null } });
  expect((sendMessage.mock.calls as unknown[][]).map((args) => [args[1], args[5]])).toEqual([["use tabs", true], ["use tabs", false]]);
});

it("does what the button said on a linked computer's thread, though its turn may take messages by then", async () => {
  const sent = async (extra: object) => {
    sendMessage.mockClear();
    await render([], { linked: true, ...extra });
    for (const name of [QUEUE_LATER, null]) await submit({ files: [] }, { nativeEvent: { submitter: { getAttribute: () => name } } });
    return (sendMessage.mock.calls as unknown[][]).map((args) => args[5]);
  };
  // Steer and Queue, then Queue alone, then Send with no turn running.
  // That one isn't Steer: a turn may have started there meanwhile, and the usual rules say whether it joins.
  expect([await sent({}), await sent({ joinsTurn: false }), await sent({ joinsTurn: false, busy: false })]).toEqual([[true, false], [true, true], [true, undefined]]);
  expect(await sent({ linked: false, joinsTurn: false })).toEqual([true, false]);
});

it("doesn't say a slash command will join the turn", async () => {
  await render();
  expect(joins(children)).toBe(true);
  text = "/context";
  await render();
  expect(joins(children)).toBe(false);
  // After a quote it's no command.
  await render([{ path: "a.ts", start: 1, lines: ["x"] }]);
  expect(joins(children)).toBe(true);
});

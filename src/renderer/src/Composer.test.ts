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
async function render(quotes: object[] = []) {
  vi.stubGlobal("window", { nimis: { sendMessage }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  const { Composer } = await import("./Composer");
  renderToStaticMarkup(createElement(Composer, { threadId: "t", provider: "claude", permissionMode: "auto", effort: "medium", model: null, sessionId: "s", queue: null, quotes, removeQuotes() {},
    busy: true, joinsTurn: true, settingUp: false, waiting: false, canSend: true, placeholder: "", textareaRef: createRef(), voice: false, readAloud: false, assistant: false, dropZone: createRef() } as never));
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

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { ThreadQueue } from "@shared/types";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSend } from "./ComposerSend";
import { joinsTurn, QUEUE_LATER, queueLaterKeys, queuesForLater } from "./queueLater";

const render = (joins: boolean, hasText: boolean) => renderToStaticMarkup(createElement(TooltipProvider, null,
  createElement(PromptInput, { onSubmit: () => {}, children: createElement(ComposerSend, { queue: null, keepStop: false, threadId: "t", busy: true, joinsTurn: joins, sending: false, canSend: true, hasText }) })));

it("offers to queue a draft only while a turn would take it instead, and says what Send does", () => {
  const button = `name="${QUEUE_LATER}"`;
  expect(render(true, true)).toContain(button);
  expect(render(true, true)).toContain('aria-label="Send to the current turn"');
  expect(render(true, false)).not.toContain(button);
  expect(render(false, true)).not.toContain(button);
  expect(render(false, true)).toContain('aria-label="Send"');
});

it("knows when a message waits in the queue anyway", () => {
  const queue = (paused: string | null, ...origins: object[]) => ({ threadId: "t", paused, items: origins.map((origin) => ({ origin })) }) as unknown as ThreadQueue;
  expect([joinsTurn(true, null), joinsTurn(true, queue(null)), joinsTurn(true, queue(null, { resends: "a" }))]).toEqual([true, true, true]);
  expect([joinsTurn(false, null), joinsTurn(true, queue("Paused")), joinsTurn(true, queue(null, {}, { current: true })), joinsTurn(true, queue(null, { dashboard: [] }))]).toEqual([false, false, false, false]);
});

it("tells the queue button's submit from Send's", () => {
  const submit = (name: string | null) => queuesForLater({ submitter: name === null ? null : { getAttribute: () => name } } as unknown as Event);
  expect([submit(QUEUE_LATER), submit(""), submit(null)]).toEqual([true, false, false]);
  expect([queueLaterKeys(true), queueLaterKeys(false)]).toEqual(["⌥Return", "Alt+Enter"]);
});

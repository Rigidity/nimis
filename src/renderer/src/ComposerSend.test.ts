import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { USER_PAUSE } from "@shared/types";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSend } from "./ComposerSend";
import { QUEUE_LATER, queueLater, queueLaterKeys, queuesForLater } from "./queueLater";

const render = (busy: boolean, hasText: boolean, paused: string | null = null) => renderToStaticMarkup(createElement(TooltipProvider, null,
  createElement(PromptInput, { onSubmit: () => {}, children: createElement(ComposerSend, { queue: { threadId: "t", items: [], paused }, keepStop: false, threadId: "t", busy, sending: false, canSend: true, hasText }) })));

it("offers to queue a draft only while a turn could take it instead", () => {
  const button = `name="${QUEUE_LATER}"`;
  expect(render(true, true)).toContain(button);
  expect(render(true, true)).toContain('aria-label="Send"');
  // With nothing written, no turn, or a queue that holds everything, there's no choice to make.
  for (const html of [render(true, false), render(false, true), render(true, true, USER_PAUSE)]) expect(html).not.toContain(button);
});

it("queues only when that button sent it", () => {
  expect(queuesForLater({ submitter: { name: QUEUE_LATER } })).toBe(true);
  for (const event of [{}, { submitter: null }, { submitter: { name: "" } }]) expect(queuesForLater(event)).toBe(false);
  const requestSubmit = vi.fn();
  const form = (button: object | null) => ({ querySelector: () => button, requestSubmit }) as never;
  expect([queueLater(null), queueLater(form(null)), queueLater(form({ disabled: true }))]).toEqual([false, false, false]);
  expect(requestSubmit).not.toHaveBeenCalled();
  const button = { disabled: false };
  expect(queueLater(form(button))).toBe(true);
  expect(requestSubmit).toHaveBeenCalledExactlyOnceWith(button);
  expect([queueLaterKeys(true), queueLaterKeys(false)]).toEqual(["⌥Return", "Alt+Enter"]);
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { ThreadQueue } from "@shared/types";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSend } from "./ComposerSend";
import { joinsTurn, QUEUE_LATER } from "./queueLater";

beforeEach(() => void vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) }));

const render = (joins: boolean, hasText: boolean) => renderToStaticMarkup(createElement(TooltipProvider, null,
  createElement(PromptInput, { onSubmit: () => {}, children: createElement(ComposerSend, { queue: null, keepStop: false, threadId: "t", busy: true, joinsTurn: joins, sending: false, canSend: true, hasText }) })));

it("shows a way to queue a draft only while a turn would take it instead, and says what Send does", () => {
  const button = (html: string) => html.match(new RegExp(`<button[^>]*name="${QUEUE_LATER}"[^>]*>`))?.[0];
  const hidden = /class="[^"]*(?<=[" ])hidden(?=[" ])/;
  expect(button(render(true, true))).not.toMatch(hidden);
  expect(render(true, true)).toContain('aria-label="Send to the current turn"');
  expect(button(render(true, false))).toBeUndefined();
  // Alt+Enter still finds it.
  expect(button(render(false, true))).toMatch(hidden);
  expect(render(false, true)).toContain('aria-label="Send"');
});

it("knows when a message waits in the queue anyway", () => {
  const queue = (paused: string | null, ...origins: object[]) => ({ threadId: "t", paused, items: origins.map((origin) => ({ origin })) }) as unknown as ThreadQueue;
  expect([joinsTurn(true, null), joinsTurn(true, queue(null)), joinsTurn(true, queue(null, { resends: "a" }))]).toEqual([true, true, true]);
  expect([joinsTurn(false, null), joinsTurn(true, queue("Paused")), joinsTurn(true, queue(null, {}, { current: true })), joinsTurn(true, queue(null, { dashboard: [] }))]).toEqual([false, false, false, false]);
});

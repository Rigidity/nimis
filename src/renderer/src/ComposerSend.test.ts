import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ThreadQueue } from "@shared/types";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSend } from "./ComposerSend";
import { joinsTurn, QUEUE_LATER } from "./queueLater";

const render = (joins: boolean, hasText: boolean, queue: ThreadQueue | null = null, linked = false, sending = false) => renderToStaticMarkup(createElement(TooltipProvider, null,
  createElement(PromptInput, { onSubmit: () => {}, children: createElement(ComposerSend, { queue, keepStop: false, threadId: "t", busy: true, joinsTurn: joins, linked, sending, canSend: !sending, hasText }) })));

it("shows a way to queue a draft only while a turn would take it instead, and says what Send does", () => {
  const button = (html: string) => html.match(new RegExp(`<button[^>]*name="${QUEUE_LATER}"[^>]*>`))?.[0];
  const hidden = /class="[^"]*(?<=[" ])hidden(?=[" ])/;
  expect(button(render(true, true))).not.toMatch(hidden);
  expect(render(true, true)).toContain('aria-label="Send to the current turn"');
  expect(button(render(true, false))).toBeUndefined();
  // Alt+Enter still finds it.
  expect(button(render(false, true))).toMatch(hidden);
  expect(render(false, true)).toContain('aria-label="Queue for after this turn" title="Queue for after this turn"');
  expect(render(false, true, { threadId: "t", items: [], paused: "The turn was stopped." })).toContain('aria-label="Queue until you resume" title="Queue until you resume"');
});

it("has a button each for Steer and Queue on a linked computer's thread, and only Queue when its turn takes nothing", () => {
  /** What the buttons that send say, in order. */
  const says = (html: string) => [...html.matchAll(/<button([^>]*type="submit"[^>]*)>([\s\S]*?)<\/button>/g)].flatMap(([, tag, content]) =>
    (/[" ]hidden[" ]/.test(tag) || /<span class="[^"]*hidden/.test(content) ? [] : [content.replace(/<[^>]*>/g, "")]));
  expect([says(render(true, true, null, true)), says(render(false, true, null, true)), says(render(true, false, null, true))]).toEqual([["Queue", "Steer"], ["Queue"], ["Queue", "Steer"]]);
  expect(render(true, true, null, true)).toContain('aria-label="Steer the current turn"');
  expect(render(false, true, null, true)).toContain('aria-label="Queue for after this turn" title="Queue for after this turn"');
  // Both wait for something to send.
  expect(render(true, false, null, true).match(/<button[^>]*type="submit"[^>]* disabled=""/g)).toHaveLength(2);
  const paused = render(true, true, { threadId: "t", items: [], paused: "You paused the queue." }, true);
  expect(paused).toContain('aria-label="Queue until you resume"');
  expect(paused).not.toContain("Queue for after this turn");
  // Here they're as they were.
  expect(says(render(true, true))).toEqual([""]);
});

it("keeps the queue button clear of where Stop shows once the message is sent, for a double-click", () => {
  const html = render(true, true);
  expect(html.indexOf(QUEUE_LATER)).toBeLessThan(html.indexOf("Stop options"));
  // Those of a linked thread are wider, so nothing takes their place: they come last, whether there's a draft, it's being sent or it's gone.
  for (const joins of [true, false]) {
    const after = [[true, false], [true, true], [false, false]].map(([hasText, sending]) => {
      const shown = render(joins, hasText!, null, true, sending);
      expect(/aria-label="Stop(?! options)/.test(shown)).toBe(!hasText || sending);
      return shown.slice(shown.indexOf("Stop options")).replaceAll(' disabled=""', "").replace(/[\s\S]*?<\/button>/, "").replace(/ id="[^"]*"/g, "");
    });
    expect(after[0]).toContain(joins ? "Steer" : "Queue");
    // On a narrow page neither wraps without the other, which would leave Stop where Queue was.
    expect(after[0]).toMatch(/^<\/div><div class="flex items-center"><button[^>]*queue-later[\s\S]*(Steer|Queue)<\/button><\/div>/);
    expect(new Set(after).size).toBe(1);
  }
});

it("knows when a message waits in the queue anyway", () => {
  const queue = (paused: string | null, ...origins: object[]) => ({ threadId: "t", paused, items: origins.map((origin) => ({ origin })) }) as unknown as ThreadQueue;
  const joins = (thread: object, q: ThreadQueue | null = null, compacting = false) => joinsTurn({ status: "running", permissionMode: "auto", ...thread } as Thread, compacting, q);
  expect([joins({}), joins({ activeSettings: { permissionMode: "auto" } }), joins({}, queue(null)), joins({}, queue(null, { resends: "a" }))]).toEqual([true, true, true, true]);
  expect([joins({}, queue("Paused")), joins({}, queue(null, {}, { current: true })), joins({}, queue(null, { dashboard: [] })), joins({}, { ...queue(null), ownTurns: true })]).toEqual([false, false, false, false]);
  // Nor while it compacts or waits for an answer, or before a new permission mode applies.
  expect([joins({ status: "idle" }), joins({ status: "awaiting-approval" }), joins({}, null, true), joins({ permissionChange: {} }), joins({ activeSettings: { permissionMode: "bypassPermissions" } })]).toEqual([false, false, false, false, false]);
});

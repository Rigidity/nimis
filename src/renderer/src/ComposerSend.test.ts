import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Thread, ThreadQueue } from "@shared/types";
import { PromptInput } from "@/components/ai-elements/prompt-input";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSend } from "./ComposerSend";
import { joinsTurn, runningActions } from "./composerActions";

const render = (joins: boolean, hasText: boolean, queue: ThreadQueue | null = null, preferred: "queue" | "steer" = "steer", sending = false) => renderToStaticMarkup(createElement(TooltipProvider, null,
  createElement(PromptInput, { onSubmit: () => {}, children: createElement(ComposerSend, { queue, keepStop: false, threadId: "t", actions: runningActions(preferred, joins), sending, canSend: !sending, hasText }) })));

it.each(["steer", "queue"] as const)("labels both actions and shortcuts with %s as primary, and only Queue when steering is unavailable", (preferred) => {
  const html = render(true, true, null, preferred);
  const names = [...html.matchAll(/<button[^>]*type="submit"[^>]*aria-keyshortcuts="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)]
    .map(([, key, body]) => [key, body.replace(/<[^>]*>/g, "")]);
  expect(names).toEqual([["Alt+Enter", preferred === "steer" ? "Queue" : "Steer"], ["Enter", preferred === "steer" ? "Steer" : "Queue"]]);
  expect(html).toContain('aria-label="Steer the current turn"');
  expect(html).toContain('aria-label="Queue for after this turn"');
  expect(render(true, false, null, preferred).match(/<button[^>]*type="submit"[^>]* disabled=""/g)).toHaveLength(2);
  const paused = render(false, true, { threadId: "t", items: [], paused: "You paused the queue." }, preferred);
  expect(paused).toContain('aria-label="Queue until you resume"');
  expect(paused).toContain('aria-keyshortcuts="Enter Alt+Enter"');
  expect(paused).toContain('name="queue"');
  expect(paused).not.toMatch(/Steer|Queue for after/);
});

it("keeps both buttons together and clear of Stop across a double-click", () => {
  for (const joins of [true, false]) {
    const after = [[true, false], [true, true], [false, false]].map(([hasText, sending]) => {
      const shown = render(joins, hasText!, null, "steer", sending);
      expect(/aria-label="Stop(?! options)/.test(shown)).toBe(!hasText || sending);
      return shown.slice(shown.indexOf("Stop options")).replaceAll(' disabled=""', "").replace(/[\s\S]*?<\/button>/, "").replace(/ id="[^"]*"/g, "");
    });
    expect(after[0]).toContain(joins ? "Steer" : "Queue");
    // On a narrow page neither wraps without the other, which would leave Stop where Queue was.
    expect(after[0]).toMatch(/^<\/div><div class="flex items-center"><button[^>]*type="submit"[\s\S]*(Steer|Queue)<\/button><\/div>/);
    expect(new Set(after).size).toBe(1);
  }
});

it("knows when a message waits in the queue anyway", () => {
  const queue = (paused: string | null, ...origins: object[]) => ({ threadId: "t", paused, items: origins.map((origin) => ({ origin })) }) as unknown as ThreadQueue;
  const joins = (thread: object, q: ThreadQueue | null = null, compacting = false) => joinsTurn({ status: "running", permissionMode: "auto", ...thread } as Thread, compacting, q);
  expect([joins({}), joins({ activeSettings: { permissionMode: "auto" } }), joins({}, queue(null)), joins({}, queue(null, { resends: "a" }))]).toEqual([true, true, true, true]);
  expect([joins({}, queue("Paused")), joins({}, queue(null, {}, { current: true })), joins({}, queue(null, { dashboard: [] })), joins({}, { ...queue(null), ownTurns: true })]).toEqual([false, false, false, false]);
  // Nor while it compacts or waits for an answer, or before a new permission mode applies.
  expect([joins({ resumeWait: "busy" }), joins({ status: "idle" }), joins({ status: "awaiting-approval" }), joins({}, null, true), joins({ permissionChange: {} }), joins({ activeSettings: { permissionMode: "bypassPermissions" } })]).toEqual([false, false, false, false, false, false]);
});

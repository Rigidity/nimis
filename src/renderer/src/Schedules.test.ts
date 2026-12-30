import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { existingAccount, type ProviderAccount } from "@shared/accounts";
import type { Schedule, Settings, Thread } from "@shared/types";
import { drafts, DraftStore, openDraftKey, scheduleDraftKey } from "./drafts";
import { readForm, writeForm } from "./keptForm";
import { newSlot, ScheduleCard, SchedulesView } from "./Schedules";
import { dropBriefings, NEW_THREAD, newDraft } from "./scheduleDraft";

const settings = { defaultModel: "claude-opus-5-5", defaultPermissionMode: "auto", defaultEffort: "medium", providers: ["claude"] } as Settings;

beforeEach(() => {
  for (const slot of ["new", "new:Evening briefing"]) drafts.set(scheduleDraftKey(slot), "");
  drafts.set(openDraftKey("schedules"), "");
});

it("opens what was typed after an older version's briefing button from New schedule, once a new one isn't begun", () => {
  expect(newSlot()).toBe("new");
  drafts.set(scheduleDraftKey("new:Evening briefing"), "typed");
  expect(newSlot()).toBe("new:Evening briefing");
  drafts.set(scheduleDraftKey("new"), "typed");
  expect(newSlot()).toBe("new");
});

it("shows a briefing form that was open as an ordinary new schedule", () => {
  vi.stubGlobal("window", { nimis: {} });
  const initial = newDraft("p", settings);
  drafts.set(scheduleDraftKey("new:Evening briefing"), writeForm({ ...initial, briefing: true }, { ...initial, briefing: true, name: "Evening briefing", prompt: "Only what changed in the docs" }, true));
  drafts.set(openDraftKey("schedules"), "new:Evening briefing");
  const html = renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(SchedulesView, {
    templates: [], templatesLoaded: true, projects: [], threads: [], settings, defaultProjectId: "p", openThread: () => {},
  }) }));
  vi.unstubAllGlobals();
  expect(html).toContain("Only what changed in the docs");
  expect(html).toContain('value="Evening briefing"');
});

it("drops the Briefing box from every kept form, and starts a new thread from one it was ticked in, whatever thread was picked before", () => {
  const items = new Map<string, string>();
  const store = new DraftStore(() => ({
    get length() { return items.size; }, key: (i) => [...items.keys()][i] ?? null,
    getItem: (key) => items.get(key) ?? null, setItem: (key, value) => void items.set(key, value), removeItem: (key) => void items.delete(key),
  }));
  const initial = newDraft("p", settings);
  const keep = (slot: string, briefing?: boolean) =>
    store.set(scheduleDraftKey(slot), writeForm(initial, { ...initial, target: "t", prompt: "typed", ...(briefing !== undefined && { briefing }) }, true));
  keep("new:Morning briefing", true);
  keep("saved", true);
  keep("new", false);
  keep("plain");
  store.set("thread:t", "{\"fields\":{\"briefing\":true}}");
  store.set(scheduleDraftKey("broken"), "{");
  dropBriefings(store);
  const read = (slot: string) => readForm(initial, store.get(scheduleDraftKey(slot)));
  for (const slot of ["new:Morning briefing", "saved"]) expect(read(slot)).toEqual({ ...initial, prompt: "typed", target: NEW_THREAD });
  for (const slot of ["new", "plain"]) expect(read(slot)).toEqual({ ...initial, prompt: "typed", target: "t" });
  expect(store.get("thread:t")).toBe("{\"fields\":{\"briefing\":true}}");
  expect(store.get(scheduleDraftKey("broken"))).toBe("{");
});

function card(lastError: string | null, patch: Partial<Schedule> = {}, threads: Thread[] = [], accounts?: ProviderAccount[]) {
  const schedule = { id: "s", name: "Follow up", when: { kind: "once", at: 1 }, prompt: "check",
    route: { delivery: "assistant", primaryId: "a" }, nextRunAt: null, lastRunAt: null, lastError, ...patch } as Schedule;
  return renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(ScheduleCard, {
    schedule, threads, accounts, projects: [], openThread: () => {}, onEdit: () => {},
  }) }));
}

it("allows a checked retry of a known skip but locks an uncertain delivery", () => {
  const runButton = (html: string) => html.match(/<button[^>]*aria-label="Run now"[^>]*>/)?.[0];
  const skipped = card("Skipped: its thread is hidden from the computer that scheduled this.");
  expect(skipped).toContain(">Skipped<");
  expect(card("Skipped: hidden", { when: { kind: "cron", cron: "@daily" }, lastRunAt: Date.now(), nextRunAt: Date.now() + 60000 })).toContain("Last attempted");
  expect(runButton(skipped)).toBeDefined();
  expect(runButton(skipped)).not.toContain('disabled=""');
  for (const paused of [true, false]) {
    const uncertain = card("Delivery unconfirmed. Check the thread before scheduling again.", { paused, lastRunAt: Date.now() });
    expect(uncertain).toContain(">Unconfirmed<");
    expect(uncertain).toContain("Last attempted");
    expect(runButton(uncertain)).toContain('disabled=""');
  }
});

it("offers a direct send for timed attention prompts and explains the idle requirement after recovery", () => {
  const queued = { queuedThreadId: "t", queuedAttentionId: "m", threadId: "t",
    route: { delivery: "thread", condition: "attention", primaryId: "a" } as Schedule["route"] };
  expect(card(null, queued)).toContain("Send queued prompt");
  const idle = card(null, { ...queued, when: { kind: "idle" } });
  expect(idle).not.toContain("Send queued prompt");
  expect(idle).toContain("resumed queues");
});

it("links back to a settled creator until a queued one-off is sent", () => {
  const creator = { id: "c", title: "Planning", settledAt: 1 } as Thread;
  const html = card(null, { route: undefined, creatorId: creator.id, threadId: "t", queuedThreadId: "t" }, [creator]);
  expect(html).toContain("Unsettle the creator");
  expect(html).toContain("Planning");
  expect(html).toContain("resume the recipient");
  expect(html).not.toContain("Choose Run now");
});

it("names the account it was given, and why that can't be used", () => {
  const work: ProviderAccount = { ...existingAccount("claude"), key: "claude:work", label: "Work" };
  const meta = (accounts: ProviderAccount[], account?: ProviderAccount["key"], over: Partial<Schedule> = {}) => card(null, { route: undefined, threadId: null, nextRunAt: Date.now() + 60_000, workspace: "local", account, ...over }, [], accounts).replace(/<[^>]*>/g, "").replaceAll("&#x27;", "'");
  expect(meta([existingAccount("claude"), work])).not.toContain("Claude Code");
  expect(meta([existingAccount("claude"), work], work.key)).toMatch(/new local thread · Claude Code \(Work\)(?!:|,)/);
  expect(meta([existingAccount("claude"), { ...work, off: true }], work.key)).toContain("Claude Code (Work): turned off, so this won't run");
  expect(meta([existingAccount("claude"), { ...work, off: true }], work.key)).toContain("Next try");
  // It has run already, and won't again.
  expect(meta([existingAccount("claude"), { ...work, off: true }], work.key, { nextRunAt: null })).not.toMatch(/won't run|Next/);
  expect(meta([existingAccount("claude")], work.key)).toContain("Claude Code (removed account), so this won't run");
  // Nobody picked it, but it stays on the account of the thread that set it up.
  expect(meta([existingAccount("claude"), work], undefined, { staysOn: work.key })).toMatch(/· Claude Code \(Work\)(?!:|,)/);
  const unticked = [{ ...existingAccount("claude"), automatic: false }, { ...work, automatic: false }];
  expect(meta(unticked)).toContain("Automatic: no account is ready, so this won't run");
  expect(meta(unticked, undefined, { threadId: "t" })).not.toContain("won't run");
});

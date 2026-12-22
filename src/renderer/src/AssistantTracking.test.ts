import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Project, Thread } from "@shared/types";
import { TrackingLists, watchedRows } from "./AssistantTracking";

const thread = (id: string, extra: Partial<Thread> = {}) => ({ id, title: `Title ${id}`, status: "idle", projectId: "p", settledAt: null, snoozedUntil: null, ...extra }) as Thread;
const here = vi.fn(), there = vi.fn();
const nav = {
  threads: [thread("a", { status: "running" }), thread("b"), thread("settled", { settledAt: 1 })], tasks: {}, projects: [{ id: "p", name: "web" } as Project], open: here,
  elsewhere: [
    { where: "Studio", threads: [thread("s1"), thread("s2", { status: "awaiting-approval" })], tasks: { s1: { subagents: 1, otherTasks: 0 } }, open: there },
    { where: "Laptop", known: [{ id: "l1", title: "Offline work" }] },
  ],
};
const paired = [{ threadId: "s1", device: "Studio" }, { threadId: "s2", device: "Studio" }, { threadId: "l1", device: "Laptop" }, { threadId: "gone", device: "Mini" }];

/** The popover's text, with spaces between its parts collapsed. */
function shown(props: Partial<Parameters<typeof TrackingLists>[0]>) {
  const html = renderToStaticMarkup(createElement(TrackingLists, { checklist: [], failed: false, watched: watchedRows([], [], nav), retry() {}, close() {}, ...props }));
  return { html, text: html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() };
}

it("lists watched threads here and on linked Macs by state, and opens each where it is", () => {
  const { groups, away, count } = watchedRows(["a", "b", "missing", "settled"], paired, nav);
  expect(groups.map(([label, rows]) => [label, rows.map((r) => [r.thread.id, r.place])])).toEqual([
    ["Waiting for input", [["s2", "on Studio"]]],
    // A linked Mac's idle thread with a sub-agent still running isn't finished.
    ["Running", [["a", "web"], ["s1", "on Studio"]]],
    ["Finished", [["b", "web"]]],
  ]);
  expect(away).toEqual([{ id: "l1", title: "Offline work", device: "Laptop" }, { id: "gone", title: undefined, device: "Mini" }]);
  expect(count).toBe(6);
  for (const [, rows] of groups) for (const r of rows) r.open(r.thread.id);
  expect(there.mock.calls).toEqual([["s2"], ["s1"]]);
  expect(here.mock.calls).toEqual([["a"], ["b"]]);
});

it("shows items and threads, with nothing to open for a thread on a Mac that can't be read", () => {
  const { html, text } = shown({ checklist: [{ id: 1, text: "web: <b>release</b> notes", createdAt: 0 }], watched: watchedRows(["a"], paired.slice(2), nav) });
  expect(text).toBe("Checklist web: &lt;b&gt;release&lt;/b&gt; notes To change an item, tell the assistant. Watching Running Title a web Status unavailable Offline work on Laptop A thread on Mini");
  expect(html.match(/<button/g)).toHaveLength(1);
});

it("tells apart nothing tracked, still loading, and a failed read", () => {
  expect(shown({}).text).toBe("Checklist Nothing on its checklist. Watching Not watching any threads.");
  expect(shown({ checklist: null }).text).toContain("Loading…");
  const failed = shown({ checklist: null, failed: true, watched: watchedRows(["a"], [], nav) }).text;
  expect(failed).toContain("Couldn&#x27;t load all of this. Try again");
  expect(failed).toContain("Title a");
});

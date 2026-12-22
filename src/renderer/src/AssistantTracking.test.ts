import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { AssistantTracking as Tracking } from "@shared/checklist";
import type { Project, Thread } from "@shared/types";
import { AssistantTracking, TrackingLists, watchedRows } from "./AssistantTracking";
import { ThreadNavContext } from "./ThreadRefs";
import { ThreadStatusIcon } from "./ThreadStatusIcon";

const read = vi.hoisted(() => ({ tracking: null as Tracking | null }));
vi.mock("./state", () => ({ useAssistantTracking: () => read.tracking }));
afterEach(() => vi.clearAllMocks());

const thread = (id: string, extra: Partial<Thread> = {}) => ({ id, title: `Title ${id}`, status: "idle", projectId: "p", settledAt: null, snoozedUntil: null, ...extra }) as Thread;
const here = vi.fn(), there = vi.fn();
const agent = { subagents: 1, otherTasks: 0 };
const nav = {
  threads: [thread("a", { status: "running" }), thread("b"), thread("c")], tasks: { c: agent }, projects: [{ id: "p", name: "web" } as Project], open: here,
  elsewhere: [
    { where: "Studio", threads: [thread("s1"), thread("s2", { status: "awaiting-approval" }), thread("s3", { settledAt: 1 })], tasks: { s1: agent }, open: there },
    { where: "Laptop", known: [{ id: "l1", title: "Offline work" }] },
  ],
};
const paired = [["s1", "Studio"], ["s2", "Studio"], ["s3", "Studio"], ["l1", "Laptop"], ["gone", "Mini"]].map(([threadId, device]) => ({ threadId, device }));
const item = { id: 1, text: "web: <b>release</b> notes", createdAt: 0 };
const text = (node: ReactElement) => renderToStaticMarkup(node).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const lists = (props: Partial<Parameters<typeof TrackingLists>[0]>) => TrackingLists({ checklist: [], watched: watchedRows([], [], nav), close() {}, ...props });

/** The buttons in an element tree, unrendered. */
function buttons(node: ReactNode): ReactElement<{ title: string; onClick: () => void }>[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  return [...(node.type === "button" ? [node as never] : []), ...buttons(node.props.children)];
}

it("lists watched threads here and on linked Macs by state", () => {
  const { groups, away, count } = watchedRows(["a", "b", "c", "missing"], paired, nav);
  expect(groups.map(([label, rows]) => [label, rows.map((r) => [r.thread.id, r.place])])).toEqual([
    ["Waiting for input", [["s2", "on Studio"]]],
    // Idle threads with a sub-agent still running aren't finished, here or there.
    ["Running", [["a", "web"], ["c", "web"], ["s1", "on Studio"]]],
    ["Finished", [["b", "web"]]],
    ["Settled", [["s3", "on Studio"]]],
  ]);
  expect(away).toEqual([{ id: "l1", title: "Offline work", device: "Laptop" }, { id: "gone", title: undefined, device: "Mini" }]);
  expect(count).toBe(8);
  // A phone isn't told what a linked Mac's idle thread still runs, so it doesn't call it finished.
  const [{ tasks: _tasks, ...basic }] = nav.elsewhere;
  expect(watchedRows([], paired.slice(0, 2), { ...nav, elsewhere: [basic as typeof nav.elsewhere[0]] }).groups.map(([label, rows]) => [label, rows.map((r) => r.thread.id)]))
    .toEqual([["Waiting for input", ["s2"]], ["Idle", ["s1"]]]);
});

it("gives each row its thread's own status icon", () => {
  const html = renderToStaticMarkup(lists({ watched: watchedRows(["c"], [], nav) }));
  expect(html).toContain(renderToStaticMarkup(createElement(ThreadStatusIcon, { indicator: "pending" })));
});

it("opens a thread where it is and closes the view, with nothing to open on a Mac that can't be read", () => {
  const close = vi.fn();
  const tree = lists({ checklist: [item], watched: watchedRows(["a"], [paired[1], ...paired.slice(3)], nav), close });
  expect(text(tree)).toBe("Checklist web: &lt;b&gt;release&lt;/b&gt; notes To change an item, tell the assistant. Watching Waiting for input Title s2 on Studio Running Title a web Status unavailable Offline work on Laptop A thread on Mini");
  const rows = buttons(tree);
  expect(rows.map((b) => b.props.title)).toEqual(["Title s2", "Title a"]);
  for (const row of rows) row.props.onClick();
  expect([there.mock.calls, here.mock.calls, close.mock.calls.length]).toEqual([[["s2"]], [["a"]], 2]);
});

it("says there's nothing only once it knows", () => {
  expect(text(lists({}))).toBe("Checklist Nothing on its checklist. Watching Not watching any threads.");
  expect(text(lists({ checklist: null }))).toBe("Checklist Loading… Watching Loading…");
  expect(text(lists({ checklist: null, watched: watchedRows(["a"], [], nav) }))).toBe("Checklist Loading… Watching Running Title a web");
});

it("counts the checklist and every watch in the header once they're read", () => {
  const header = () => text(createElement(ThreadNavContext.Provider, { value: nav }, createElement(AssistantTracking, { thread: thread("assistant", { watchedThreadIds: ["a", "b"] }) })));
  expect(header()).toBe("Checklist · Watching");
  read.tracking = { checklist: [item], paired };
  expect(header()).toBe("Checklist 1 · Watching 7");
});

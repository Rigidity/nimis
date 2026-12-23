import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import type { ReviewEntry } from "@shared/reviewQueue";
import { NO_PROJECT, type Project, type Thread, type ThreadLink } from "@shared/types";
import { openChanges, useOpenChanges } from "./openChanges";
import { ReviewList, ReviewQueue } from "./ReviewQueue";

vi.mock("react", async (importOriginal) => ({ ...await importOriginal<typeof import("react")>(), useEffect: (effect: () => () => void) => void cleanup.push(effect()), useRef: (current: unknown) => ({ current }),
  useState: (initial: unknown) => (states.push(initial), [held.state ?? initial, (value: unknown) => held.sets.push(value)]) }));
const held = vi.hoisted(() => ({ state: undefined as unknown, sets: [] as unknown[] }));
const states = vi.hoisted(() => [] as unknown[]);
const read = vi.hoisted(() => ({ entries: [] as ReviewEntry[] }));
vi.mock("./state", () => ({ useReviewQueue: () => read.entries }));
const cleanup = vi.hoisted(() => [] as (() => void)[]);
afterEach(() => { for (const off of cleanup.splice(0)) off(); read.entries = []; held.state = undefined; held.sets.length = 0; vi.unstubAllGlobals(); });

const link = (extra: Partial<ThreadLink> = {}) => ({ kind: "github-pr", ref: "acme/app#12", state: "open", updatedAt: 1,
  pr: { checks: "failing", review: "approved", conflicts: false, unresolved: 0 }, ...extra }) as ThreadLink;
const thread = (id: string, extra: Partial<Thread> = {}) => ({ id, title: `Title ${id}`, projectId: "p", links: [], settledAt: null, ...extra }) as unknown as Thread;
const entry = (id: number, extra: Partial<ReviewEntry> = {}): ReviewEntry => ({ id, threadId: "a", pr: null, action: `Action ${id}`, changed: "The parser",
  tested: "Unit tests", unsure: null, authorId: "a", updatedAt: 0, ...extra });
const render = (entries: ReviewEntry[], threads: Thread[]) => renderToStaticMarkup(createElement(ReviewList, { entries, threads,
  projects: [{ id: "p", name: "web" } as Project], onOpen() {} }));
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

it("shows entries in the agents' order, whatever their PRs say, with the first one open", () => {
  const html = render([entry(2), entry(1, { pr: "acme/app#12", unsure: "The <b>error</b> path", authorId: "lead" })],
    [thread("a", { links: [link()] }), thread("lead")]);
  expect(text(html)).toMatch(/Action 2 .*Written by this thread .*Action 1 /);
  expect(html.match(/<details[^>]*>/g)!.map((d) => d.includes(" open"))).toEqual([true, false]);
  expect(text(html)).toMatch(/Title a · web Changed The parser Tested Unit tests Look closely The &lt;b&gt;error&lt;\/b&gt; path Written by Title lead/);
  expect(html).toContain('href="https://github.com/acme/app/pull/12"');
  expect(html).toContain('aria-label="Checks failed"');
  expect(html).toContain('aria-label="Dismiss “Action 2”"');
});

it("keeps an entry open or closed when others move around it", () => {
  held.state = true;
  expect(render([entry(2), entry(1)], [thread("a")]).match(/<details[^>]*>/g)!.map((d) => d.includes(" open"))).toEqual([true, true]);
  // What's held follows the entry, not its place.
  const list = ReviewList({ entries: [entry(2), entry(1)], threads: [], projects: [], onOpen() {} });
  const keys = (node: ReactNode): (string | null)[] => Array.isArray(node) ? node.flatMap(keys) : !isValidElement(node) ? [] : typeof node.type === "function" ? [node.key] : keys((node.props as { children?: ReactNode }).children);
  expect(keys(list)).toEqual(["2", "1"]);
});

it("offers only what an entry's thread has", () => {
  expect(text(render([entry(1)], [thread("a")]))).toContain("Open thread Changes");
  for (const extra of [{ assistant: true }, { projectId: NO_PROJECT }, { workspace: "worktree", worktreePath: null }] as const) {
    expect(text(render([entry(1)], [thread("a", extra)]))).toMatch(/Open thread(?! Changes)/);
  }
  // A deleted thread leaves the note and the PR.
  const gone = render([entry(1, { threadId: null, authorId: null, pr: "acme/app#12" })], []);
  expect(text(gone)).toMatch(/Deleted thread .*Written by a deleted thread acme\/app#12/);
  expect(text(gone)).not.toContain("Open thread");
});

it("opens a thread's changes once, on screen now or when it's next opened", () => {
  const a = vi.fn(), b = vi.fn();
  useOpenChanges("a", a);
  openChanges("b");
  expect(a).not.toHaveBeenCalled();
  useOpenChanges("b", b);
  expect(b).toHaveBeenCalledOnce();
  openChanges("a");
  openChanges("a");
  expect(a).toHaveBeenCalledTimes(2);
  // Already shown, so opening the thread again doesn't show them again.
  useOpenChanges("b", b);
  expect(b).toHaveBeenCalledOnce();
  // A view that's gone doesn't take the request from the one that opens next.
  for (const off of cleanup.splice(0)) off();
  const next = vi.fn();
  openChanges("a");
  // Nor does one that isn't ready.
  useOpenChanges(null, a);
  useOpenChanges("a", next);
  expect(a).toHaveBeenCalledTimes(2);
  expect(next).toHaveBeenCalledOnce();
});

/** Presses the button with this label or text in the first entry, rendering just enough to reach its handler. */
function press(node: ReactNode, name: string): boolean {
  if (Array.isArray(node)) return node.some((child) => press(child, name));
  if (!isValidElement(node)) return false;
  const { type, props } = node as ReactElement<{ children?: ReactNode; onClick?: () => void; "aria-label"?: string }>;
  if (props.onClick && (props["aria-label"] ?? text(renderToStaticMarkup(node))) === name) return props.onClick(), true;
  return press(typeof type === "function" && ["Entry", "ReviewList", "QueuePopover"].includes(type.name) ? (type as (p: unknown) => ReactNode)(props) : props.children, name);
}

it("opens the entry's thread, and dismisses it", () => {
  const dismissReviewEntry = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { dismissReviewEntry } });
  const onOpen = vi.fn();
  const list = ReviewList({ entries: [entry(4, { authorId: "lead" })], threads: [thread("lead"), thread("a")], projects: [], onOpen });
  expect(press(list, "Open thread")).toBe(true);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("a");
  expect(press(list, "Dismiss “Action 4”")).toBe(true);
  expect(dismissReviewEntry).toHaveBeenCalledExactlyOnceWith(4);
});

it("closes and opens the thread and then its changes from the top bar", () => {
  read.entries = [entry(1)];
  const onOpen = vi.fn(), show = vi.fn();
  expect(press(ReviewQueue({ threads: [thread("a")], projects: [], onOpen }), "Changes")).toBe(true);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith("a");
  expect(held.sets).toEqual([false]);
  useOpenChanges("a", show);
  expect(show).toHaveBeenCalledOnce();
});

it("forgets that it was open once it's empty, so the next entry doesn't open it", () => {
  // Only the popover, which an empty queue unmounts, may hold state.
  states.length = 0;
  for (read.entries of [[entry(1)], [], [entry(2)]]) ReviewQueue({ threads: [], projects: [], onOpen() {} });
  expect(states).toEqual([]);
});

it("has a button in the top bar only while there's something to review, even with every thread deleted", () => {
  const bar = () => text(renderToStaticMarkup(createElement(ReviewQueue, { threads: [], projects: [], onOpen() {} })));
  expect(bar()).toBe("");
  read.entries = [entry(1, { threadId: null }), entry(2, { threadId: null })];
  expect(bar()).toBe("2 to review");
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import type { DesktopState } from "@shared/desktop";
import { findThread, linkedThreads, ThreadChip, ThreadNavContext } from "./ThreadRefs";

const thread = (id: string, title: string) => ({ id, title, status: "idle" }) as Thread;

/** A chip's text, with the spaces between its parts collapsed, and its tooltip. */
function chip(threadId: string) {
  const html = renderToStaticMarkup(createElement(ThreadNavContext.Provider, {
    value: { threads: [thread("here", "Local work")], tasks: {}, projects: [], open: () => {},
      elsewhere: [{ threads: [thread("there", "Paired lead")], where: "Studio · 1234abcd", open: () => {} },
        { known: [{ id: "away", title: "Offline worker" }], where: "Laptop · 9876fedc" }] },
  }, createElement(ThreadChip, { threadId })));
  return { text: html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(), title: html.match(/title="([^"]*)"/)?.[1] };
}

describe("ThreadChip", () => {
  it("names a thread on a linked Mac with where it is, rather than as deleted", () => {
    expect(chip("here")).toEqual({ text: "Local work", title: "Open &quot;Local work&quot;" });
    expect(chip("there")).toEqual({ text: "Paired lead on Studio · 1234abcd", title: "Open &quot;Paired lead&quot; on Studio · 1234abcd" });
    expect(chip("gone")).toEqual({ text: "a deleted thread", title: "Thread gone" });
  });

  it("names a thread on an offline linked Mac by the title it last listed, without opening it", () => {
    expect(chip("away")).toEqual({ text: "Offline worker on Laptop · 9876fedc (offline)", title: "&quot;Offline worker&quot; on Laptop · 9876fedc, which is offline" });
    const html = renderToStaticMarkup(createElement(ThreadNavContext.Provider, {
      value: { threads: [], tasks: {}, projects: [], open: () => {}, elsewhere: [{ known: [{ id: "away", title: "Offline worker" }], where: "Laptop" }] },
    }, createElement(ThreadChip, { threadId: "away" })));
    expect(html).not.toContain("<button");
  });

  it("opens a linked Mac's thread there, and prefers this Mac's thread with the same id", () => {
    const here = vi.fn(), there = vi.fn();
    const nav = { threads: [thread("both", "Local")], tasks: {}, open: here, elsewhere: [{ threads: [thread("both", "Remote"), thread("there", "Paired")], where: "Studio", open: there }] };
    const found = findThread(nav, "there")!;
    if (!("open" in found)) throw new Error("not openable");
    found.open("there");
    expect(there).toHaveBeenCalledWith("there");
    expect(here).not.toHaveBeenCalled();
    const both = findThread(nav, "both")!;
    expect(["thread" in both && both.thread.title, both.where]).toEqual(["Local", undefined]);
    // A Mac online comes before one offline that last listed the same thread.
    const known = { known: [{ id: "there", title: "Old" }, { id: "away", title: "Away" }], where: "Laptop" };
    expect(findThread({ ...nav, elsewhere: [...nav.elsewhere, known] }, "there")).toMatchObject({ where: "Studio" });
    expect(findThread({ ...nav, elsewhere: [...nav.elsewhere, known] }, "away")).toEqual({ known: { id: "away", title: "Away" }, where: "Laptop" });
    expect(findThread(nav, "gone")).toBeUndefined();
  });
});

it("takes a linked Mac's threads from its full list, a phone's basic one while current, or the titles it last listed", () => {
  const open = vi.fn();
  const peer = (extra: object) => ({ device: "d", trustId: "t", name: "Studio", online: true, ...extra }) as unknown as DesktopState;
  const at = (id: string, extra: Partial<Thread> = {}) => ({ ...thread(id, "Work"), settledAt: null, snoozedUntil: null, ...extra }) as Thread;
  const basic = (threads: Thread[], stale = false) => ({ t: { view: { projects: [], threads, approvals: [], work: [] }, stale, at: 1 } });
  const full = (threads: Thread[], tasks = {}) => peer({ directory: { threads, tasks }, known: [{ id: "a", title: "Old" }] });
  const [there] = linkedThreads([full([at("a")], { a: { subagents: 1, otherTasks: 0 } })], {}, open).elsewhere;
  expect(there).toMatchObject({ threads: [{ id: "a" }], tasks: { a: { subagents: 1 } } });
  // A phone is sent neither the directory nor old titles (see remote.ts).
  const [phone] = linkedThreads([peer({})], basic([at("a")]), open).elsewhere;
  if (!("open" in phone)) throw new Error("not openable");
  phone.open("a");
  expect(open).toHaveBeenCalledWith("a", "t", undefined);
  // One that couldn't be refreshed keeps its titles, until the Mac goes offline.
  expect(linkedThreads([peer({})], basic([at("a")], true), open).elsewhere).toEqual([{ where: "Studio", trustId: "t", known: [{ id: "a", title: "Work" }] }]);
  // Two of the same name are told apart as in the sidebar.
  expect(linkedThreads([peer({}), peer({ device: "e", trustId: "u" })], basic([at("a")]), open).elsewhere).toMatchObject([{ where: "Studio · d" }]);
  expect(linkedThreads([peer({ online: false })], basic([at("a")], true), open).elsewhere).toEqual([]);
  expect(linkedThreads([peer({ online: false, known: [{ id: "a", title: "Old" }] })], basic([at("a")]), open).elsewhere).toMatchObject([{ known: [{ title: "Old" }] }]);
  // Anything shown changes the key; a poll that brings the same doesn't.
  const key = (threads: Thread[], tasks = {}) => linkedThreads([full(threads, tasks)], {}, open).key;
  expect(key([at("a", { updatedAt: 5 })])).toBe(key([at("a")]));
  const keys = [key([at("a")]), key([at("a", { status: "running" })]), key([at("a", { settledAt: 1 })]), key([at("a", { snoozedUntil: 1 })]), key([at("a")], { a: { subagents: 1, otherTasks: 0 } }),
    key([at("a", { title: "Renamed" })]), key([at("b")]), linkedThreads([{ ...full([at("a")]), name: "Mini" }], {}, open).key,
    ...["Old", "Older"].map((title) => linkedThreads([peer({ online: false, known: [{ id: "a", title }] })], {}, open).key)];
  expect(new Set(keys).size).toBe(keys.length);
});

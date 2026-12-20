import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Thread } from "@shared/types";
import { findThread, ThreadChip, ThreadNavContext } from "./ThreadRefs";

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
    const nav = { threads: [thread("both", "Local")], open: here, elsewhere: [{ threads: [thread("both", "Remote"), thread("there", "Paired")], where: "Studio", open: there }] };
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

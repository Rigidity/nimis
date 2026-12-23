import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { PrCheck, PrDiscussion, PrThread } from "@shared/prDiscussion";
import type { PrStatus, ThreadLink } from "@shared/types";
import { OutsideMarkdown } from "./Links";
import { PairedPrNotice, PrOverview, ThreadCount, Threads } from "./PrDiscussion";
import { checkKey, checksLabel, chipVersion, cutAtThreads, feedbackLabel, feedbackMessage, placeThreads, pushedSince, selectedFeedback, showPr, threadsByFile } from "./prThreads";
import { contextRanges, reviewModel } from "./reviewModel";

const thread = (id: string, line: number | null, more: Partial<PrThread> = {}): PrThread => ({ id, path: "a.ts", side: "next", line, startLine: null, originalLine: line, wholeFile: false, outdated: false, resolved: false, hunk: "", comments: [], ...more });
const ids = (threads: PrThread[]) => threads.map((t) => t.id);

describe("placing review threads", () => {
  const before = Array.from({ length: 40 }, (_, i) => `${i + 1}\n`).join("");
  // Line 20 is replaced by two, so lines after it are numbered differently on each side.
  const model = reviewModel({ before, after: before.replace("20\n", "x\ny\n"), viewed: null, since: false, ignore: false });
  const ranges = contextRanges(model, false, {});
  const place = (threads: PrThread[], placeable = true, oldSide = true, shown = ranges) => {
    const { rows, above } = placeThreads(threads, model, shown, placeable, oldSide);
    return { rows: [...rows].map(([row, t]) => [model.rows[row], ids(t)]), above: ids(above) };
  };

  it("puts each under its line, on its own side", () => {
    expect(place([thread("new", 21), thread("old", 20, { side: "old" }), thread("context", 22), thread("again", 21)])).toEqual({
      rows: [[{ old: undefined, next: 21, change: true }, ["new", "again"]], [{ old: 20, next: 20, change: true }, ["old"]], [{ old: 21, next: 22, change: false }, ["context"]]],
      above: [],
    });
  });

  it("loses none: whole-file, gone and unshown lines go above", () => {
    const threads = [thread("file", null, { wholeFile: true }), thread("gone", null, { outdated: true }), thread("far", 2), thread("past", 999)];
    expect(place(threads)).toEqual({ rows: [], above: ["file", "gone", "far", "past"] });
    expect(place(threads, true, true, contextRanges(model, true, {})).above).toEqual(["file", "gone", "past"]);
  });

  it("trusts no line of another commit, nor old lines when comparing with what was viewed", () => {
    const threads = [thread("new", 21), thread("old", 20, { side: "old" })];
    expect(place(threads, false).above).toEqual(["new", "old"]);
    expect(place(threads, true, false).above).toEqual(["old"]);
  });

  it("cuts a range after the rows with threads, keeping every row once", () => {
    const rows = new Map([[7, [thread("b", 1)]], [4, [thread("a", 1)]], [30, [thread("elsewhere", 1)]]]);
    expect(cutAtThreads([4, 8], rows).map((p) => [p.start, p.end, ids(p.threads)])).toEqual([[4, 5, ["a"]], [5, 8, ["b"]]]);
    expect(cutAtThreads([10, 20], rows)).toEqual([{ start: 10, end: 20, threads: [] }]);
  });
});

it("finds a file's threads by either name, and those of files not in the PR", () => {
  const threads = [thread("now", 1), thread("was", 1, { path: "old.ts" }), thread("stray", 1, { path: "gone.ts" })];
  const files = [{ path: "a.ts", oldPath: "old.ts" }, { path: "b.ts", oldPath: "a.ts" }];
  const { byFile, stray } = threadsByFile(files, threads);
  expect([...byFile].map(([path, t]) => [path, ids(t)])).toEqual([["a.ts", ["now", "was"]]]);
  expect(ids(stray)).toEqual(["stray"]);
  // Nothing is lost while there are no files to put them on.
  expect(ids(threadsByFile([], threads).stray)).toEqual(["now", "was", "stray"]);
});

it("trusts a comment's line only in files of the same commit", () => {
  expect(pushedSince("abc.base", "abc")).toBe(false);
  expect(pushedSince("abc.base", "abcd")).toBe(true);
});

const check: PrCheck = { id: "1", name: "test", source: null, state: "failed", url: null, summary: "2 failed", ms: null, detail: "log" };

it("reads the logs of the failed checks it sends, and makes do with the summary", async () => {
  const send = (checks: PrCheck[], readLog: (id: string) => Promise<{ kind: "log"; text: string; cut: boolean }>) => feedbackMessage("o/r#1", { threads: [], remarks: [], checks }, "", readLog);
  const read = vi.fn(async (id: string) => ({ kind: "log" as const, text: `log of ${id}\n##[error]Exit 1`, cut: false }));
  const text = await send([check, { ...check, id: "2" }, { ...check, id: "3", detail: null, summary: "No log" }], read);
  expect(read.mock.calls).toEqual([["1"], ["2"]]);
  expect(text).toContain("log of 1\n##[error]Exit 1");
  expect(text).toContain("log of 2\n##[error]Exit 1");
  expect(text).toContain("Its summary:\n```text\nNo log\n```");
  expect(await send([check], () => Promise.reject(new Error("offline")))).toContain("Its summary:\n```text\n2 failed\n```");
});

it("sends only what's selected and still there", () => {
  const discussion: PrDiscussion = { title: "", state: "open", head: "a", review: null, threads: [thread("t", 1), thread("u", 2)], remarks: [{ id: "r", author: null, body: "", url: "", createdAt: 0 }], checks: [check, { ...check, id: "2", state: "passed" }] };
  const feedback = selectedFeedback(discussion, new Set(["t", "r", "vanished", checkKey("1"), checkKey("2")]));
  expect(feedbackLabel(feedback)).toBe("2 comments, 1 check");
  expect(feedbackLabel(selectedFeedback(discussion, new Set(["vanished"])))).toBe("");
  expect(checksLabel(discussion.checks)).toBe("1 failed · 1 passed");
});

it("reads a PR again only when its chip changes in a way that matters", () => {
  const pr: PrStatus = { head: "a", checks: "pending", failed: [], running: 1, review: null, unresolved: 0, conflicts: null };
  const version = (change: Partial<PrStatus> = {}, state: ThreadLink["state"] = "open") => chipVersion({ state, pr: { ...pr, ...change } });
  expect(version({ conflicts: false })).toBe(version());
  for (const change of [{ head: "b" }, { running: 0 }, { unresolved: 1 }, { review: "approved" as const }, { checks: "failing" as const }, { failed: [{ name: "test", url: null, summary: null }] }]) expect(version(change)).not.toBe(version());
  expect(version({}, "draft")).not.toBe(version());
  // A job that failed again when it was run again.
  const failed = (url: string) => version({ failed: [{ name: "test", url, summary: null }] });
  expect(failed("https://github.com/o/r/actions/runs/1/job/2")).not.toBe(failed("https://github.com/o/r/actions/runs/1/job/3"));
});

describe("text from GitHub", () => {
  const render = (children: string) => renderToStaticMarkup(createElement(OutsideMarkdown, { children }));

  it("loads no image by itself and runs no markup", () => {
    const html = render('![x](https://evil.test/p.png)\n\n<img src="https://evil.test/q.png" onerror="alert(1)"><picture><source srcset="https://evil.test/r.png"></picture>\n\n<script>alert(1)</script><iframe src="https://evil.test"></iframe><style>*{display:none}</style>\n\n[go](javascript:alert(1))');
    expect(html).toContain("Load image from evil.test");
    expect(render("[site](https://example.test/a)")).toContain('href="https://example.test/a"');
    expect(html).not.toMatch(/<img|srcset|onerror|<script|<iframe|<style|javascript:/);
  });

  it("never reaches this Mac's files", () => {
    vi.stubGlobal("window", { viewLocalLink: vi.fn(), revealLocalLink: vi.fn() });
    try {
      const html = render("[notes](file:///Users/demo/notes.md) ![shot](file:///Users/demo/a.png) ![rel](./b.png)");
      expect(html).toContain("notes");
      expect(html).not.toMatch(/<button|<a |<img|demo/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("showing a PR", () => {
  const comment = (body: string, more: object = {}) => ({ id: body, author: "dana", body, url: "https://github.com/o/r/pull/1#c", createdAt: 0, ...more });
  const link = { threadId: "x", kind: "github-pr", ref: "o/r#1", url: "https://github.com/o/r/pull/1" } as ThreadLink;
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

  it("says which line a comment is on, and folds resolved and hidden ones", () => {
    const show = (t: PrThread, under: "line" | "file" | "neither") => renderToStaticMarkup(createElement(Threads, { threads: [t], under }));
    const outdated = thread("t", null, { originalLine: 7, outdated: true, hunk: "+was", comments: [comment("Fix it")] });
    expect(text(show(outdated, "file"))).toMatch(/^Outdated Line 7 1 comment Select \+was dana · .* Fix it$/);
    expect(text(show(outdated, "neither"))).toContain("Outdated a.ts:7 1 comment");
    expect(text(show({ ...outdated, wholeFile: true }, "file"))).not.toContain("+was");
    expect(text(show({ ...outdated, wholeFile: true }, "file"))).toContain("Whole file");
    expect(text(show({ ...outdated, resolved: true, comments: [comment("Fix it", { author: null }), comment("Done")] }, "line"))).toBe("Resolved · Outdated Deleted account: Fix it Select");
    expect(text(show(thread("o", 20, { side: "old", comments: [comment("Keep")] }), "line"))).toMatch(/^Line 20 \(before\) · 1 comment/);
    expect(text(show(thread("r", 20, { startLine: 18, comments: [comment("Keep")] }), "line"))).toMatch(/^Lines 18-20 · 1 comment/);
    expect(text(show(thread("n", 20, { comments: [comment("Keep")] }), "line"))).toMatch(/^1 comment/);
    expect(show(thread("s", 1, { comments: [comment("buy", { hidden: "spam" })] }), "line")).toMatch(/<details><summary[^>]*>Hidden on GitHub \(spam\)<\/summary>.*buy.*<\/details>/);
  });

  it("counts a file's unresolved comments, or its resolved ones", () => {
    const label = (...resolved: boolean[]) => /aria-label="([^"]*)"/.exec(renderToStaticMarkup(createElement(ThreadCount, { threads: resolved.map((r, i) => thread(String(i), 1, { resolved: r })) })))?.[1];
    expect([label(false, true), label(false, false), label(true), label()]).toEqual(["1 unresolved comment", "2 unresolved comments", "1 resolved", undefined]);
  });

  it("shows what was read before when a refresh fails, what's missing, and comments with no file here", () => {
    const discussion: PrDiscussion = { title: "Fees", state: "open", head: "a", review: "changes-requested", threads: [thread("t", 1)], remarks: [], checks: [check, { ...check, id: "2", name: "build", state: "passed" }], warning: "Not shown: some." };
    const show = (result: Parameters<typeof PrOverview>[0]["result"]) => text(renderToStaticMarkup(createElement(PrOverview, { link, result, stray: [thread("s", 3, { path: "gone.ts", comments: [comment("Why?")] })] })));
    const shown = show({ ref: link.ref, retry: 0, discussion, error: "offline" });
    for (const part of ["Fees Open · Changes requested · 1 unresolved of 1 review comment", "refresh comments and checks: offline", "Not shown: some.", "Checks 1 failed · 1 passed", "Show 1 passed", "Comments on other files 1 · not in this diff", "gone.ts:3 1 comment"]) expect(shown).toContain(part);
    const html = renderToStaticMarkup(createElement(PrOverview, { link, result: { ref: link.ref, retry: 0, discussion: { ...discussion, checks: [check, { ...check, id: "2", name: "build" }] } }, stray: [] }));
    expect(html.match(/aria-label="Select the check [^"]*"/g)).toEqual(['aria-label="Select the check test"', 'aria-label="Select the check build"']);
    expect(renderToStaticMarkup(createElement(PrOverview, { link, result: { ref: link.ref, retry: 0, discussion: { ...discussion, checks: [{ ...check, state: "running" }] } }, stray: [] }))).not.toContain("Select the check");
    expect(show({ ref: link.ref, retry: 0, error: "offline" })).toBe("Couldn’t load the PR’s comments and checks: offline");
    expect(show(undefined)).toBe("Loading comments and checks…");
  });
});

it("knows which commit is on show, and none while the files and comments are of different ones", () => {
  const files = [{ path: "a.ts", oldPath: null, status: "modified" as const, added: 1, removed: 0 }];
  const discussion = (head: string) => ({ title: "Fees", state: "open" as const, head, review: null, threads: [], remarks: [], checks: [] });
  expect(showPr("t", "o/r#1", { revision: "c1.base", files }, discussion("c1"))).toEqual({ threadId: "t", ref: "o/r#1", viewed: "c1", files, discussion: discussion("c1") });
  expect(showPr("t", "o/r#1", { revision: "c1.base", files }, discussion("c2")).viewed).toBeNull();
});

it("says a linked desktop's thread can't show a PR's comments, only when it has a PR", () => {
  const link = { id: "1", kind: "github-pr", ref: "o/r#1", url: "https://github.com/o/r/pull/1" } as ThreadLink;
  const render = (links: ThreadLink[]) => renderToStaticMarkup(createElement(PairedPrNotice, { links, machine: "Studio" }));
  expect(render([link])).toContain("reviewing and merging aren’t available here for a thread on Studio");
  expect(render([link])).toContain('href="https://github.com/o/r/pull/1"');
  expect(render([{ ...link, kind: "github-issue" }])).toBe("");
});

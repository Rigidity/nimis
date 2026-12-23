import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FileChange } from "@shared/types";
import type { DiffQuote } from "./diffQuotes";
import { DraftStore } from "./drafts";
import { CommentOnGitHub, PrActionButtons, ReviewComposer, type ShownPr } from "./PrReview";
import { type DraftComment, lineComment, notReady, type ReviewDraft, reviewDrafts, ReviewDrafts } from "./reviewDraft";

const comment = (more: Partial<DraftComment> = {}): DraftComment => ({ path: "a.ts", start: { side: "next", line: 3 }, end: { side: "next", line: 3 }, body: "Why?", label: "a.ts:3-3", code: " x", ...more });
const draft = (more: Partial<ReviewDraft> = {}): ReviewDraft => ({ event: "comment", body: "", head: null, comments: [], ...more });

function storage() {
  const items = new Map<string, string>();
  return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k), key: (i: number) => [...items.keys()][i] ?? null, get length() { return items.size; } };
}

describe("ReviewDrafts", () => {
  it("keeps the draft and says why when posting fails, and clears it once posted", async () => {
    const drafts = new ReviewDrafts(new DraftStore(() => undefined));
    drafts.add("t", "o/r#1", "c1", comment());
    drafts.edit("t", "o/r#1", { body: "Close", event: "request-changes" });
    expect(await drafts.post("t", "o/r#1", "c2", () => Promise.reject(new Error("offline")))).toBeNull();
    expect(drafts.get("t", "o/r#1")).toEqual({ busy: false, error: "offline", draft: { event: "request-changes", body: "Close", head: "c1", comments: [comment()] } });
    // Nothing can change it, or post it again, while it's on its way.
    const send = vi.fn(async () => {
      drafts.edit("t", "o/r#1", { body: "changed" });
      expect(await drafts.post("t", "o/r#1", "c2", send)).toBeNull();
      return { url: "u", already: false };
    });
    expect(await drafts.post("t", "o/r#1", "c2", send)).toEqual({ url: "u", already: false });
    // On the commit its lines are from, without what's only for showing it here.
    expect(send.mock.calls).toEqual([[{ event: "request-changes", head: "c1", body: "Close", comments: [{ path: "a.ts", start: { side: "next", line: 3 }, end: { side: "next", line: 3 }, body: "Why?" }] }]]);
    expect(drafts.get("t", "o/r#1")).toEqual({ busy: false, error: "", draft: draft() });
    drafts.edit("t", "o/r#1", { event: "approve" });
    await drafts.post("t", "o/r#1", "c2", send);
    expect(send.mock.calls.at(-1)).toMatchObject([{ event: "approve", head: "c2" }]);
  });

  it("survives a restart, apart for each PR, and goes with its thread", () => {
    const disk = storage();
    const before = new ReviewDrafts(new DraftStore(() => disk));
    before.add("t", "o/r#1", "c1", comment());
    before.edit("t", "o/r#2", { body: "Other" });
    const store = new DraftStore(() => disk);
    const after = new ReviewDrafts(store);
    expect(after.get("t", "o/r#1").draft).toEqual(draft({ head: "c1", comments: [comment()] }));
    after.edit("t", "o/r#1", { comments: [] });
    expect([...disk.items.keys()]).toEqual(["nimis.draft:review:t:o/r#2"]);
    store.discardThread("t");
    expect(disk.items.size).toBe(0);
    disk.setItem("nimis.draft:review:t:o/r#3", "{}");
    expect(new ReviewDrafts(new DraftStore(() => disk)).get("t", "o/r#3").draft).toEqual(draft());
  });
});

it("says what a review still needs", () => {
  expect(notReady(draft(), "c1", false)).toContain("Write a summary");
  expect(notReady(draft({ body: "x" }), "c1", true)).toBeNull();
  expect(notReady(draft({ event: "approve" }), "c1", false)).toBeNull();
  expect(notReady(draft({ event: "approve" }), "c1", true)).toContain("your own PR");
  expect(notReady(draft({ event: "request-changes" }), "c1", false)).toContain("what should change");
  expect(notReady(draft({ head: "c1", comments: [comment({ body: " " })] }), "c1", false)).toContain("every comment");
  const older = { head: "c1", comments: [comment()] };
  expect(notReady(draft(older), "c2", false)).toBeNull();
  expect(notReady(draft({ ...older, event: "approve" }), "c2", false)).toContain("older commit (c1)");
});

describe("lineComment", () => {
  const files: FileChange[] = [
    { path: "a.ts", oldPath: "was.ts", status: "renamed", added: 1, removed: 1, hunks: [{ old: [1, 7], next: [1, 8] }, { old: [40, 46], next: [41, 47] }] },
    { path: "big.ts", oldPath: null, status: "modified", added: 1, removed: 1 },
  ];
  const quote = (start: number, lines = 1, more: Partial<DiffQuote> = {}): DiffQuote => ({ path: "a.ts", start, removed: false, lines: Array(lines).fill("x"), ...more });
  const at = (...quotes: DiffQuote[]) => {
    const c = lineComment(quotes, files, "c1", draft());
    return typeof c === "string" ? c : [c.path, c.start.side, c.start.line, c.end.side, c.end.line].join(" ");
  };

  it("puts it on the PR's path and side", () => {
    expect(at(quote(3, 2))).toBe("a.ts next 3 next 4");
    expect(at(quote(5, 1, { path: "was.ts", removed: true }))).toBe("a.ts old 5 old 5");
    expect(at(quote(2, 1, { path: "was.ts", removed: true }), quote(2, 2))).toBe("a.ts old 2 next 3");
    expect(at(quote(900, 1, { path: "big.ts" }))).toBe("big.ts next 900 next 900");
    expect(lineComment([quote(3, 2)], files, "c1", draft())).toMatchObject({ label: "a.ts:3-4", code: " x\n x", body: "" });
  });

  it("says why GitHub wouldn't take it", () => {
    expect(at(quote(20))).toContain("only takes comments on changed lines");
    expect(at(quote(8, 40))).toContain("only takes comments on changed lines");
    expect(at(quote(2), quote(2, 1, { path: "was.ts", removed: true }))).toContain("one side");
    expect(at(quote(2, 1, { removed: true, sinceViewed: true }))).toContain("Turn off Since viewed");
    expect(at(quote(2, 1, { path: "else.ts" }))).toContain("one of the PR’s files");
    expect(lineComment([quote(3)], files, "c2", draft({ head: "c1", comments: [comment()] }))).toContain("older commit (c1)");
  });
});

describe("what the panel shows", () => {
  const pr = (more: Partial<ShownPr> = {}, own = false): ShownPr => ({ threadId: "ui", ref: "o/r#1", viewed: "c1", files: [], discussion: { title: "Fees", state: "open", head: "c1", review: null, threads: [], remarks: [], checks: [], ...(own && { own }) }, ...more });
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const none = () => {};
  const composer = (p: ShownPr) => renderToStaticMarkup(createElement(ReviewComposer, { pr: p, onPosted: none, onClose: none }));

  it("says the review is for GitHub, and what holds it back", () => {
    expect(text(composer(pr()))).toMatch(/Your review on GitHub.*Posted to o\/r#1 from your GitHub account, for everyone who can see the PR\..*Write a summary.*Post comments on GitHub$/);
    expect(text(composer(pr({}, true)))).toContain("You opened this PR, so you can only comment.");
    expect(text(composer(pr({ viewed: null })))).toContain("New commits were pushed to this PR.");
    reviewDrafts.add("ui", "o/r#1", "c0", comment());
    expect(text(composer(pr()))).toContain("They’ll go on c0, the commit you wrote them on");
    expect(composer(pr())).toContain('aria-label="Comment on a.ts:3-3 for GitHub"');
    // After a push they can still be posted, before or after refreshing.
    expect(composer(pr({ viewed: null }))).not.toMatch(/disabled=""[^>]*>Post comments/);
    reviewDrafts.edit("ui", "o/r#1", { comments: [] });
  });

  it("offers merging only for an open PR, and not while newer commits are unseen", () => {
    const buttons = (p: ShownPr) => renderToStaticMarkup(createElement(PrActionButtons, { pr: p, reviewing: false, onReview: none, onChanged: none }));
    expect(text(buttons(pr()))).toBe("Review on GitHub Merge…");
    const merged = pr();
    merged.discussion.state = "merged";
    expect(text(buttons(merged))).toBe("Review on GitHub");
    expect(buttons(pr({ viewed: null }))).toMatch(/disabled=""[^>]*title="New commits were pushed/);
    const auto = pr();
    auto.discussion.auto = "auto-merge";
    expect(text(buttons(auto))).toContain("Auto-merge is on");
  });

  it("says why a selection can't go to GitHub", () => {
    const html = (p: ShownPr) => text(renderToStaticMarkup(createElement(CommentOnGitHub, { pr: p, selection: [{ path: "x", start: 1, removed: false, lines: ["a"] }], onAdded: none })));
    expect(html(pr())).toContain("Can’t comment on GitHub here: Select lines of one of the PR’s files.");
    expect(html(pr({ viewed: null }))).toContain("Refresh first");
  });
});

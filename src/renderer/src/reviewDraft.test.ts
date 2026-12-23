import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FileChange } from "@shared/types";
import type { DiffQuote } from "./diffQuotes";
import { DraftStore } from "./drafts";
import { ReviewComments } from "./ChangesPanel";
import { CommentOnGitHub, MergePrompt, PrActionButtons, ReviewComposer } from "./PrReview";
import type { ShownPr } from "./prThreads";
import type { PrMergeStatus } from "@shared/prActions";
import { type DraftComment, lineComment, notReady, type ReviewDraft, reviewDrafts, ReviewDrafts } from "./reviewDraft";

const comment = (more: Partial<DraftComment> = {}): DraftComment => ({ path: "a.ts", start: { side: "next", line: 3 }, end: { side: "next", line: 3 }, body: "Why?", label: "a.ts:3-3", code: " x", ...more });
const draft = (more: Partial<ReviewDraft> = {}): ReviewDraft => ({ event: "comment", body: "", head: null, comments: [], approves: null, tried: [], found: null, ...more });

function storage() {
  const items = new Map<string, string>();
  return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v), removeItem: (k: string) => void items.delete(k), key: (i: number) => [...items.keys()][i] ?? null, get length() { return items.size; } };
}

describe("ReviewDrafts", () => {
  const sent = { event: "request-changes", head: "c1", body: "Close", comments: [{ path: "a.ts", start: { side: "next", line: 3 }, end: { side: "next", line: 3 }, body: "Why?" }] };

  it("keeps the draft and says why when posting fails, and clears it once posted", async () => {
    const drafts = new ReviewDrafts(new DraftStore(() => undefined));
    const posted = { url: "u", was: "posted" as const };
    drafts.add("t", "o/r#1", "c1", comment());
    drafts.edit("t", "o/r#1", { body: "Close", event: "request-changes" });
    expect(await drafts.post("t", "o/r#1", "c2", () => Promise.reject(new Error("offline")))).toBeNull();
    // On the commit its lines are from, without what's only for showing it here.
    expect(drafts.get("t", "o/r#1")).toEqual({ busy: false, error: "offline", draft: draft({ event: "request-changes", body: "Close", head: "c1", comments: [comment()], tried: [sent] as ReviewDraft["tried"] }) });
    // Nothing can change it, or post it again, while it's on its way.
    const send = vi.fn(async () => {
      drafts.edit("t", "o/r#1", { body: "changed" });
      expect(drafts.get("t", "o/r#1")).toMatchObject({ busy: true, draft: { body: "Close" } });
      expect(await drafts.post("t", "o/r#1", "c2", send)).toBeNull();
      return posted;
    });
    expect(await drafts.post("t", "o/r#1", "c2", send)).toEqual(posted);
    expect(send.mock.calls).toEqual([["t", "o/r#1", sent, [sent]]]);
    expect(drafts.get("t", "o/r#1")).toEqual({ busy: false, error: "", draft: draft() });
    drafts.edit("t", "o/r#1", { event: "approve", approves: "c1" });
    await drafts.post("t", "o/r#1", "c1", send);
    expect(send.mock.calls.at(-1)).toEqual(["t", "o/r#1", { event: "approve", head: "c1", body: "", comments: [] }, []]);
  });

  it("remembers every send that may have arrived, through a restart, a push and edits", async () => {
    const disk = storage();
    const drafts = new ReviewDrafts(new DraftStore(() => disk));
    const heads = (tried: { head: string; body: string }[]) => tried.map((r) => `${r.head} ${r.body}`);
    drafts.edit("t", "o/r#1", { body: "One" });
    // Quits while it's being sent.
    void drafts.post("t", "o/r#1", "c1", () => new Promise(() => {}));
    const after = new ReviewDrafts(new DraftStore(() => disk));
    const fail = vi.fn(async (_id: string, _ref: string, _review: unknown, _tried: { head: string; body: string }[]) => Promise.reject(new Error("offline")));
    await after.post("t", "o/r#1", "c2", fail);
    after.edit("t", "o/r#1", { body: "Two" });
    await after.post("t", "o/r#1", "c2", fail);
    await after.post("t", "o/r#1", "c2", fail);
    expect(fail.mock.calls.map(([, , , tried]) => heads(tried))).toEqual([["c1 One"], ["c1 One", "c2 One"], ["c1 One", "c2 One", "c2 Two"]]);
    // GitHub turns out to have "One": the edited text stays, for the user to decide about.
    expect(await after.post("t", "o/r#1", "c2", async () => ({ url: "u", was: "older" }))).toBeNull();
    expect(after.get("t", "o/r#1")).toMatchObject({ error: "", draft: { body: "Two", tried: [], found: "u" } });
    // That's known after a restart and an edit, too.
    const later = new ReviewDrafts(new DraftStore(() => disk));
    later.edit("t", "o/r#1", { body: "Three" });
    expect(later.get("t", "o/r#1").draft).toMatchObject({ body: "Three", found: "u" });
    // But not about another review, written once this one's cleared.
    later.edit("t", "o/r#1", { body: "" });
    later.edit("t", "o/r#1", { body: "Other" });
    expect(later.get("t", "o/r#1").draft).toEqual(draft({ body: "Other" }));
  });

  it("remembers a send that may have arrived when the text is cleared and written again", async () => {
    const disk = storage();
    const drafts = new ReviewDrafts(new DraftStore(() => disk));
    drafts.edit("t", "o/r#1", { body: "One" });
    await drafts.post("t", "o/r#1", "c1", () => Promise.reject(new Error("offline")));
    drafts.edit("t", "o/r#1", { body: "" });
    const after = new ReviewDrafts(new DraftStore(() => disk));
    after.edit("t", "o/r#1", { body: "One" });
    const send = vi.fn(async () => ({ url: "u", was: "already" as const }));
    await after.post("t", "o/r#1", "c1", send);
    const one = { event: "comment", head: "c1", body: "One", comments: [] };
    expect(send.mock.calls).toEqual([["t", "o/r#1", one, [one]]]);
  });

  it("forgets earlier tries when discarded, and looks for them again once that's undone", async () => {
    const drafts = new ReviewDrafts(new DraftStore(() => undefined));
    const send = vi.fn(async (_id: string, _ref: string, _review: unknown, _tried: { body: string }[]) => Promise.reject(new Error("offline")));
    const tried = () => send.mock.calls.at(-1)![3].map((r) => r.body);
    drafts.edit("t", "o/r#1", { body: "One" });
    await drafts.post("t", "o/r#1", "c1", send);
    const undo = drafts.discard("t", "o/r#1");
    expect(drafts.get("t", "o/r#1")).toEqual({ busy: false, error: "", draft: draft() });
    expect(undo()).toBe(true);
    await drafts.post("t", "o/r#1", "c1", send);
    expect(tried()).toEqual(["One"]);
    const late = drafts.discard("t", "o/r#1");
    drafts.edit("t", "o/r#1", { body: "Two" });
    expect(late()).toBe(false);
    await drafts.post("t", "o/r#1", "c1", send);
    expect(tried()).toEqual([]);
    expect(drafts.get("t", "o/r#1").draft.body).toBe("Two");
  });

  it("never sends a review that isn't ready", async () => {
    const drafts = new ReviewDrafts(new DraftStore(() => undefined));
    const send = vi.fn(async () => ({ url: "u", was: "posted" as const }));
    // Comments numbered in c1 don't go on c2 with an approval of it, nor does an approval of c1.
    drafts.add("t", "o/r#1", "c1", comment());
    drafts.edit("t", "o/r#1", { event: "approve", approves: "c2" });
    expect(await drafts.post("t", "o/r#1", "c2", send)).toBeNull();
    drafts.edit("t", "o/r#1", { comments: [], event: "approve", approves: "c1" });
    expect(await drafts.post("t", "o/r#1", "c2", send)).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(await drafts.post("t", "o/r#1", "c1", send)).toMatchObject({ was: "posted" });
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
    expect(after.get("t", "o/r#1").draft.head).toBeNull();
    expect([...disk.items.keys()]).toEqual(["nimis.draft:review:t:o/r#2"]);
    store.discardThread("t");
    expect(disk.items.size).toBe(0);
    disk.setItem("nimis.draft:review:t:o/r#3", "{}");
    expect(new ReviewDrafts(new DraftStore(() => disk)).get("t", "o/r#3").draft).toEqual(draft());
  });
});

it("says what a review still needs", () => {
  expect(notReady(draft(), "c1")).toContain("Write a summary");
  expect(notReady(draft({ body: "x" }), "c1")).toBeNull();
  expect(notReady(draft({ body: "x" }), null)).toContain("Refresh to see them first");
  const older = { head: "c1", comments: [comment()] };
  for (const viewed of ["c2", null]) expect(notReady(draft(older), viewed)).toBeNull();
});

it("approves only the commit on show when the user chose to", () => {
  const approve = draft({ event: "approve", approves: "c1" });
  expect(notReady(approve, "c1")).toBeNull();
  expect(notReady(approve, "c2")).toContain("since you chose Approve");
  expect(notReady(approve, null)).toContain("Refresh to see them first");
  expect(notReady({ ...approve, approves: "c2", head: "c1", comments: [comment()] }, "c2")).toContain("older commit (c1)");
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
    expect(lineComment([quote(3, 2)], files, "c1", draft())).toEqual(comment({ end: { side: "next", line: 4 }, label: "a.ts:3-4", code: " x\n x", body: "" }));
    expect(lineComment([quote(9, 1, { path: "big.ts" })], files, "c1", draft())).toMatchObject({ unchecked: true });
  });

  it("says why GitHub wouldn't take it", () => {
    expect(lineComment([quote(3)], files, null, draft())).toContain("Refresh to see them first");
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

  const buttons = (p: ShownPr) => renderToStaticMarkup(createElement(PrActionButtons, { pr: p, reviewing: false, onReview: none, onChanged: none }));

  it("says the review is for GitHub, and what holds it back", () => {
    expect(text(composer(pr()))).toMatch(/Your review on GitHub.*Posted to o\/r#1 from your GitHub account, for everyone who can see the PR\..*Write a summary.*Post comments on GitHub$/);
    expect(composer(pr())).toMatch(/<button[^>]*disabled=""[^>]*>Post comments on GitHub/);
    expect(text(composer(pr({}, true)))).toContain("You opened this PR, so you can only comment.");
    expect(composer(pr({}, true)).match(/<input[^>]*disabled=""/g)).toHaveLength(2);
    expect(composer(pr()).match(/<input[^>]*disabled=""/g)).toBeNull();
    expect(text(composer(pr({ viewed: null })))).toContain("New commits were pushed to this PR.");
    reviewDrafts.add("ui", "o/r#1", "c0", comment());
    expect(text(composer(pr()))).toContain("They’ll go on c0, the commit you wrote them on");
    expect(composer(pr())).toContain('aria-label="Comment on a.ts:3-3 for GitHub"');
    // After a push they can still be posted, before or after refreshing.
    expect(composer(pr({ viewed: null }))).not.toMatch(/disabled=""[^>]*>Post comments/);
    reviewDrafts.edit("ui", "o/r#1", { comments: [] });
  });

  it("keeps what was written on show with why it wasn't posted", async () => {
    reviewDrafts.edit("ui", "o/r#1", { body: "My words" });
    await reviewDrafts.post("ui", "o/r#1", "c1", () => Promise.reject(new Error("Line could not be resolved")));
    expect(text(composer(pr()))).toContain("My words");
    expect(text(composer(pr()))).toContain("Your review is still here to try again. Line could not be resolved");
    expect(text(composer(pr()))).not.toContain("whether an earlier try reached GitHub");
    // Seen without opening it, too.
    expect(text(buttons(pr()))).toContain("Review on GitHub · not finished");
    // As after a restart, which forgets the error.
    reviewDrafts.edit("ui", "o/r#1", { body: "My words, again" });
    expect(text(composer(pr()))).toContain("Submitting first checks whether an earlier try reached GitHub");
    await reviewDrafts.post("ui", "o/r#1", "c1", async () => ({ url: "https://github.com/x", was: "older" }));
    expect(composer(pr())).toMatch(/GitHub already has <a [^>]*href="https:\/\/github.com\/x"/);
    expect(text(buttons(pr()))).toContain("not finished");
    await reviewDrafts.post("ui", "o/r#1", "c1", async () => ({ url: "u", was: "posted" }));
    expect(text(buttons(pr()))).not.toContain("not finished");
  });

  it("unchecks Approve once other commits are on show", () => {
    const approve = (p: ShownPr) => /<input[^>]*>(?= Approve)/.exec(composer(p))![0];
    reviewDrafts.edit("ui", "o/r#1", { event: "approve", approves: "c1" });
    expect(approve(pr())).toContain("checked");
    expect(approve(pr({ viewed: "c2" }))).not.toContain("checked");
    expect(approve(pr({ viewed: null }))).toContain("disabled");
    reviewDrafts.edit("ui", "o/r#1", { event: "comment", approves: null });
  });

  it("offers only the merges that can happen, on the commit the user saw", () => {
    const base: PrMergeStatus = { head: "c1", base: "main", methods: ["squash", "merge"], queue: false, blocked: null, autoBlocked: "Nothing is holding it back, so merge it now.", auto: null, warnings: ["Failed, but not required: lint."] };
    /** What it says, then its buttons. */
    const show = (more: Partial<PrMergeStatus> | null, props: Partial<Parameters<typeof MergePrompt>[0]> = {}) => {
      const html = renderToStaticMarkup(createElement(MergePrompt, { status: more ? { ...base, ...more } : undefined, viewed: "c1", busy: false, sending: false, error: "", onMerge: none, onStop: none, onAgain: none, onRefresh: none, onClose: none, ...props }));
      return [text(html.replace(/<button.*?<\/button>/g, "")), ...[...html.matchAll(/<button.*?<\/button>/g)].map(([b]) => text(b))];
    };
    expect(show({})).toEqual(["Failed, but not required: lint. How Squash into one commit Create a merge commit", "Cancel", "Merge into main"]);
    const blocked = show({ blocked: "Required checks failed: test.", autoBlocked: null });
    expect(blocked[0]).toContain("It can’t merge right now. Required checks failed: test.");
    expect(blocked[0]).toContain("That can include commits pushed after c1.");
    expect(blocked.slice(1)).toEqual(["Cancel", "Turn on auto-merge"]);
    const stuck = show({ blocked: "It conflicts with main.", autoBlocked: "Auto-merge is turned off in o/r’s settings." });
    expect(stuck[0]).toContain("It conflicts with main. Failed, but not required: lint. Auto-merge is turned off");
    expect(stuck.slice(1)).toEqual(["Cancel", "Check again"]);
    expect(show({ blocked: "main merges through a queue.", autoBlocked: null, queue: true }).slice(1)).toEqual(["Cancel", "Merge through the queue"]);
    expect(show({ blocked: "It needs an approving review.", autoBlocked: null, auto: "auto-merge" }).slice(1)).toEqual(["Cancel", "Check again", "Turn off auto-merge"]);
    for (const pushed of [show({ head: "c2" }), show({ head: "c2", autoBlocked: null }), show({ head: "c2", autoBlocked: null, auto: "auto-merge" })]) {
      expect(pushed).toEqual(["New commits were pushed to this PR, so c1 is no longer its latest. Refresh to see them before merging.", "Cancel", "Refresh the PR"]);
    }
    expect(show(null, { busy: true })[0]).toBe("Asking GitHub whether it can merge…");
    expect(show(null, { error: "offline" })).toEqual(["offline", "Cancel", "Check again"]);
    expect(show({}, { error: "Merge commits are not allowed" })[0]).toContain("Merge commits are not allowed");
  });

  it("merges into the branch and from the commit it showed", () => {
    const onMerge = vi.fn();
    const status: PrMergeStatus = { head: "c1", base: "feature", methods: ["squash"], queue: false, blocked: null, autoBlocked: null, auto: null, warnings: [] };
    // Rendered by hand, to press its buttons without a page.
    const press = (label: string) => {
      let tree: unknown;
      const Probe = () => { tree = MergePrompt({ status, viewed: "c1", busy: false, sending: false, error: "", onMerge, onStop: none, onAgain: none, onRefresh: none, onClose: none }); return null; };
      renderToStaticMarkup(createElement(Probe));
      const find = (node: unknown): { onClick: () => void } | undefined => {
        if (Array.isArray(node)) return node.map(find).find(Boolean);
        const props = (node as { props?: { children?: unknown; onClick?: () => void } } | null)?.props;
        if (!props) return undefined;
        return props.onClick && JSON.stringify(props.children)?.includes(label) ? { onClick: props.onClick } : find(props.children);
      };
      find(tree)!.onClick();
    };
    press("Merge into");
    press("Turn on auto-merge");
    expect(onMerge.mock.calls).toEqual([[{ head: "c1", base: "feature", method: "squash", auto: false }], [{ head: "c1", base: "feature", method: "squash", auto: true }]]);
  });

  it("offers merging only for an open PR, and not while newer commits are unseen", () => {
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
    const markup = (p: ShownPr) => renderToStaticMarkup(createElement(CommentOnGitHub, { pr: p, selection: [{ path: "x", start: 1, removed: false, lines: ["a"] }], onAdded: none }));
    const html = (p: ShownPr) => text(markup(p));
    expect(markup(pr())).toMatch(/<button[^>]*disabled=""/);
    expect(html(pr())).toContain("Can’t comment on GitHub here: Select lines of one of the PR’s files.");
    expect(html(pr({ viewed: null }))).toContain("Refresh to see them first");
  });

  it("tells comments for the thread from those for GitHub", () => {
    const html = (p?: ShownPr) => text(renderToStaticMarkup(createElement(ReviewComments, { pr: p, id: "ui", source: "", selection: [{ path: "x", start: 1, removed: false, lines: ["a"] }], select: none, edit: false, editor: none, onQuote: none, onReview: none })));
    expect(html(pr())).toMatch(/Comment to thread Comment on GitHub/);
    expect(html()).toContain("Comment to thread");
    expect(html()).not.toContain("GitHub");
  });
});

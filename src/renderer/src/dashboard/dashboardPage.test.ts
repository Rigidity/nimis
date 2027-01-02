import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ApprovalRequest, Thread } from "@shared/types";
import type { DashboardItem, QuestionItem } from "@shared/dashboard";
import type { DashboardLive } from "@shared/dashboardPage";
import { toCard } from "../cardAnswer";
import { dashboardCards, type SavedCards } from "../dashboardItems";
import { DashboardPage, holdingFirst, liveKey, summary } from "./DashboardPage";
import { Items, JustOpened } from "./parts";
import { SavedQuestion } from "./Questions";
import { Report } from "./Report";
import { DraftStore } from "../drafts";
import { linkedQuestions } from "./LinkedQuestions";
import type { DesktopState } from "@shared/desktop";
import { DashboardButton } from "./DashboardButton";
import { dashboard, needsYou, type ReadyItem, type ReviewPr, type WaitingItem } from "./model";
import type { Outcome } from "./notes";
import { notesByPr, type ReadyNote } from "@shared/dashboard";
import { reviewTarget } from "@shared/dashboardReview";
import { pairRevision } from "@shared/readyMerges";
import { NoteLines } from "./ReadyNote";
import { linkedPrs } from "./LinkedPrs";
import { prDetail, Ready, stackDetail } from "./Ready";
import { StoppedRow, Waiting } from "./Waiting";

const state = vi.hoisted(() => ({ live: null as unknown, failed: null as string | null, showing: undefined as boolean | undefined, report: {} as object, conflicts: [] as string[] }));
vi.mock("./ReadyMerges", () => ({ useConflicts: (links: Thread["links"]) => (link: Thread["links"][number]) => links.filter(l => l !== link && state.conflicts.includes(pairRevision(link, l))) }));
vi.mock("./useDashboardLive", () => ({ useDashboardLive: (_key: string, showing: boolean) => ((state.showing = showing), { live: state.live, failed: state.failed, retry() {} }) }));
const { described } = vi.hoisted(() => ({ described: vi.fn((_props: unknown) => null) }));
vi.mock("./Description", () => ({ PrDescription: described }));
vi.mock("./useReport", () => ({ useReport: () => ({ failed: null, retry() {}, ...state.report }) }));

const thread = (id: string) => ({ id, title: `Title ${id}`, projectId: "web", status: "awaiting-approval", provider: "claude", links: [] }) as unknown as Thread;
const question = (id: string, since: number): WaitingItem => {
  const questions = [{ question: `Which ${id}?`, header: "Pick", multiSelect: false, options: [{ label: `First ${id}`, description: "" }, { label: "Second", description: "" }] }];
  return { kind: "question", id: `question:${id}`, thread: thread(id), since, questions, request: { id, threadId: id, toolName: "AskUserQuestion", input: { questions } } as unknown as ApprovalRequest };
};
const permission: WaitingItem = { kind: "permission", id: "permission:p", thread: thread("p"), since: 1, requests: [{ id: "r", threadId: "p", toolName: "Bash", input: { command: "rm -rf build" } } as unknown as ApprovalRequest] };
const html = (node: ReactElement) => renderToStaticMarkup(node);
const none = async () => true;
const actions = { answer: none, resend: none, start: none, reopen: none, dismiss: none };
/** A question its agent carries on without, by the project `id` starts with. */
const saved = (id: string, extra: Partial<QuestionItem> = {}): QuestionItem => ({
  id, state: "open", revision: 1, threadId: "t", threadTitle: "Emails", projectId: id[0], projectName: "web", leadId: null, pr: null, toolUseId: null,
  body: { kind: "question", question: `Keep ${id}?`, context: "", options: [{ label: `Yes to ${id}`, consequence: "" }, { label: "No", consequence: "" }], recommended: `Yes to ${id}`, why: null, held: null, carryingOn: null, decided: null },
  stage: null, outdated: null, unconfirmed: false, answer: null, closed: null, createdAt: 1, updatedAt: 1, ...extra,
});
const notSent = (id: string, extra: Partial<QuestionItem> = {}) => saved(id, { state: "closed", closed: { at: 2, reason: "answered", note: null }, ...extra,
  answer: { id: "x", itemId: id, revision: 1, kind: "answer", choice: "No", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "unsent", problem: null, messageId: null } });
const choice = (id: string, stage: QuestionItem["stage"] = "cheap") => saved(id, { stage, body: { ...saved(id).body, decided: { costNow: "One turn.", costLater: null, until: "never", reached: null, step: null, reliedOnBy: [], instructed: false } } });
const store = (items: DashboardItem[] = [], closed: QuestionItem[] = [], failed: string | null = null): SavedCards => {
  const snapshot = failed ? null : { items, closed };
  return { snapshot, failed, retry() {}, cards: snapshot && dashboardCards(snapshot, { client: "me", paired: false }, () => false) };
};
/** An agent's note that marks a PR ready. */
const marked = (pr: string, threadId = "pr"): DashboardItem => ({ ...saved("n"), threadId, pr, body: { kind: "ready", changed: "It.", tested: "All.", lookClosely: null, notReady: null } });
const waiting = (items: WaitingItem[], asked: QuestionItem[] = []) => html(createElement(Waiting, { items, tasks: {}, asked: asked.map((q) => toCard(q, { client: "me", paired: false })), actions, nameOf: () => "web", onOpen: vi.fn() }));

it("shows what a permission is for, without allowing it before review", () => {
  const page = waiting([permission]);
  expect(page).toMatch(/>Run a command<.*web · Title p · asked /s);
  const two = { ...permission, requests: [...(permission as Extract<WaitingItem, { kind: "permission" }>).requests, { id: "s", threadId: "p", toolName: "Bash", input: {} }] } as WaitingItem;
  expect(waiting([two])).toMatch(/Title p · 2 requests · asked /);
  expect(page).toContain("rm -rf build");
  expect(page.match(/<button[^>]*>/g)).toEqual([expect.stringContaining('aria-expanded="false"'), expect.stringContaining('aria-label="Open thread: Run a command"')]);
  expect(page).not.toMatch(/>Allow<|>Deny</);
});

it("shows the full input only for the reviewed request and closes on replacement", () => {
  const command = "echo " + "x".repeat(2000) + " complete";
  const render = (id: string) => html(createElement(StoppedRow, {
    item: { ...permission, kind: "permission", requests: [{ id, threadId: "p", toolUseId: "call", toolName: "Bash", reason: "Check input", input: { command } }] },
    project: "web", onOpen: vi.fn(), reviewing: "r", review: vi.fn(),
  }));
  const shown = render("r");
  expect(shown).toContain(command);
  expect(shown).toMatch(/Check input.*>Deny<.*>Allow</s);
  expect(render("next")).not.toMatch(/>Allow<|>Deny<|<pre/);
});

it.each([["Bash", { command: "" }], ["ApplyPatch", { changes: [] }], ["ApplyPatch", { changes: [{ path: "a.ts", kind: "update" }] }], ["ApplyPatch", { changes: [{ kind: "add", diff: "+a" }] }]] as const)("cannot allow an incomplete %s request", (toolName, input) => {
  const page = html(createElement(StoppedRow, {
    item: { ...permission, kind: "permission", requests: [{ id: "r", threadId: "p", toolUseId: "call", toolName, input }] },
    project: "web", onOpen: vi.fn(), reviewing: "r", review: vi.fn(),
  }));
  expect(page).toMatch(/full request is missing.*>Deny</s);
  expect(page).not.toContain(">Allow<");
});

it("allows a file that's only renamed", () => {
  const input = { changes: [{ path: "a.ts", kind: "update", movePath: "b.ts" }] };
  const page = html(createElement(StoppedRow, {
    item: { ...permission, kind: "permission", requests: [{ id: "r", threadId: "p", toolUseId: "call", toolName: "ApplyPatch", input }] },
    project: "web", onOpen: vi.fn(), reviewing: "r", review: vi.fn(),
  }));
  expect(page).toContain(">Allow<");
});

it("opens only the question that has waited longest", () => {
  const page = waiting([question("one", 1), question("two", 2)]);
  expect(page).toContain("First one");
  expect(page).toContain("Which two?");
  expect(page).not.toContain("First two");
});

it("keeps a question as its row's title once it's open, and says it once", () => {
  const text = (page: string) => page.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const stopped = question("one", 1);
  expect(text(waiting([stopped]))).toMatch(/1 Which one\? web · Title one · asked .* Open First one Second/);
  expect(waiting([stopped])).toContain('<fieldset aria-label="Which one?"');
  // The heading that takes the focus is there, unseen.
  expect(waiting([], [saved("a")])).toMatch(/>Keep a\?<.*web · Emails · asked .*<h3 [^>]*class="sr-only">Keep a\?</s);
  // Closed, it reads the same.
  expect(text(waiting([stopped], [saved("a")]))).toMatch(/Keep a\? web · Emails · asked /);
});

it("titles several questions asked at once by their labels, and still asks each", () => {
  const several = question("one", 1) as Extract<WaitingItem, { kind: "question" }>;
  const questions = [several.questions[0], { ...several.questions[0], question: "Which other?", header: "Other", multiSelect: true }];
  expect(waiting([{ ...several, questions, request: { ...several.request, input: { questions } } }]).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")).toMatch(/Pick and Other web · Title one · 2 questions · asked .*Pick Which one\?.*Other Which other\? \(pick any\)/);
});

it("says which PR's conflicts are left to the user", () => {
  const page = waiting([{ kind: "conflict", id: "conflict:c", thread: thread("c"), since: 1, link: link(7, "passing") }]);
  expect(page).toMatch(/>Change 7<.*web · Title c · couldn&#x27;t resolve a conflict /s);
  expect(page).toContain("acme/web#7 still conflicts");
});

it("says what's known about a ready PR", () => {
  const detail = (extra: object, checks: string | null = "passing", review: string | null = null) =>
    prDetail({ kind: "pr", id: "pr", thread: thread("a"), since: 1, note: marked("acme/web#1") as ReadyNote, holdsUp: 0, link: link(1, checks as string, { pr: { checks, review } }), ...extra });
  expect(detail({}, null)).toBe("no checks");
  expect(detail({ holdsUp: 2, basedOn: "acme/web#4", link: link(1, "passing", { pr: { checks: "passing", review: "approved", into: "lower" } }) })).toBe("");
  expect(detail({}, "passing", "review-required")).toBe("review required");
  expect(detail({ link: link(1, "passing", { pr: { checks: "passing", into: "old-stack" } }) })).toBe("merges into old-stack");
  // What blocks it has its own line.
  expect(detail({ blocker: "checks failed" }, "failing", "changes-requested")).toBe("changes requested");
  expect(detail({ blocker: "changes requested" }, "pending", "changes-requested")).toBe("checks running");
});

it("shows nothing for an empty part", () => {
  expect(waiting([])).toBe("");
});

it("sums up the page, naming linked computers only when something waits there", () => {
  const nothing = { waiting: 0, decided: 0, ready: 0, stuck: 0 };
  expect(summary({ waiting: 2, decided: 3, ready: 1, stuck: 4 }, null)).toBe("2 waiting for you · 3 decided for now · 1 ready to look at · 4 stuck");
  expect(summary({ ...nothing, held: 2 }, null)).toBe("2 not ready yet");
  expect(summary(nothing, 3)).toBe("3 on linked computers, in the sidebar");
  expect(summary(nothing, 0)).toBe("All caught up on this computer.");
  expect(summary(nothing, null)).toBe("All caught up.");
});

it("says the count to a screen reader", () => {
  const button = (needs: number) => html(createElement(DashboardButton, { needs, current: true, onOpen: vi.fn() }));
  expect(button(1)).toContain('aria-label="Dashboard, 1 needs you"');
  expect(button(0)).toContain('aria-label="Dashboard"');
  expect(button(0)).toContain('aria-current="page"');
});

const idle = (id: string, extra: Partial<Thread> = {}) => ({ ...thread(id), status: "idle", settledAt: null, snoozedUntil: null, attentionAt: null, parentId: null, createdAt: 1, updatedAt: 1, ...extra }) as Thread;
const link = (n: number, checks: string, extra: object = {}) => ({ kind: "github-pr", ref: `acme/web#${n}`, url: `https://github.com/acme/web/pull/${n}`, title: `Change ${n}`, role: "implementing", state: "open", createdAt: 1, updatedAt: 1,
  pr: { checks, review: null, unresolved: 0, conflicts: false, below: null }, ...extra }) as unknown as Thread["links"][number];
const live = (threads: Thread[] = [], stopped: string[] = []): DashboardLive =>
  ({ since: 1, merged: {}, open: Object.fromEntries(threads.map((t) => [t.id, { stopped: t.status === "idle" ? stopped.includes(t.id) : null, coordinators: [], heardBy: [] }])) });
const page = (threads: Thread[], loaded = true, from = store(), failure?: string, linked: number | null = null, questions?: ReturnType<typeof linkedQuestions>) => html(createElement(DashboardPage, {
  projects: [{ id: "web", name: "web", githubRepo: "acme/web" } as never], threads, waiting: needsYou({ threads, approvals: [] }), saved: from, tasks: {}, settings: null, loadRemoteImages: false, loaded, failure, linked, questions, onOpen: vi.fn(),
}));

it("doesn’t announce an all-clear while the first linked question check is pending or failed", () => {
  Object.assign(state, { live: live(), failed: null });
  const checking = linkedQuestions(undefined, false, vi.fn(), () => new DraftStore(() => undefined));
  const pending = page([], true, store(), undefined, null, checking);
  expect(pending).toContain("Loading…");
  expect(pending).not.toMatch(/caught up|Nothing needs you/);
  const questions = linkedQuestions(undefined, true, vi.fn(), () => new DraftStore(() => undefined));
  const failed = page([], true, store(), undefined, null, questions);
  expect(failed).toContain("Can’t check questions on linked computers");
  expect(failed).not.toMatch(/caught up|Nothing needs you/);
});

it("claims nothing before it knows, and records no look until then", () => {
  Object.assign(state, { live: live(), failed: null });
  const loading = page([], false);
  expect(loading).toContain("Loading…");
  expect(loading).not.toMatch(/caught up|Nothing needs you/);
  expect(state.showing).toBe(false);
  const failed = page([], false, undefined, "Couldn't load your projects and threads.");
  expect(failed).toContain("load your projects and threads.");
  expect(failed).not.toMatch(/Loading…|caught up|Nothing needs you/);
  expect(state.showing).toBe(false);
  page([]);
  expect(state.showing).toBe(true);
});

it("says when nothing needs the user, and when part of it couldn't be loaded", () => {
  Object.assign(state, { live: live(), failed: null });
  expect(page([])).toContain("Nothing needs you");
  Object.assign(state, { live: null, failed: "offline" });
  const failed = page([idle("f", { status: "error", attentionAt: 1, error: "Out of memory" })]);
  expect(failed).toMatch(/Couldn&#x27;t check for finished work\..*offline/);
  expect(failed).toContain("Out of memory");
  expect(page([])).not.toMatch(/caught up|Nothing needs you/);
  // A refresh that fails later, as a thread finishes.
  Object.assign(state, { live: live([idle("a", { status: "running" })]), failed: "offline" });
  const stale = page([idle("a", { attentionAt: 1 })]);
  expect(stale).toContain("offline");
  expect(stale).toContain("In progress");
  expect(stale).not.toMatch(/caught up|Nothing needs you/);
});

it("waits for background work to end before taking a reply about a failure", () => {
  const failed = idle("busy", { status: "error", attentionAt: 1 });
  const row = html(createElement(StoppedRow, {
    item: { kind: "failed", thread: failed, id: "failed:busy", since: 1 }, working: true,
    project: "web", onOpen: vi.fn(), reviewing: "failed:busy", review: vi.fn(),
  }));
  expect(row).toContain("Background work is still running");
  expect(row).not.toContain("<textarea");
});

it("says why a thread stopped, with only a field for what to do about it", () => {
  const failed = idle("over", { status: "error", attentionAt: 1, error: "API Error: 529 Overloaded" });
  const row = (reviewing?: string) => html(createElement(StoppedRow, { item: { kind: "failed", thread: failed, id: "failed:over", since: 1 }, project: "web", onOpen: vi.fn(), reviewing, review: vi.fn() }));
  expect(row()).toMatch(/>Title over<.*web · stopped by an error .*The AI provider was overloaded/s);
  expect(row()).not.toContain("529");
  expect(row("failed:over")).toMatch(/The AI provider was overloaded.*API Error: 529 Overloaded.*<textarea/s);
  expect(row("failed:over").match(/<button[^>]*>/g)).toEqual([expect.stringContaining("aria-expanded"), expect.stringContaining("Open thread"), expect.stringContaining('aria-label="Send"')]);
});

it("explains an unavailable worktree instead of taking a reply", () => {
  const failed = idle("gone", { workspace: "worktree", worktreePath: null, status: "error", attentionAt: 1 });
  const row = html(createElement(StoppedRow, { item: { kind: "failed", thread: failed, id: "failed:gone", since: 1 }, project: "web", onOpen: vi.fn(), reviewing: "failed:gone", review: vi.fn() }));
  expect(row).toContain("No worktree to run in");
  expect(row).not.toContain("<textarea");
  Object.assign(state, { live: live([failed]), failed: null });
  // Still so once it's been seen.
  expect(page([{ ...failed, attentionAt: null }])).toMatch(/>1 stuck<.*Stuck <span[^>]*>1<.*Title gone/s);
});

it("leaves a report to the thread that coordinates it", () => {
  const threads = [idle("worker", { attentionAt: 2 }), idle("lead")];
  const latest = live(threads);
  latest.open.worker.heardBy = ["lead"];
  Object.assign(state, { live: latest, failed: null });
  const drawn = page(threads);
  expect(drawn).toContain("Nothing needs you");
  expect(drawn).not.toContain("Title worker");
});

it("lets a phone follow the dashboard PR link without requesting a new tab", () => {
  vi.stubGlobal("navigator", { userAgent: "iPhone" });
  try {
    const html = reviewsOpen([idle("pr", { links: [link(1, "passing")] })], "pr:acme/web#1");
    expect(html).toContain('href="https://github.com/acme/web/pull/1" target="_self" rel="noreferrer"');
  } finally {
    vi.unstubAllGlobals();
  }
});

it("draws each part, with a way to review a PR and read a report", () => {
  const threads = [idle("pr", { links: [link(1, "passing")] }), idle("done", { attentionAt: 1 }), idle("cut", { attentionAt: 1 }), idle("busy", { status: "running" }), idle("old", { settledAt: 5 })];
  Object.assign(state, { live: live(threads, ["cut"]), failed: null });
  const drawn = page(threads, true, store([marked("acme/web#1")]));
  expect(drawn).toContain('aria-label="Open thread: Change 1"');
  expect(reviewsOpen(threads.slice(0, 1), "pr:acme/web#1")).toMatch(/<a [^>]*href="https:\/\/github.com\/acme\/web\/pull\/1"[^>]*aria-label="View #1 on GitHub"/);
  expect(drawn).toMatch(/Ready to look at <span[^>]*>2<.*Title done.*Stuck <span[^>]*>1<.*Title cut.*stopped before it finished.*In progress.*Done since/s);
});

const readyPr = (n: number, below: number | null, projectId = "web") => {
  const pr = link(n, "passing");
  return idle(String(n), { projectId, links: [{ ...pr, pr: { ...pr.pr!, below } }] });
};
const readyPage = (threads: Thread[]) => {
  Object.assign(state, { live: live(threads), failed: null });
  return page(threads, true, store(threads.map((t) => marked(t.links[0].ref, t.id))));
};

/** The page's reviews with `reading` open, and what each click opens instead. */
const reviewsOpen = (threads: Thread[], reading: string | null, items = threads.map((t) => marked(t.links[0].ref, t.id)), extra: object = {}) => {
  const { ready, reviews, stuck } = dashboard({ projects: [{ id: "web", name: "web" } as never], threads, waiting: [], tasks: {}, live: live(threads), notes: notesByPr(items), reading });
  return html(createElement(Ready, { reviews, items: ready, stuck, outcomes: [], threads, nameOf: () => "web", reading, setReading: vi.fn(),
    context: { jiraSite: "", loadRemoteImages: false, repoOf: () => "acme/web", onOpen: vi.fn() }, ...extra }));
};
const STACK = "stack:acme/web#1";

it("opens a stack or one other item, never both", () => {
  const threads = [readyPr(1, null), readyPr(2, 1), readyPr(5, null)];
  const open = (reading: string | null) => [...reviewsOpen(threads, reading).matchAll(/<button[^>]*aria-expanded="true"[^>]*>(.*?)<\/button>/gs)].map(([, row]) => /Stack|Change \d/.exec(row)![0]);
  expect(open(null)).toEqual([]);
  expect(open(STACK)).toEqual(["Stack"]);
  expect(open("pr:acme/web#2")).toEqual(["Stack", "Change 2"]);
  expect(open("pr:acme/web#5")).toEqual(["Change 5"]);
  // One field for the whole stack, whatever is open in it, and one answer.
  state.report = { reply: { at: 1, text: "Because.", about: "acme/web#2 “Two” acme/web#5 “Five”" } };
  for (const [reading, field] of [[STACK, "Ship the stack"], ["pr:acme/web#2", "Ship the stack"], ["pr:acme/web#5", "Ship it, or"]]) {
    const drawn = reviewsOpen(threads.map((t, i) => i === 1 ? { ...t, id: "1" } : t), reading);
    expect(drawn.match(/<textarea/g), reading).toHaveLength(1);
    expect(drawn).toContain(field);
    expect(drawn.match(/Because\.<\/p>/g), reading).toHaveLength(1);
  }
  state.report = {};
});

it("names the right thread inside expanded reviews on narrow screens", () => {
  const threads = [readyPr(1, null), readyPr(2, 1), readyPr(5, null)];
  const names = (reading: string | null) => [...reviewsOpen(threads, reading).matchAll(/>Open thread<\/span><span[^>]*>([^<]+)</g)].map(([, title]) => title);
  expect(names(null)).toEqual([]);
  expect(names(STACK)).toEqual(["Title 1"]);
  expect(names("pr:acme/web#2")).toEqual(["Title 1", "Title 2"]);
  expect(names("pr:acme/web#5")).toEqual(["Title 5"]);
});

it("names a stacked PR's base only when it isn't the row above", () => {
  const drawn = reviewsOpen([readyPr(3, 2), readyPr(4, 1), readyPr(1, null), readyPr(2, 1), readyPr(5, null)], STACK);
  const rows = [...drawn.matchAll(/<button[^>]*aria-expanded[^>]*>(.*?)<\/button>/gs)].map(([, row]) => row.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").replace(/ · marked ready on \S+ \S+/, "").trim());
  expect(rows).toEqual([
    "Stack of 4 web #1, #2, #3, #4",
    "Change 1 web #1",
    "Change 2 web #2",
    "Change 3 web #3",
    "Change 4 web #4 Merge after #1",
    "Change 5 web #5",
  ]);
  // Each opens its thread, and so does the stack.
  expect(drawn.match(/aria-label="Open thread: /g)).toHaveLength(6);
});

it("titles a stack with what agents last called it", () => {
  const threads = [readyPr(1, null), readyPr(2, 1), readyPr(3, 2)];
  Object.assign(state, { live: live(threads), failed: null });
  const items = threads.map((t, i) => {
    const item = marked(t.links[0].ref, t.id);
    // The first note was written last, but still has the older title.
    return { ...item, updatedAt: 9 - i, body: { ...item.body, ...(i < 2 && { stack: { title: ["Imports", "CSV import"][i], at: i + 1 } }) } } as DashboardItem;
  });
  expect(reviewsOpen(threads, STACK, items).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ")).toMatch(/CSV import stack of 3 web #1, #2, #3 · marked ready on \S+ \S+ Open .*Change 1/);
});

it("shortens a long summary", () => {
  const threads = Array.from({ length: 7 }, (_, i) => readyPr(i + 1, i || null));
  const drawn = readyPage(threads);
  expect(drawn).toContain("#1, #2, #3, #4, #5, 2 more");
});

it("shows a finished thread whose PR was never marked as a report, rather than that nothing needs the user", () => {
  const threads = [idle("a", { attentionAt: 1, links: [link(1, "passing")] })];
  Object.assign(state, { live: live(threads), failed: null });
  const drawn = page(threads);
  expect(drawn).toContain("1 ready to look at");
  expect(drawn).toContain("not read yet · #1 not marked ready");
  expect(drawn).not.toMatch(/caught up|Nothing needs you/);
});

it("names PR work even after the thread is renamed, including the Open button", () => {
  const draw = (checks: string, title: string | null, name = "Side question") =>
    reviewsOpen([idle("a", { title: name, attentionAt: 1, links: [link(1, checks, { title }), link(2, "passing")] })], null, []);
  for (const checks of ["passing", "failing"]) {
    expect(draw(checks, "Import files")).toMatch(/>Import files<.*web · Side question.*#2 Change 2 · not marked ready.*aria-label="Open thread: Import files"/s);
    expect(draw(checks, null)).toContain('aria-label="Open thread: Side question"');
    expect(draw(checks, "Same", "Same")).not.toContain("web · Same");
  }
});

it("only opens the stuck report in its own review and keeps other PR notes", () => {
  const threads = [idle("a", { attentionAt: 1, links: [link(1, "passing"), link(2, "failing"), link(3, "failing"), link(4, "failing")] })];
  const held = { ...marked("acme/web#4", threads[0].id), body: { kind: "ready", notReady: "Needs a fixture" } } as DashboardItem;
  const draw = (n: number) => reviewsOpen(threads, `pr:acme/web#${n}`, [marked("acme/web#1", threads[0].id), marked("acme/web#2", threads[0].id), held]);
  state.report = { reply: { at: 1, text: "Work stopped here.", about: "acme/web#1 review" } };
  expect(draw(1)).not.toContain("Work stopped here.");
  expect(draw(2)).toMatch(/Needs a fixture.*Work stopped here\./s);
  state.report = {};
});

it("protects a stuck reply even when both PRs have notes", () => {
  const threads = [idle("a", { attentionAt: 1, links: [link(1, "passing"), link(2, "failing")] })];
  state.report = { reply: { at: 1, text: "The tests failed.", about: "acme/web#1 review" } };
  for (const notReady of [null, "Check the fixture"]) {
    const notes = [marked("acme/web#1", threads[0].id), { ...marked("acme/web#2", threads[0].id), body: { kind: "ready", notReady } } as DashboardItem];
    expect(reviewsOpen(threads, "pr:acme/web#1", notes)).not.toContain("The tests failed.");
    expect(reviewsOpen(threads, notReady ? "stuck:a:1" : "pr:acme/web#2", notes)).toMatch(/Stuck .*not read yet.*The tests failed\./s);
  }
  state.report = {};
});

it("opens an unread reply in its existing stuck stack and keeps it there once seen", () => {
  const base = idle("a", { attentionAt: 1, links: [link(1, "failing")] });
  const draw = (reading: string | null) => reviewsOpen([base, readyPr(2, 1)], reading, [marked("acme/web#2", "2")]);
  expect(draw(null)).not.toContain("Ready to look at");
  expect(draw(null)).toMatch(/Stuck .*Stack .*not read yet/s);
  state.report = { reply: { at: 1, text: "Work stopped here." } };
  expect(draw(STACK)).toContain("Work stopped here.");
  base.attentionAt = null;
  expect(draw(STACK)).not.toContain("not read yet");
  expect(draw(STACK)).toContain("Work stopped here.");
  state.report = {};
});

it("lists saved questions after stopped threads, with one open among both", () => {
  const drawn = waiting([permission, question("one", 1)], [saved("a")]);
  expect(drawn).toMatch(/Waiting for you <span[^>]*>3<.*Title p · asked .*First one.*Keep a\?/s);
  expect(drawn).not.toContain("Yes to a");
  expect(waiting([permission], [saved("a"), saved("b")])).toMatch(/Yes to a.*Keep b\?/s);
  // However many there are, none is hidden.
  expect(waiting([], [..."abcdefghijkl"].map((id) => saved(id)))).toMatch(/^(?!.*>Show ).*Keep l\?/s);
});

it("doesn't call a thread finished while its question waits, unlike one that only made a choice for now", () => {
  const threads = [idle("asks", { attentionAt: 1 }), idle("chose", { attentionAt: 1 })];
  Object.assign(state, { live: live(threads), failed: null });
  const drawn = page(threads, true, store([saved("a", { threadId: "asks" }), { ...choice("b"), threadId: "chose" }]));
  expect(drawn).toMatch(/Ready to look at <span[^>]*>1<.*Title chose/s);
  expect(drawn).not.toContain("Title asks");
  // Nor one whose thread only didn't get the answer.
  expect(page(threads, true, store([], [notSent("a", { threadId: "asks" })]))).toMatch(/Ready to look at <span[^>]*>2</);
});

it("lists questions that hold up a whole thread before those of threads still at work", () => {
  const threads = [idle("busy", { status: "running" }), idle("stuck")];
  Object.assign(state, { live: live(threads), failed: null });
  expect(page(threads, true, store([saved("a", { threadId: "busy" }), saved("b", { threadId: "stuck", createdAt: 9 })]))).toMatch(/Yes to b.*Keep a\?/s);
});

it("leaves a question where it is when its answer sets the thread to work, and moves one up once its thread stops", () => {
  const known = new Set<string>();
  const cards = ["a", "b", "c"].map((id) => toCard(saved(id, { threadId: id }), { client: "me", paired: false }));
  const order = (running: string, tasks = {}) => holdingFirst(cards, ["a", "b", "c"].map((id) => idle(id, running.includes(id) ? { status: "running" } : {})), tasks, known).map((c) => c.id).join("");
  expect(order("b", { c: { subagents: 0, otherTasks: 1 } })).toBe("abc");
  expect(order("ab", { c: { subagents: 0, otherTasks: 1 } })).toBe("abc");
  expect(order("ab")).toBe("acb");
  expect(order("")).toBe("abc");
});

it("opens a question even when an answer that wasn't sent is listed first", () => {
  expect(waiting([], [notSent("a"), saved("b")])).toMatch(/Not sent.*Yes to b/s);
});

it("ignores a double click's second press on the question that opens next", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(1000);
  let guard!: (e: object) => void;
  const Probe = () => { const box = JustOpened({ children: null }) as ReactElement<{ onClickCapture: typeof guard }>; guard = box.props.onClickCapture; return box; };
  html(createElement(Probe));
  const press = (at: number) => { now.mockReturnValue(at); const e = { preventDefault: vi.fn(), stopPropagation: vi.fn() }; guard(e); return e.stopPropagation.mock.calls.length === 1; };
  expect([press(1300), press(1600)]).toEqual([true, false]);
  now.mockRestore();
  const item = toCard(saved("a"), { client: "me", paired: false });
  const wrapped = (open: boolean) => { let found = false; const Look = () => { const { children } = (SavedQuestion({ item, actions, open, onToggle() {} }) as ReactElement<{ children: ReactElement }>).props; found = children.type === JustOpened; return null; }; html(createElement(Look)); return found; };
  expect([wrapped(true), wrapped(false)]).toEqual([true, false]);
});

it("lists choices made for now apart, with one open and none hidden", () => {
  Object.assign(state, { live: live(), failed: null });
  const drawn = page([], true, store([choice("a"), choice("b"), choice("c", "soon")]));
  expect(drawn).toContain("3 decided for now");
  expect(drawn).toMatch(/Decided for now <span[^>]*>3<.*Yes to c.*Keep a\?.*Keep b\?/s);
  // One is open, and the others are rows.
  expect(drawn).not.toMatch(/role="radio".*role="radiogroup"/s);
  expect(drawn.match(/<form/g)).toHaveLength(1);
  expect(drawn).not.toContain("Nothing needs you");
  expect(page([], true, store([..."abcdefghijklm"].map((p) => choice(p, "cheap"))))).toMatch(/^(?!.*>Show ).*Keep m\?/s);
});

it("folds answered questions, what an agent still has to do first, and still says when nothing needs the user", () => {
  Object.assign(state, { live: live(), failed: null });
  const answer = { id: "x", itemId: "a", revision: 1, kind: "ask-back" as const, choice: null, note: "Why?", device: null, client: "me", replaces: null, at: 1, delivery: "sent" as const, problem: null, messageId: null };
  const gone = (id: string, at: number) => saved(id, { state: "closed", closed: { at, reason: "answered", note: null }, answer: { ...answer, kind: "answer", choice: "No" } });
  const drawn = page([], true, store([saved("a", { state: "asked-back", answer })], [gone("c", 5), gone("d", 0)]));
  expect(drawn).toContain("Nothing needs you");
  expect(drawn).toMatch(/Answered questions <span[^>]*>2<.*1 waiting for the agent/s);
  // Until it's known when that was, none are listed rather than all.
  Object.assign(state, { live: null, failed: "offline" });
  expect(page([], true, store([], [gone("c", 5)]))).not.toContain("Answered questions");
});

it("waits for saved questions, and says when they couldn't be read instead of that nothing needs the user", () => {
  Object.assign(state, { live: live(), failed: null });
  expect(page([], true, { ...store(), cards: null })).toContain("Loading…");
  const failed = page([], true, store([], [], "offline"));
  expect(failed).toMatch(/Couldn&#x27;t load agents&#x27; latest questions, notes, results and suggestions\. .*offline/);
  expect(failed).not.toMatch(/caught up|Nothing needs you/);
});

it("shows a report's text, or the error that ended the thread", () => {
  const context = { jiraSite: "", loadRemoteImages: false, repoOf: () => null, onOpen: vi.fn() };
  const report = (error: string | null = null, status: Thread["status"] = "idle") => html(createElement(Report, { thread: idle("a", { error, status }), context }));
  state.report = { reply: { at: 1, text: "All **done**." } };
  expect(report()).toMatch(/done/);
  expect(report()).not.toMatch(/<button|<textarea/);
  expect(report("Out of memory", "error")).toMatch(/Out of memory.*done/s);
  state.report = { reply: { at: 1, text: "Done.", optional: [{ title: "Tidy the tests too?", options: ["Yes", "Later"] }] } };
  expect(report()).toMatch(/Tidy the tests too\?.*Yes.*Later/s);
  const gone = idle("gone", { workspace: "worktree", worktreePath: null });
  expect(html(createElement(Report, { thread: gone, context, canReply: true }))).not.toContain("Reply below");
  state.report = { reply: { at: 1, text: "", error: "Nimis quit during this turn." } };
  expect(report()).toContain("Nimis quit during this turn.");
  expect(report()).not.toContain("without a report");
  state.report = { reply: { at: 1, text: "Half **way**.", error: "Nimis quit during this turn." } };
  expect(report()).toMatch(/Nimis quit.*way/s);
  state.report = { reply: null };
  expect(report()).toContain("It ended without a report.");
  // A ready PR's row opens while its thread works.
  for (const status of ["running", "awaiting-approval"] as const) expect(report(null, status), status).toContain("It&#x27;s working on something new.");
  expect(report(null, "error")).toContain("It ended without a report.");
  expect(report("Out of memory")).toContain("Out of memory");
});

it("shows only a failure or an answer about it beside a PR's description", () => {
  const context = { jiraSite: "", loadRemoteImages: false, repoOf: () => null, onOpen: vi.fn() };
  const report = () => html(createElement(Report, { thread: idle("a"), context, review: ["acme/web#1"] }));
  state.report = { reply: { at: 1, text: "All done." } };
  expect(report()).toBe("");
  // One about #12 isn't about #1.
  state.report = { reply: { at: 1, text: "All done.", about: "acme/web#12 “Other” at 12ab" } };
  expect(report()).toBe("");
  state.report = { reply: { at: 1, text: "All done.", about: "acme/web#1 “This” at 12ab" } };
  expect(report()).toContain("All done.");
  expect(report()).not.toContain("<textarea");
  // Whether it answered isn't known.
  state.report = { reply: undefined, failed: "Offline." };
  expect(report()).toContain("Offline.");
  state.report = { reply: { at: 1, text: "", error: "Nimis quit during this turn." } };
  expect(report()).toContain("Nimis quit during this turn.");
  state.report = {};
});

it("reads again for consecutive turns, task changes, stops and merges", () => {
  const key = liveKey([idle("a", { links: [link(1, "pending")] }), idle("b", { status: "running" })]);
  expect(liveKey([idle("a", { activityAt: 9, links: [link(1, "passing")] }), idle("b", { status: "running" })])).toBe(key);
  const busy = [idle("b", { status: "running" })];
  expect(liveKey(busy)).not.toBe(liveKey([{ ...busy[0], activityAt: 9 }]));
  expect(liveKey(busy)).not.toBe(liveKey(busy, { b: { subagents: 1, otherTasks: 0 } }));
  expect(liveKey([idle("a", { links: [link(1, "passing")] }), idle("b")])).not.toBe(key);
  expect(liveKey([idle("a", { links: [link(1, "passing", { state: "merged" })] }), idle("b", { status: "running" })])).not.toBe(key);
});

it("lists a long part in one list, whatever the project, saying how many more there are", () => {
  const many = (projectId: string, n: number, extra: Partial<Thread>) => Array.from({ length: n }, (_, i) => idle(`${projectId}${i}${extra.status ?? ""}`, { projectId, attentionAt: 1, ...extra }));
  const threads = [...many("web", 8, {}), ...many("api", 5, {}), ...many("web", 9, { status: "error" }), ...many("api", 2, { status: "error" })];
  Object.assign(state, { live: live(threads), failed: null });
  const drawn = page(threads).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(drawn).toContain("11 waiting for you · 13 ready to look at");
  expect(drawn.match(/\d+ more/g)).toEqual(["3 more"]);
  expect(drawn.match(/ · finished /g)).toHaveLength(10);
  expect(drawn.match(/ · stopped by an error /g)).toHaveLength(11);
});

it("starts with the rest shown when they take in what's being read", () => {
  const items = (open: string, id: string) => html(createElement(Items<{ id: string }>, { id, listed: [{ id: "report:b" }], rest: [{ id: "report:a" }], open, children: (item) => item.id }));
  expect(items("report:a", "one")).toContain('aria-expanded="true"');
  expect(items("report:b", "two")).toMatch(/aria-expanded="false"[^>]*>Show 1 more</);
  expect(items("report:a", "one")).toContain("report:breport:a<button");
});

it("says what's unusual about a closed stack's checks and reviews", () => {
  const pr = (n: number, more: object = {}) => ({ link: { ref: `acme/web#${n}`, pr: { checks: "passing", review: "approved", ...more } }, thread: { projectId: "web" } }) as unknown as ReviewPr;
  const detail = (...prs: ReviewPr[]) => stackDetail(prs).join(" · ");
  expect(detail(pr(1), pr(2))).toBe("");
  expect(detail(pr(1, { checks: null }), pr(2, { review: "review-required" }))).toBe("1 of 2 without checks · 1 of 2 need a review");
  expect(detail(pr(1, { checks: null, review: "review-required" }))).toBe("no checks · review required");
  const drawn = reviewsOpen([readyPr(1, null), readyPr(2, 1)], null).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(drawn).toContain("Stack of 2 web #1, #2 · marked ready ");
});

it("keeps conflicts between ready PRs off rows, stacks and Show more, but flags base conflicts", () => {
  const threads = [readyPr(1, null), readyPr(2, 1), ...Array.from({ length: 12 }, (_, i) => readyPr(i + 3, null))];
  for (const t of threads) t.links[0].pr!.head = "a".repeat(40);
  const links = threads.map(t => t.links[0]);
  state.conflicts = [pairRevision(links[0], links[2]), pairRevision(links[12], links[13])];
  for (const reading of [null, STACK]) {
    const drawn = reviewsOpen(threads, reading);
    expect(drawn).toContain("Ship, stack of 2 PRs");
    expect(drawn).toContain(">Show 3 more<");
    expect(drawn).not.toMatch(/conflict/i);
  }
  state.conflicts = [];
  links[2].pr!.conflicts = true;
  const blocked = reviewsOpen(threads, null);
  expect(blocked).toContain("Conflicts with the base branch");
  expect(blocked).not.toContain("Ship · acme/web#3");
});

it("shows stuck reviews once per stack with missing predecessors and keeps unrelated PRs separate", () => {
  const base = readyPr(1, null);
  base.links[0].pr!.checks = "failing";
  base.links[0].pr!.target = { repo: "acme/web", branch: "add-parser", base: "main", baseHead: "base" };
  const threads = [readyPr(2, 1), base, readyPr(4, 3), readyPr(5, null)];
  const page = readyPage(threads);
  expect(page).toContain("1 ready to look at");
  expect(page).toMatch(/>1 ready to look at · 2 stuck<.*Stuck <span[^>]*>2<.*>Stack .*#1 checks failed.*Change 4/s);
  expect(reviewsOpen(threads, STACK)).toMatch(/Stuck.*>Stack .*Checks failed.*Change 2.*Waiting for #1 below it.*Say “fix it”/s);
  const other = reviewsOpen(threads, "pr:acme/web#4");
  expect(other).toContain("Goes on top of #3, which no open thread here works on");
  // That says it already.
  expect(other).not.toContain("Merge after");
  expect(other).toContain("Say “fix it”, or");
  expect(other).not.toContain("Ship it");
  expect(reviewsOpen(threads, STACK)).toContain("add-parser");
  expect(page.match(/>Stack </g)).toHaveLength(1);
});

it("puts the description, a reply field and the rest of its actions in the opened row", () => {
  const threads = [readyPr(1, null), readyPr(2, null)];
  const a = threads[0].links[0];
  const { ready, reviews } = dashboard({ projects: [{ id: "web", name: "web" } as never], threads, waiting: [], tasks: {}, live: live(threads), notes: notesByPr(threads.map(t => marked(t.links[0].ref, t.id))), reading: null });
  for (const loadRemoteImages of [false, true]) {
    described.mockClear();
    const drawn = html(createElement(Ready, { reviews, items: ready, stuck: [], outcomes: [], threads, nameOf: () => "web", reading: `pr:${a.ref}`, setReading: vi.fn(),
      context: { jiraSite: "", loadRemoteImages, repoOf: () => "acme/web", onOpen: vi.fn() } }));
    expect(described.mock.calls.map(([props]) => props)).toEqual([{ target: reviewTarget("1", a), auto: loadRemoteImages, empty: expect.objectContaining({ type: NoteLines, props: { note: (reviews[0].prs[0] as ReviewPr).note } }) }]);
    for (const part of ["Ship it, or ask anything", "Open thread"]) expect(drawn, part).toContain(part);
  }
});

it("offers a reply to reports and results", () => {
  const sha = (n: number) => String(n).repeat(40);
  const pinned = (n: number, below: number | null) => {
    const t = readyPr(n, below);
    Object.assign(t.links[0].pr!, { head: sha(n), target: { repo: "acme/web", branch: `fix-${n}`, base: below ? `fix-${below}` : "main", baseHead: sha(below ?? 9) } });
    return t;
  };
  const threads = [pinned(1, null), pinned(2, 1), pinned(3, null), pinned(4, null)];
  const from = store(threads.map(t => marked(t.links[0].ref, t.id)));
  Object.assign(state, { live: live(threads), failed: null });
  expect(page(threads, true, from)).toMatch(/>Stack .*Change 4/s);
  expect(reviewsOpen(threads, STACK)).toContain("Ship the stack, or");
  const done = idle("done", { attentionAt: 1 });
  const row = (reading: string, items: ReadyItem[], outcomes: Outcome[]) => html(createElement(Ready, { reviews: [], items, stuck: [], outcomes, threads: [done], nameOf: () => "web", reading, setReading: vi.fn(),
    context: { jiraSite: "", loadRemoteImages: false, repoOf: () => "acme/web", onOpen: vi.fn() } }));
  state.report = { reply: { text: "All done.", at: 5 } };
  expect(row("report:done", [{ kind: "report", id: "report:done", thread: done, since: 1, unread: true, prs: "" }], [])).toContain("say what’s next");
  state.report = {};
  expect(row("outcome:r", [], [{ ...saved("r", { threadId: "done" }), body: { kind: "outcome", title: "Formats compared", text: "CSV" } } as unknown as Outcome])).toContain("say what’s next");
});

it("counts stuck work beside what linked computers wait for", () => {
  const threads = [readyPr(2, 1)];
  Object.assign(state, { live: live(threads), failed: null });
  const html = page(threads, true, store([marked("acme/web#2", "2")]), undefined, 3);
  expect(html).toContain(">1 stuck · 3 on linked computers, in the sidebar<");
  expect(page(threads, true, store([marked("acme/web#2", "2")]))).toContain(">1 stuck<");
});

it("counts a stack across computers once and addresses replies only to its selected member", () => {
  const threads = [readyPr(1, null), readyPr(3, 2)];
  for (const t of threads) t.links[0].pr!.head = t.id.repeat(40);
  const items = threads.map(t => marked(t.links[0].ref, t.id));
  const peer = { trustId: "trust", device: "12345678", name: "Studio", online: true,
    directory: { control: true, threads: [idle("linked")] },
    readyPrs: [{ ref: "acme/web#2", title: "Middle", threadId: "linked", below: 1, dismiss: "token" }] } as unknown as import("@shared/desktop").DesktopState;
  const { reviews: groups, stuck } = dashboard({ linked: linkedPrs([peer], false).rows, projects: [], threads, waiting: [], tasks: {}, live: live(threads),
    notes: notesByPr(items), elsewhere: new Map([["acme/web#2", true]]) });
  expect(stuck).toEqual([]);
  expect(groups.map(g => g.prs.map(p => p.id))).toEqual([["pr:acme/web#1", "pr:acme/web#2", "pr:acme/web#3"]]);
  for (const [ref, worker] of [["1", "1"], ["2", "linked"], ["3", "3"]]) {
    const drawn = reviewsOpen(threads, "pr:acme/web#" + ref, items, { reviews: groups, stuck, paired: true, onPeer: vi.fn() });
    expect(drawn).toMatch(/Ready to look at <span[^>]*>1<.*Stack.*This computer.*Studio/s);
    expect(drawn.match(/<textarea/g)).toHaveLength(1);
    expect(drawn).toContain(`Reply to Title ${worker}`);
    expect(drawn).not.toContain("Ship the stack");
    expect(drawn).not.toContain('aria-label="Ship');
    expect([...drawn.matchAll(/>Open thread<\/span><span[^>]*>([^<]+)</g)].map(([, title]) => title)).toEqual([`Title ${worker}`]);
  }
  for (const p of groups[0].prs) if (p.kind === "pr") p.thread.id = "paired/other/" + p.thread.id;
  const mixed = reviewsOpen(threads, null, items, { reviews: groups, stuck, paired: true, onPeer: vi.fn() });
  expect(mixed).toContain("the linked computer");
  expect(mixed).not.toContain("This computer");
});

it("keeps a blocked reply in Stuck when the same worker has a ready PR in a linked stack", () => {
  const top = readyPr(2, 1);
  top.attentionAt = 1;
  top.links.push(link(3, "failing"));
  const peer = { online: true, readyPrs: [{ ref: "acme/web#1", title: "Base", threadId: "linked", below: null }] } as unknown as import("@shared/desktop").DesktopState;
  const items = [marked("acme/web#2", top.id), marked("acme/web#3", top.id)];
  const { reviews, stuck } = dashboard({ projects: [], threads: [top], waiting: [], tasks: {}, live: live([top]),
    notes: notesByPr(items), linked: linkedPrs([peer], false).rows, elsewhere: new Map([["acme/web#1", true]]) });
  const draw = (n: number) => reviewsOpen([top], "pr:acme/web#" + n, items, { reviews, stuck, paired: true });
  state.report = { reply: { at: 1, text: "The tests failed.", about: "acme/web#2 review" } };
  expect(draw(2)).toContain("Reply to Title 2");
  expect(draw(2)).not.toContain("The tests failed.");
  expect(draw(3)).toMatch(/Stuck .*Change 3.*This computer.*not read yet.*The tests failed\./s);
  state.report = {};
});

it.each(["failing", "pending"] as const)("keeps a %s local child with its ready linked base", checks => {
  const top = readyPr(2, 1);
  top.links[0].pr!.checks = checks;
  const peer = { online: true, readyPrs: [{ ref: "acme/web#1", title: "Base", threadId: "linked", below: null }] } as unknown as import("@shared/desktop").DesktopState;
  const result = dashboard({ projects: [], threads: [top], waiting: [], tasks: {}, live: live([top]),
    notes: notesByPr([marked("acme/web#2", top.id)]), linked: linkedPrs([peer], false).rows, elsewhere: new Map([["acme/web#1", true]]) });
  expect(result.reviews).toMatchObject([{ prs: [{ id: "pr:acme/web#1" }, { id: "pr:acme/web#2", blocker: expect.stringContaining("checks") }] }]);
  expect([result.stuck, result.progress]).toEqual([[], []]);
  const drawn = reviewsOpen([top], STACK, undefined, { reviews: result.reviews, stuck: result.stuck, paired: true });
  expect(drawn).not.toContain("stopped");
  expect(drawn).toContain(checks === "pending" ? "Checks running" : "Checks failed");
});

it("doesn't turn a dismissed PR into forgotten work and shows it again after a new mark", () => {
  const threads = [idle("pr", { attentionAt: 1, links: [link(1, "passing")] })];
  Object.assign(state, { live: live(threads), failed: null });
  const saved = store();
  saved.snapshot!.dismissed = ["acme/web#1"];
  expect(page(threads, true, saved)).not.toMatch(/Stuck|not marked ready|Title pr|Change 1/);
  saved.snapshot!.items.push(marked("acme/web#1"));
  expect(page(threads, true, saved)).toContain("Change 1");
});

it("labels linked questions, counts them once and hides stale actions while disconnected", () => {
  const peer: DesktopState = {
    id: "this", name: "Studio", device: "abcdef123", trustId: "trust", online: true,
    features: [], jobs: [], projects: [], lan: { enabled: true, discovery: false, addresses: [], discovered: [] },
    questions: [saved("booking"), choice("email", "soon")].map(item => ({ ...item, receipt: "r" })),
  };
  const render = (online: boolean, failed = false) => {
    const questions = linkedQuestions([{ ...peer, online }], failed, vi.fn(), () => new DraftStore(() => undefined));
    return { ...questions, text: html(createElement("main", null, questions.cards)) };
  };
  const linked = render(true);
  expect(linked).toMatchObject({ waiting: 1, decided: 1, needs: 2 });
  expect(linked.text).toContain("Questions from Studio");
  expect(linked.text.match(/>Keep booking\?<\/span>/g)).toHaveLength(1);
  expect(linked.text.match(/<textarea/g)).toHaveLength(1);
  expect(linked.text).toContain('aria-label="Reply to: Keep booking?"');
  expect(linked.text).not.toContain("Ask back");
  peer.questions![0].unanswered = true;
  expect(render(true).text).toContain("stopped without answering");
  expect(linked.text).not.toContain("More for this question");
  expect(render(false)).toMatchObject({ needs: 0, unavailable: expect.stringContaining("offline") });
  expect(render(true, true).text).not.toContain("Keep booking");
  expect(toCard(saved("booking", { linkedOrigin: true }), { paired: false, client: "me" }).projectName).toContain("This computer");

  // Linked cards and the local Ship checks share the page.
  const threads = [readyPr(1, null), readyPr(2, null)];
  for (const t of threads) t.links[0].pr!.head = t.id.repeat(40);
  Object.assign(state, { live: live(threads), failed: null });
  const notes = threads.map(t => marked(t.links[0].ref, t.id));
  const items = store([...notes, saved("local", { pr: "acme/web#1" })],
    [notSent("delivery", { threadId: threads[0].id })]);
  const together = page(threads, true, items, undefined, 0, linked);
  expect(together).toContain("2 waiting for you · 1 decided for now");
  expect(together).toMatch(/Stuck.*Keep delivery.*Not sent/s);
  expect(together).toContain("Questions from Studio");
  expect(together).toContain("Question open");
  expect(together).not.toContain('aria-label="Ship · acme/web#1"');
  expect(together).toContain('aria-label="Ship · acme/web#2"');
});

it("offers one shortcut per complete review, including collapsed stacks, and holds it for open questions", () => {
  const threads = [readyPr(1, null), readyPr(2, 1), readyPr(3, null)];
  const notes = threads.map(t => marked(t.links[0].ref, t.id));
  expect(readyPage(threads)).not.toContain('aria-label="Ship'); // unknown commits
  for (const t of threads) t.links[0].pr!.head = t.id.repeat(40);
  for (const reading of [null, STACK, "pr:acme/web#2"]) {
    const drawn = reviewsOpen(threads, reading);
    expect(drawn.match(/>Ship<\/button>/g)).toHaveLength(2);
    expect(drawn.match(/aria-label="Ship[^"]+"/g)).toEqual(['aria-label="Ship, stack of 2 PRs · acme/web#1"', 'aria-label="Ship · acme/web#3"']);
    expect(drawn).toMatch(/aria-label="View #3 on GitHub".*aria-label="Ship · acme\/web#3".*aria-label="Open thread: Change 3"/s);
  }
  const snoozed = { ...threads[0], snoozedUntil: 9e15 };
  for (const rest of [[threads[1]], [threads[1], readyPr(4, 2)]]) {
    rest.at(-1)!.links[0].pr!.head = "a".repeat(40);
    const missing = readyPage([snoozed, ...rest]);
    expect(missing).toContain("Lower PR missing");
    expect(missing).not.toContain('aria-label="Ship');
  }
  // Closed, it says why too.
  expect(reviewsOpen(threads, null, [notes[0], notes[2]])).toMatch(/1 blocked · Ship waits for all PRs.*#2 not marked ready/s);
  const partial = reviewsOpen(threads, STACK, [notes[0], notes[2]]);
  expect(partial).toContain("1 blocked · Ship waits for all PRs");
  expect(partial).not.toMatch(/Ship, stack|Ship the stack/);
  expect(partial).toContain("<textarea");
  const asked = page(threads, true, store([...notes, saved("q", { pr: "Acme/Web#2" }), saved("r", { threadId: "3" })]));
  expect(asked.match(/Question open/g)).toHaveLength(2);
  expect(asked).not.toContain('aria-label="Ship');
});

it("keeps the linked base available when a reply about its local child moves to In progress", () => {
  const top = readyPr(2, 1);
  const peer = { online: true, readyPrs: [{ ref: "acme/web#1", title: "Base", threadId: "linked", below: null }] } as unknown as import("@shared/desktop").DesktopState;
  const result = dashboard({ projects: [], threads: [top], waiting: [], tasks: {}, live: live([top]),
    notes: notesByPr([marked("acme/web#2", top.id)]), linked: linkedPrs([peer], false).rows, elsewhere: new Map([["acme/web#1", true]]),
    actions: [{ threadId: top.id, reviews: [{ ref: "acme/web#2", revision: "v" }], ship: false, status: "sent" }] });
  expect(result.reviews).toMatchObject([{ kind: "linked", prs: [{ id: "pr:acme/web#1" }] }]);
  expect(result.progress).toMatchObject([{ action: true, thread: top, prTitle: "Change 2" }]);
});

it("keeps a paused Ship with its sender when a linked mark wins or is dismissed", () => {
  const sender = readyPr(1, null);
  const ref = sender.links[0].ref;
  const peer = { online: true, readyPrs: [{ ref, title: "Replacement", threadId: "linked", below: null }] } as unknown as import("@shared/desktop").DesktopState;
  for (const ready of [true, false]) {
    const result = dashboard({ projects: [], threads: [sender], waiting: [], tasks: {}, live: live([sender]),
      notes: notesByPr([marked(ref, sender.id)]), linked: ready ? linkedPrs([peer], false).rows : [], elsewhere: new Map([[ref, ready]]),
      actions: [{ threadId: sender.id, reviews: [{ ref, revision: "v" }], ship: true, status: "paused" }] });
    expect(result.stuck).toMatchObject([{ thread: sender, actionProblem: expect.stringContaining("Queue paused") }]);
    expect(result.reviews).toEqual([]);
  }
});

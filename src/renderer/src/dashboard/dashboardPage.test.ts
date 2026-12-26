import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ApprovalRequest, Thread } from "@shared/types";
import type { DashboardItem, QuestionItem } from "@shared/dashboard";
import type { DashboardLive } from "@shared/dashboardPage";
import { toCard } from "../cardAnswer";
import { dashboardCards, type SavedCards } from "../dashboardItems";
import { DashboardPage, holdingFirst, liveKey, summary } from "./DashboardPage";
import { Groups, JustOpened } from "./parts";
import { useKept } from "./keep";
import { SavedQuestion } from "./Questions";
import { Report } from "./Report";
import { DashboardButton } from "./DashboardButton";
import { needsYou, type WaitingItem } from "./model";
import type { ReadyNote } from "./notes";
import { prDetail } from "./Ready";
import { StoppedRow, Waiting } from "./Waiting";

const state = vi.hoisted(() => ({ live: null as unknown, failed: null as string | null, showing: undefined as boolean | undefined, report: {} as object }));
vi.mock("./useDashboardLive", () => ({ useDashboardLive: (_key: string, showing: boolean) => ((state.showing = showing), { live: state.live, failed: state.failed, retry() {} }) }));
vi.mock("./useReport", () => ({ useReport: () => ({ failed: null, retry() {}, ...state.report }) }));

const thread = (id: string) => ({ id, title: `Title ${id}`, projectId: "web", status: "awaiting-approval", provider: "claude", links: [] }) as unknown as Thread;
const question = (id: string, since: number): WaitingItem => {
  const questions = [{ question: `Which ${id}?`, header: "Pick", multiSelect: false, options: [{ label: `First ${id}`, description: "" }, { label: "Second", description: "" }] }];
  return { kind: "question", id: `question:${id}`, thread: thread(id), since, questions, request: { id, threadId: id, toolName: "AskUserQuestion", input: { questions } } as unknown as ApprovalRequest };
};
const permission: WaitingItem = { kind: "permission", id: "permission:p", thread: thread("p"), since: 1, requests: [{ id: "r", threadId: "p", toolName: "Bash", input: { command: "rm -rf build" } } as unknown as ApprovalRequest] };
const html = (node: ReactElement) => renderToStaticMarkup(node);
const none = async () => true;
const actions = { answer: none, keep: none, askBack: none, hold: none, resend: none, start: none, reopen: none, dismiss: none };
/** A question its agent carries on without, by the project `id` starts with. */
const saved = (id: string, extra: Partial<QuestionItem> = {}): QuestionItem => ({
  id, state: "open", revision: 1, threadId: "t", threadTitle: "Emails", projectId: id[0], projectName: "web", leadId: null, pr: null, toolUseId: null,
  body: { kind: "question", question: `Keep ${id}?`, context: "", options: [{ label: `Yes to ${id}`, consequence: "" }, { label: "No", consequence: "" }], recommended: `Yes to ${id}`, why: null, held: null, carryingOn: null, decided: null },
  stage: null, outdated: null, unconfirmed: false, answer: null, held: null, closed: null, createdAt: 1, updatedAt: 1, ...extra,
});
const notSent = (id: string, extra: Partial<QuestionItem> = {}) => saved(id, { state: "closed", closed: { at: 2, reason: "answered", note: null }, ...extra,
  answer: { id: "x", itemId: id, revision: 1, kind: "answer", choice: "No", note: "", device: null, client: "me", replaces: null, at: 1, delivery: "unsent", problem: null, messageId: null } });
const choice = (id: string, stage: QuestionItem["stage"] = "cheap") => saved(id, { stage, body: { ...saved(id).body, decided: { costNow: "One turn.", costLater: null, until: "never", reached: null, step: null, reliedOnBy: [], instructed: false } } });
const store = (items: DashboardItem[] = [], closed: QuestionItem[] = [], failed: string | null = null): SavedCards => {
  const snapshot = failed ? null : { items, closed, holds: [] };
  return { snapshot, failed, retry() {}, cards: snapshot && dashboardCards(snapshot, { client: "me", paired: false }, () => false) };
};
/** An agent's note that marks a PR ready. */
const marked = (pr: string): DashboardItem => ({ ...saved("n"), pr, body: { kind: "ready", changed: "It.", tested: "All.", lookClosely: null, notReady: null } });
const waiting = (items: WaitingItem[], asked: QuestionItem[] = []) => html(createElement(Waiting, { items, tasks: {}, asked: asked.map((q) => toCard(q, { client: "me", paired: false })), actions, nameOf: () => "web", onOpen: vi.fn() }));

it("shows what a permission is for, without allowing it before review", () => {
  const page = waiting([permission]);
  expect(page).toContain("Title p wants to run a command");
  expect(page).toContain("rm -rf build");
  const buttons = page.match(/<button.*?<\/button>/gs) ?? [];
  expect(buttons.at(-1)).toContain(">Review<");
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

it.each([["Bash", { command: "" }], ["ApplyPatch", { changes: [] }]] as const)("cannot allow an incomplete %s request", (toolName, input) => {
  const page = html(createElement(StoppedRow, {
    item: { ...permission, kind: "permission", requests: [{ id: "r", threadId: "p", toolUseId: "call", toolName, input }] },
    project: "web", onOpen: vi.fn(), reviewing: "r", review: vi.fn(),
  }));
  expect(page).toMatch(/full request is missing.*>Deny<.*Open thread/s);
  expect(page).not.toContain(">Allow<");
});

it("opens only the question that has waited longest", () => {
  const page = waiting([question("one", 1), question("two", 2)]);
  expect(page).toContain("First one");
  expect(page).toContain("Which two?");
  expect(page).not.toContain("First two");
});

it("says which PR's conflicts are left to the user", () => {
  const page = waiting([{ kind: "conflict", id: "conflict:c", thread: thread("c"), since: 1, link: link(7, "passing") }]);
  expect(page).toContain("Title c couldn&#x27;t resolve a conflict");
  expect(page).toContain("acme/web#7 still conflicts");
});

it("says what's known about a ready PR", () => {
  const detail = (extra: object, checks: string | null = "passing", review: string | null = null) =>
    prDetail({ kind: "pr", id: "pr", thread: thread("a"), since: 1, note: marked("acme/web#1") as ReadyNote, holdsUp: 0, link: link(1, checks as string, { pr: { checks, review } }), ...extra });
  expect(detail({}, null)).toBe("no checks");
  expect(detail({ holdsUp: 2, basedOn: "acme/web#4", link: link(1, "passing", { pr: { checks: "passing", review: "approved", into: "lower" } }) })).toBe("checks passed · approved · holds up 2 other PRs");
  expect(detail({ link: link(1, "passing", { pr: { checks: "passing", into: "old-stack" } }) })).toBe("checks passed · merges into old-stack");
});

it("shows nothing for an empty part", () => {
  expect(waiting([])).toBe("");
});

it("sums up the page, naming linked computers only when something waits there", () => {
  const nothing = { waiting: 0, decided: 0, ready: 0 };
  expect(summary({ waiting: 2, decided: 3, ready: 1 }, null)).toBe("2 waiting for you · 3 decided for now · 1 ready to look at");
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
const page = (threads: Thread[], loaded = true, from = store(), failure?: string) => html(createElement(DashboardPage, {
  projects: [{ id: "web", name: "web", githubRepo: "acme/web" } as never], threads, waiting: needsYou({ threads, approvals: [] }), saved: from, tasks: {}, settings: null, loadRemoteImages: false, loaded, failure, linked: null, onOpen: vi.fn(),
}));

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

it("waits for background work to end before offering to retry a failure", () => {
  const failed = idle("busy", { status: "error", attentionAt: 1 });
  const row = html(createElement(StoppedRow, {
    item: { kind: "failed", thread: failed, id: "failed:busy", since: 1 }, working: true,
    project: "web", onOpen: vi.fn(), reviewing: "failed:busy", review: vi.fn(),
  }));
  expect(row).toContain("Background work is still running");
  expect(row).not.toMatch(/>Retry<|Settle thread|<textarea/);
});

it("explains an unavailable worktree without offering a retry", () => {
  const failed = idle("gone", { workspace: "worktree", worktreePath: null, status: "error", attentionAt: 1 });
  Object.assign(state, { live: live([failed]), failed: null });
  expect(page([failed])).toContain(">Details<");
  expect(page([{ ...failed, attentionAt: null }])).not.toMatch(/>Retry<|1 follow-up/);
});

it("counts an unread coordinated report under In progress", () => {
  const threads = [idle("worker", { attentionAt: 2 }), idle("lead")];
  const latest = live(threads);
  latest.open.worker.heardBy = ["lead"];
  Object.assign(state, { live: latest, failed: null });
  const drawn = page(threads);
  expect(drawn).toContain("In progress · 1 follow-up");
  expect(drawn).not.toContain("Nothing needs you");
});

it("draws each part, with a way to review a PR and read a report", () => {
  const threads = [idle("pr", { links: [link(1, "passing")] }), idle("done", { attentionAt: 1 }), idle("cut", { attentionAt: 1 }), idle("busy", { status: "running" }), idle("old", { settledAt: 5 })];
  Object.assign(state, { live: live(threads, ["cut"]), failed: null });
  const drawn = page(threads, true, store([marked("acme/web#1")]));
  expect(drawn).toMatch(/<a [^>]*href="https:\/\/github.com\/acme\/web\/pull\/1"[^>]*>Review<\/a>/);
  expect(drawn).toContain(">Reply<");
  expect(drawn).toContain(">Continue<");
  expect(drawn).toContain("stopped before it finished");
  expect(drawn).toMatch(/In progress.*Done since/s);
});

const readyPr = (n: number, below: number | null, projectId = "web") => {
  const pr = link(n, "passing");
  return idle(String(n), { projectId, links: [{ ...pr, pr: { ...pr.pr!, below } }] });
};
const readyPage = (threads: Thread[]) => {
  Object.assign(state, { live: live(threads), failed: null });
  return page(threads, true, store(threads.map((t) => marked(t.links[0].ref))));
};

it("shows each direct dependency before checks without ordering siblings or unrelated PRs", () => {
  const drawn = readyPage([readyPr(3, 2), readyPr(4, 1), readyPr(1, null), readyPr(2, 1), readyPr(5, null)]);
  const rows = [...drawn.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map(([, row]) => row.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
  expect(rows).toEqual([
    "Change 1 First in this stack web #1 · checks passed · holds up 2 other PRs",
    "Change 2 Review now · Merge after #1 web #2 · checks passed · holds up 1 other PR",
    "Change 3 Review now · Merge after #2 web #3 · checks passed",
    "Change 4 Review now · Merge after #1 web #4 · checks passed",
    "Change 5 web #5 · checks passed",
  ]);
  expect(drawn.match(/>Review<\/a>/g)).toHaveLength(5);
});

it("flags a stack in a shortened summary, only in its project", () => {
  const threads = Array.from({ length: 7 }, (_, i) => readyPr(i + 1, i || null));
  const drawn = readyPage([...threads, readyPr(8, null, "other"), readyPr(9, null, "other")]);
  expect(drawn.match(/Expand for merge order/g)).toHaveLength(1);
  expect(drawn).toContain("Expand for merge order · #1, #2, #3, #4, #5, 2 more");
});

it("shows a finished thread whose PR was never marked as a report, rather than that nothing needs the user", () => {
  const threads = [idle("a", { attentionAt: 1, links: [link(1, "passing")] })];
  Object.assign(state, { live: live(threads), failed: null });
  const drawn = page(threads);
  expect(drawn).toContain("1 ready to look at");
  expect(drawn).toContain("not read yet · #1 not marked ready");
  expect(drawn).not.toMatch(/caught up|Nothing needs you|>Review</);
});

it("lists saved questions after stopped threads, with one open among both", () => {
  const drawn = waiting([permission, question("one", 1)], [saved("a")]);
  expect(drawn).toMatch(/Waiting for you <span[^>]*>3<.*wants to run a command.*First one.*Keep a\?/s);
  expect(drawn).not.toContain("Yes to a");
  expect(waiting([permission], [saved("a"), saved("b")])).toMatch(/Yes to a.*Keep b\?/s);
  // Those past the first five are by project, one whose project is gone included.
  expect(waiting([], [..."abcdeff"].map((p, i) => saved(p + i)).concat(saved("g", { projectId: null })))).toContain("More in");
});

it("doesn't call a thread finished while its question waits, unlike one that only made a choice for now", () => {
  const threads = [idle("asks", { attentionAt: 1 }), idle("chose", { attentionAt: 1 })];
  Object.assign(state, { live: live(threads), failed: null });
  const drawn = page(threads, true, store([saved("a", { threadId: "asks" }), { ...choice("b"), threadId: "chose" }]));
  expect(drawn).toMatch(/Ready to look at <span[^>]*>1<.*Title chose.*In progress <span[^>]*>1</s);
  expect(page(threads, true, store([saved("a", { threadId: "asks", held: { at: 1, note: null } })]))).toMatch(/Ready to look at <span[^>]*>2</);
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

it("opens a question from a group, and keeps one that's open above the groups there when others arrive", () => {
  Object.assign(state, { live: live(), failed: null });
  /** Leaves something as if the page had kept it from before. */
  const keep = (key: string, value: string | null | string[]) => html(createElement(() => {
    const [now, set] = useKept<typeof value>(key, null);
    if (now !== value) set(value);
    return null;
  }));
  const open = (part: string, id: string | null, above: string | null) => { keep(`${part}:open`, id); keep(`${part}:above`, above ? [above] : []); };
  const many = [..."abcdefg"].map((n) => saved(`w${n}`));
  const choices = [..."abcdefg"].map((n, i) => ({ ...choice(`w${n}`), createdAt: 9 - i }));
  for (const [part, drawn] of [["waiting", () => waiting([], many)], ["decided", () => page([], true, store(choices))]] as const) {
    open(part, "wg", null);
    expect(drawn(), part).toMatch(/More in.*Yes to wg/s);
    open(part, "wg", "wg");
    expect(drawn(), part).toMatch(/Yes to wg.*More in/s);
    open(part, null, null);
  }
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
  const wrapped = (open: boolean) => { let found = false; const Look = () => { const { children } = (SavedQuestion({ item, actions, open, onOpen() {} }) as ReactElement<{ children: ReactElement }>).props; found = children.type === JustOpened; return null; }; html(createElement(Look)); return found; };
  expect([wrapped(true), wrapped(false)]).toEqual([true, false]);
});

it("lists choices made for now apart, and offers to keep only the cheap ones on screen", () => {
  Object.assign(state, { live: live(), failed: null });
  const drawn = page([], true, store([choice("a"), choice("b"), choice("c", "soon")]));
  expect(drawn).toContain("3 decided for now");
  expect(drawn).toMatch(/Decided for now <span[^>]*>3<.*Keep the 2 cheap ones.*Yes to c/s);
  // One is open, and the others are rows.
  expect(drawn).not.toMatch(/role="radio".*role="radiogroup"/s);
  expect(drawn.match(/<form/g)).toHaveLength(1);
  expect(drawn).not.toContain("Nothing needs you");
  expect(page([], true, store([..."abcdefg"].map((p) => choice(p + p, "cheap")).concat([..."gg"].map((p, i) => choice(p + i)))))).toContain("Keep the 5 cheap ones");
});

it("folds what's with an agent, on hold and closed since the last look, and still says when nothing needs the user", () => {
  Object.assign(state, { live: live(), failed: null });
  const answer = { id: "x", itemId: "a", revision: 1, kind: "ask-back" as const, choice: null, note: "Why?", device: null, client: "me", replaces: null, at: 1, delivery: "sent" as const, problem: null, messageId: null };
  const gone = (id: string, at: number) => saved(id, { state: "closed", closed: { at, reason: "answered", note: null }, answer: { ...answer, kind: "answer", choice: "No" } });
  const drawn = page([], true, store([saved("a", { state: "asked-back", answer }), saved("b", { held: { at: 1, note: null } })], [gone("c", 5), gone("d", 0)]));
  expect(drawn).toContain("Nothing needs you");
  expect(drawn).toMatch(/With the agent <span[^>]*>1<.*On hold <span[^>]*>1<.*Questions closed since you last looked <span[^>]*>1</s);
  // Until it's known when that was, none are listed rather than all.
  Object.assign(state, { live: null, failed: "offline" });
  expect(page([], true, store([], [gone("c", 5)]))).not.toContain("Questions closed");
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
  const report = (error: string | null = null, status: Thread["status"] = "idle") => html(createElement(Report, { thread: idle("a", { error, status }), context, settle: true }));
  state.report = { reply: { at: 1, text: "All **done**." } };
  expect(report()).toMatch(/done/);
  expect(report()).toContain("Settle thread");
  expect(html(createElement(Report, { thread: idle("a", { assistant: true } as unknown as Partial<Thread>), context, settle: true }))).not.toContain("Settle thread");
  expect(report("Out of memory", "error")).toMatch(/Out of memory.*done/s);
  state.report = { reply: { at: 1, text: "Done.", optional: [{ title: "Tidy the tests too?", options: ["Yes", "Later"] }] } };
  expect(report()).toMatch(/Tidy the tests too\?.*Yes.*Later/s);
  const gone = idle("gone", { workspace: "worktree", worktreePath: null });
  expect(html(createElement(Report, { thread: gone, context, followUp: true }))).not.toContain("Reply below");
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

it("reads again when a thread stops or a PR merges, not on other activity", () => {
  const key = liveKey([idle("a", { links: [link(1, "pending")] }), idle("b", { status: "running" })]);
  expect(liveKey([idle("a", { activityAt: 9, links: [link(1, "passing")] }), idle("b", { status: "running" })])).toBe(key);
  expect(liveKey([idle("a", { links: [link(1, "passing")] }), idle("b")])).not.toBe(key);
  expect(liveKey([idle("a", { links: [link(1, "passing", { state: "merged" })] }), idle("b", { status: "running" })])).not.toBe(key);
});

it("groups a long part by project, leaving nothing out", () => {
  const many = (projectId: string, n: number, extra: Partial<Thread>) => Array.from({ length: n }, (_, i) => idle(`${projectId}${i}${extra.status ?? ""}`, { projectId, attentionAt: 1, ...extra }));
  const threads = [...many("web", 4, {}), ...many("api", 3, {}), ...many("web", 6, { status: "error" }), ...many("api", 2, { status: "error" })];
  Object.assign(state, { live: live(threads), failed: null });
  const drawn = page(threads).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  expect(drawn).toContain("8 waiting for you · 7 ready to look at");
  expect(drawn).toMatch(/More in web 1 More in Another project 2/);
  expect(drawn).toMatch(/Ready to look at 7 web 4 4 reports Another project 3 3 reports/);
});

it("starts a group open when it takes in what's being read", () => {
  const group = { key: "web", label: "web", items: [{ id: "report:a" }] };
  const groups = (open: string | null, id: string) => html(createElement(Groups<{ id: string }>, { id, groups: [group], open, children: (item) => item.id }));
  expect(groups("report:a", "one")).toContain('aria-expanded="true"');
  expect(groups("report:b", "two")).toContain('aria-expanded="false"');
});

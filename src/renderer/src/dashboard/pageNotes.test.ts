import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { notesByPr, type DashboardItem } from "@shared/dashboard";
import type { DashboardAction } from "@shared/dashboardReview";
import type { Project, TaskCounts, Thread } from "@shared/types";
import { dashboardCards, type SavedCards } from "../dashboardItems";
import { DashboardPage } from "./DashboardPage";
import { dashboard } from "./model";
import type { Outcome, Suggestion } from "./notes";
import { Ready } from "./Ready";
import type { ReportContext } from "./Report";
import { InProgress } from "./Rest";
import { submissions, reconciled, sendAnswer } from "./submissions";
import { SuggestionRow } from "./Suggestions";

// What agents wrote reaches its rows. Every fold is open, as static markup can't be clicked.
let failed: string | null = null;
const retry = vi.hoisted(() => ({ live: vi.fn(), saved: vi.fn() }));
vi.mock("./useDashboardLive", () => ({ useDashboardLive: () => ({ live, failed: failed && "Timed out.", retry: retry.live }) }));
vi.mock("./useReport", () => ({ useReport: () => ({ failed: null, reply: null, retry: vi.fn() }) }));
vi.mock("./keep", async (original) => ({ ...await original<object>(), useKept: (key: string, initial: unknown) => [key.startsWith("fold:") || initial, vi.fn()] }));

/** The page's buttons, by their label. */
const buttons = new Map<string, () => void>();
const retries: (() => void)[] = [];
vi.mock("@/components/ui/button", () => ({ Button: ({ children, onClick, "aria-label": label }: { children: ReactNode; onClick?: () => void; "aria-label"?: string }) => {
  if (children === "Try again" && onClick) retries.push(onClick);
  if (onClick) buttons.set(label ?? String(children), onClick);
  return createElement("span", null, children);
} }));
const { toast } = vi.hoisted(() => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));
vi.mock("sonner", () => ({ toast }));

const live = { since: 100, open: { t: { stopped: false, coordinators: [], heardBy: [] } }, merged: {} };
const projects = [{ id: "web", name: "web", path: "/tmp/web", githubRepo: "acme/web" }] as Project[];
const threads = [{ id: "t", title: "Work", projectId: "web", status: "idle", createdAt: 0, updatedAt: 0, settledAt: null, snoozedUntil: null, attentionAt: null, parentId: null,
  links: [{ kind: "github-pr", ref: "acme/web#1", role: "implementing", state: "open", title: "Tax line", createdAt: 1, updatedAt: 1, pr: { checks: "passing", review: null, unresolved: 0, conflicts: false, below: null } }] }] as unknown as Thread[];
const item = (body: object, extra: object = {}) => ({ id: "i", state: "open", threadId: "t", threadTitle: "Work", projectName: "web", createdAt: 1, updatedAt: 1, pr: null, body, ...extra }) as unknown as DashboardItem;
const note = (body: object) => item({ kind: "ready", changed: "Shows tax.", tested: "Unit tests.", lookClosely: "rounding", notReady: null, ...body }, { pr: "acme/web#1" });
const context: ReportContext = { jiraSite: "", loadRemoteImages: false, repoOf: () => "acme/web", onOpen: vi.fn() };
const onOpen = vi.fn();
const page = (written: DashboardItem[] | null, shown = threads, actions: DashboardAction[] = [], tasks: Record<string, TaskCounts> = {}) => {
  const snapshot = written && { items: written, closed: [], actions };
  const saved: SavedCards = { snapshot, failed, retry: retry.saved, cards: snapshot && dashboardCards(snapshot, { client: "me", paired: false }, () => false) };
  return renderToStaticMarkup(createElement(DashboardPage, { projects, threads: shown, waiting: [], saved, tasks, settings: null, loadRemoteImages: false, loaded: true, linked: null, onOpen }));
};

it("puts notes, results and suggestions on the page", () => {
  const all = page([note({}), item({ kind: "outcome", title: "Formats compared", text: "CSV" }), item({ kind: "suggestion", title: "Faster start", why: "slow", prompt: "Go" })]);
  expect(all).toContain("2 ready to look at");
  // Its description says so.
  expect(all).not.toContain("rounding");
  expect(all).toContain("Formats compared");
  expect(all).toContain("Faster start");
});

it("counts and lists saved questions beside them", () => {
  const question = item({ kind: "question", question: "Which format?", context: "", options: [{ label: "CSV", consequence: "" }, { label: "JSON", consequence: "" }], recommended: "CSV", why: null, held: null, carryingOn: null, decided: null },
    { id: "q", revision: 1, projectId: "web", answer: null, closed: null, stage: null, outdated: null, unconfirmed: false });
  const both = page([question, item({ kind: "outcome", title: "Formats compared", text: "CSV" })], []);
  expect(both).toContain("1 waiting for you · 1 ready to look at");
  expect(both).toContain("Which format?");
  expect(both).toContain("Formats compared");
});

it("shows a result though nothing else is ready", () => {
  const only = page([item({ kind: "outcome", title: "Formats compared", text: "CSV" })], []);
  expect(only).toContain("1 ready to look at");
  expect(only).toContain("Formats compared");
});

it("starts a suggestion, puts things away and brings them back", async () => {
  const nimis = { startDashboardItem: vi.fn(async () => ({ id: "new", title: "Faster start" })), dismissDashboardItem: vi.fn(async () => {}), reopenDashboardItem: vi.fn(async () => {}) };
  vi.stubGlobal("window", { nimis });
  const idea = item({ kind: "suggestion", title: "Faster start", why: "slow", prompt: "Go" }, { id: "idea" }) as Suggestion;
  renderToStaticMarkup(createElement(SuggestionRow, { item: idea, thread: undefined, project: "web", open: true, onToggle: vi.fn(), onOpen: vi.fn() }));
  buttons.get("Start thread: Faster start")!();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Started Faster start", expect.anything()));
  expect(nimis.startDashboardItem).toHaveBeenCalledWith("idea");
  expect(page([idea])).not.toContain("Suggested next");
  buttons.get("Start thread: Faster start")!();
  expect(nimis.startDashboardItem).toHaveBeenCalledTimes(1);
  reconciled(submissions());
  buttons.get("Put away Faster start")!();
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith("Suggestion put away.", expect.anything()));
  expect(nimis.dismissDashboardItem).toHaveBeenCalledWith("idea");
  toast.mock.calls[0][1].action.onClick();
  expect(nimis.reopenDashboardItem).toHaveBeenCalledWith("idea");
  nimis.startDashboardItem.mockRejectedValueOnce(new Error("Usage stopped."));
  buttons.get("Start thread: Faster start")!();
  await vi.waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("Usage stopped."));
  nimis.dismissDashboardItem.mockRejectedValueOnce(new Error("Disconnected."));
  buttons.get("Put away Faster start")!();
  await vi.waitFor(() => expect(toast.error).toHaveBeenLastCalledWith("Disconnected."));
  vi.unstubAllGlobals();
});

it("lists a PR as ready only once its agent marks it, and in Stuck until then", () => {
  expect(page([note({})])).toContain("1 ready to look at");
  const unmarked = page([]);
  expect(unmarked).not.toContain("ready to look at");
  expect(unmarked).toContain("#1 not marked ready");
  expect(unmarked).toContain(">1 stuck<");
  expect(unmarked).not.toContain("Nothing needs you");
  const held = page([note({ notReady: "a test is missing" })]);
  expect(held).not.toContain("ready to look at");
  expect(held).toContain("a test is missing");
});

it("shows the whole note in the opened row, also while the thread works, and puts a result away", async () => {
  const dismissDashboardItem = vi.fn(async () => {});
  vi.stubGlobal("window", { nimis: { dismissDashboardItem } });
  const model = (body: object, status = "idle") => dashboard({ projects, threads: [{ ...threads[0], status } as Thread], waiting: [], tasks: {}, live, notes: notesByPr([note(body)]), reading: null });
  const shared = { setReading: vi.fn(), context, nameOf: () => "web" };
  for (const status of ["idle", "running"]) {
    const { progress, stuck } = model({ notReady: "a test is missing" }, status);
    const row = renderToStaticMarkup(status === "idle" ? createElement(Ready, { ...shared, reviews: [], items: [], stuck, outcomes: [], threads, reading: stuck[0].id })
      : createElement(InProgress, { ...shared, items: progress, tasks: {}, reading: progress[0].id }));
    // A report comes once the thread stops.
    expect(row.includes("<textarea")).toBe(status === "idle");
    expect(row).toContain("a test is missing");
  }
  const result = item({ kind: "outcome", title: "Formats compared", text: "CSV" }, { id: "result" }) as Outcome;
  renderToStaticMarkup(createElement(Ready, { ...shared, reviews: [], items: [], stuck: [], outcomes: [result], threads, reading: "outcome:result" }));
  buttons.get("Put away")!();
  expect(dismissDashboardItem.mock.calls).toEqual([["result"]]);
  await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith("Result put away.", expect.anything()));
  vi.unstubAllGlobals();
});

it("claims nothing before the saved items load, and offers to try again when they can't be", () => {
  expect(page(null)).toContain("Loading…");
  failed = "Disconnected.";
  const without = page(null, []);
  expect(without).toContain("Couldn&#x27;t load agents&#x27; latest questions, notes, results and suggestions. Pull requests marked ready are in In progress. Disconnected.");
  expect(without).toContain("Couldn&#x27;t check for finished work.");
  expect(without).not.toMatch(/caught up|Nothing needs you/);
  for (const [i, which] of [retry.live, retry.saved].entries()) {
    retries[i]();
    expect(which).toHaveBeenCalledOnce();
  }
  // What loaded before stays, so its PRs are still listed.
  expect(page([note({})])).toMatch(/results and suggestions\. Disconnected\..*Ready to look at/s);
  // Whether a PR was marked ready isn't known either.
  expect(page(null)).toContain("#1 couldn&#x27;t check if it&#x27;s marked ready");
  failed = null;
});

it("offers a reply to an idle report listed in In progress", () => {
  // How it ended isn't known yet.
  const worker = { ...threads[0], links: [], attentionAt: 1 };
  const { progress } = dashboard({ projects, threads: [worker], waiting: [], tasks: {}, live: null, notes: new Map() });
  const row = renderToStaticMarkup(createElement(InProgress, { items: progress, tasks: {}, reading: progress[0].id, context, nameOf: () => "web", setReading: vi.fn() }));
  expect(row).toContain("Ask, or say what’s next…");
});

it("shows one submitted review, its current status and its original thread, including after a failure", () => {
  const actions: DashboardAction[] = [{ threadId: "original", reviews: [{ ref: "acme/web#1", revision: "v" }], ship: true, status: "queued" }];
  const shown = [...threads, { ...threads[0], links: [], id: "original", status: "running" as const }];
  const queued = page([note({})], shown, actions);
  expect(queued).not.toContain("Ready to look at");
  expect(queued).toMatch(/In progress.*Tax line.*Queued · Ship request.*#1/s);
  expect(queued.match(/>Tax line</g)).toHaveLength(1);
  expect(queued).not.toContain("Ship it");
  buttons.get("Open thread: Tax line")!();
  expect(onOpen).toHaveBeenLastCalledWith("original");
  actions[0].status = "paused";
  const paused = page([note({})], shown, actions);
  expect(paused).toMatch(/Stuck.*Tax line.*Queue paused.*resume/s);
  expect(paused).not.toContain("Ready to look at");
  expect(paused).toContain("In progress");
  expect(paused.match(/>Tax line</g)).toHaveLength(1);
});

it("keeps queued answers and their controls in progress and offers recovery in Stuck when blocked", () => {
  const question = item({ kind: "question", question: "Keep both?", context: "", options: [], recommended: null, why: null, held: null, carryingOn: null, decided: null },
    { id: "q", revision: 1, projectId: "web", state: "asked-back", closed: null, stage: null, outdated: null, unconfirmed: false });
  const draw = (delivery: string) => page([{ ...question, answer: { id: "a", itemId: "q", revision: 1, delivery, kind: "ask-back", note: "Why?", choice: null } } as DashboardItem], [{ ...threads[0], links: [] }]);
  const queued = draw("queued");
  expect(queued).toMatch(/In progress.*Keep both.*thread’s queue/s);
  expect(queued).not.toContain("Answered questions");
  expect(draw("saved")).toMatch(/Stuck.*Keep both.*resume/s);
  expect(draw("unsent")).toMatch(/Stuck.*Keep both.*Not sent/s);
  const lead = { ...threads[0], links: [], id: "lead", title: "Coordinator", status: "running" as const };
  const forwarded = page([{ ...question, answer: { id: "a", itemId: "q", revision: 1, delivery: "queued", queuedOn: lead.id,
    kind: "ask-back", note: "Why?", choice: null } } as DashboardItem], [lead]);
  expect(forwarded).toMatch(/In progress.*Working.*Keep both.*Coordinator/s);
  buttons.get("Open thread: Keep both?")!();
  expect(onOpen).toHaveBeenLastCalledWith(lead.id);
});

it("keeps both changes in progress through background checks and a resumed turn, then offers recovery", () => {
  const changes = ["Color?", "Size?"].map((question, i) => item({ kind: "question", question, context: "", options: [], decided: null },
    { id: "q" + i, revision: 1, projectId: "web", state: "changing", unconfirmed: true,
      answer: { id: "a" + i, itemId: "q" + i, revision: 1, delivery: "sent", kind: "change", choice: "New" } }));
  const draw = (status: Thread["status"], otherTasks = 0) => page(changes, [{ ...threads[0], links: [], status }], [], { t: { subagents: 0, otherTasks } });
  for (const html of [draw("idle", 2), draw("idle", 1), draw("running")]) {
    expect(html).toMatch(/In progress.*Color.*Being changed.*Size.*Being changed/s);
    expect(html).not.toMatch(/Waiting for you|Stuck|finished without saying|Answered questions/);
    expect(html.match(/Being changed/g)).toHaveLength(2);
  }
  const done = draw("idle");
  expect(done).toContain("Stuck");
  expect(done.match(/finished without saying/g)).toHaveLength(2);
  expect(done).not.toMatch(/In progress|Waiting for you/);
});

it("keeps an unread report out of Ready while the phone sends its last answer", async () => {
  const snapshot = { items: [item({ kind: "question", question: "Keep both?", context: "", options: [], decided: null })], closed: [] };
  const cards = dashboardCards(snapshot, { client: "me", paired: false }, () => false);
  let finish!: (ok: boolean) => void;
  const sending = sendAnswer(cards.waiting[0], () => new Promise(resolve => { finish = resolve; }));
  try {
    const saved = { snapshot, failed: null, cards: { ...cards, waiting: [] } };
    const html = renderToStaticMarkup(createElement(DashboardPage, { projects, threads: [{ ...threads[0], attentionAt: 1, links: [] }],
      waiting: [], saved, tasks: {}, settings: null, loadRemoteImages: false, loaded: true, linked: null, onOpen }));
    expect(html).toMatch(/In progress.*Keep both.*Sending answer/s);
    expect(html).not.toMatch(/Waiting for you|Ready to look at|Stuck/);
  } finally {
    finish(true);
    await sending;
  }
});

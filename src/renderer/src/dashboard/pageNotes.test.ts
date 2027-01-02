import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { notesByPr, type DashboardItem } from "@shared/dashboard";
import type { DesktopState } from "@shared/desktop";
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
import { ThingsToTry } from "./ThingsToTry";

// What agents wrote reaches its rows. Every fold except Show more is open, as static markup can't be clicked.
let failed: string | null = null;
const retry = vi.hoisted(() => ({ live: vi.fn(), saved: vi.fn() }));
vi.mock("./useDashboardLive", () => ({ useDashboardLive: () => ({ live, failed: failed && "Timed out.", retry: retry.live }) }));
vi.mock("./useReport", () => ({ useReport: () => ({ failed: null, reply: null, retry: vi.fn() }) }));
vi.mock("./keep", async (original) => ({ ...await original<object>(), useKept: (key: string, initial: unknown) => [(key.startsWith("fold:") && !key.endsWith("/rest")) || initial, vi.fn()] }));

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
const page = (written: DashboardItem[] | null, shown = threads, actions: DashboardAction[] = [], tasks: Record<string, TaskCounts> = {}, peers: DesktopState[] = []) => {
  const snapshot = written && { items: written, closed: [], actions };
  const saved: SavedCards = { snapshot, failed, retry: retry.saved, cards: snapshot && dashboardCards(snapshot, { client: "me", paired: false }, () => false) };
  return renderToStaticMarkup(createElement(DashboardPage, { projects, threads: shown, waiting: [], saved, tasks, settings: null, loadRemoteImages: false, loaded: true, linked: null, peers, onOpen }));
};

it("puts notes, results and suggestions on the page", () => {
  const all = page([note({}), item({ kind: "outcome", title: "Formats compared", text: "CSV" }), item({ kind: "suggestion", title: "Faster start", why: "slow", prompt: "Go" })]);
  expect(all).toContain("2 ready to look at");
  // Its description says so.
  expect(all).not.toContain("rounding");
  expect(all).toContain("Formats compared");
  expect(all).toContain("Faster start");
});

it("counts a linked review once alongside local results, demos and saved previews", () => {
  const peer = { online: true, device: "12345678", name: "Studio", readyElsewhere: ["acme/web#1"],
    readyPrs: [{ ref: "acme/web#1", title: "Linked review", threadId: "remote", below: null }] } as unknown as DesktopState;
  const result = (title: string, extra = {}) => item({ kind: "outcome", title, text: "Details", ...extra }, { id: title });
  const html = page([note({}), result("Comparison"), result("Walkthrough", { experience: { kind: "demo" } }),
    result("Recording", { saved: true })], threads, [], {}, [peer]);
  expect(html).toContain("2 ready to look at · 1 to try");
  expect(html).toMatch(/Linked review.*Studio.*Comparison.*Things to try.*Walkthrough.*Saved for later.*Recording/s);
  expect(html).not.toContain("Tax line");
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
  const idea = item({ kind: "suggestion", title: "Faster start", why: "slow", prompt: "Go" }, { id: "idea", revision: 3 }) as Suggestion;
  const previous = { ...idea, revision: 2, body: { ...idea.body, prompt: "Earlier wording" } };
  const row = (item: Suggestion, expanded: Suggestion) => renderToStaticMarkup(createElement(SuggestionRow, { item, thread: undefined, project: "web", expanded, onToggle: vi.fn(), onOpen: vi.fn() }));
  expect(row(previous, previous)).toContain("Earlier wording");
  expect(row(idea, previous)).not.toContain("Start thread");
  expect(row(idea, idea)).toContain("Start thread");
  buttons.get("Start thread: Faster start")!();
  await vi.waitFor(() => expect(toast.success).toHaveBeenCalledWith("Started Faster start", expect.anything()));
  expect(nimis.startDashboardItem).toHaveBeenCalledWith("idea", 3);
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
  expect(without).toContain("Couldn&#x27;t load agents&#x27; latest questions, notes, results and suggestions. Pull requests marked ready are in In progress or Not ready yet. Disconnected.");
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

it("shows a stack that isn't ready apart from Ready, with why, its order and an open question, but no Ship", () => {
  const [{ links: [bottom] }] = threads;
  const stack = [{ ...threads[0], links: [{ ...bottom, pr: { ...bottom.pr!, checks: "pending" } }, { ...bottom, ref: "acme/web#2", title: "Totals", pr: { ...bottom.pr!, below: 1 } }] }] as Thread[];
  const question = item({ kind: "question", question: "Which format?", context: "", options: [], recommended: null, why: null, held: null, carryingOn: null, decided: null },
    { id: "q", revision: 1, projectId: "web", answer: null, closed: null, stage: null, outdated: null, unconfirmed: false });
  const html = page([note({ stack: { title: "Receipts", at: 1 } }), { ...note({}), id: "two", pr: "acme/web#2" }, question], stack);
  expect(html).toMatch(/Not ready yet <span[^>]*>1<.*Receipts <span[^>]*>stack of 2<.*#1 checks running.*its agent has a question.*web #1, #2/s);
  expect(html).not.toMatch(/Ready to look at|>Ship<|>Stuck |stopped/);
  expect(html).toContain("1 not ready yet");
  // The question isn't the only thing that says so.
  expect(page([note({})], stack)).not.toContain("Nothing needs you");
  const { held } = dashboard({ projects, threads: stack, waiting: [], tasks: {}, live, notes: notesByPr([note({}), { ...note({}), id: "two", pr: "acme/web#2" }]) });
  const open = renderToStaticMarkup(createElement(Ready, { setReading: vi.fn(), context, nameOf: () => "web", reviews: [], items: [], held, stuck: [], outcomes: [], threads: stack, reading: held[0].id }));
  expect(open).toMatch(/Tax line.*Checks running.*Totals.*Waiting for #1 below it to be ready.*Ask anything…/s);
  expect(open).not.toContain("fix it");
  // Closed, it names what needs work before what only waits, and who is on it.
  const failing = [{ ...stack[0], status: "running" }].map(t => ({ ...t, links: [t.links[0], { ...t.links[1], pr: { ...t.links[1].pr!, checks: "failing" } }] })) as Thread[];
  expect(page([note({}), { ...note({}), id: "two", pr: "acme/web#2" }], failing)).toMatch(/Not ready yet.*#2 checks failed.*· its agent is working/s);
  const left = [failing[0], { ...failing[0], id: "other", status: "idle", links: [failing[0].links[1]] }] as Thread[];
  left[0] = { ...left[0], links: [failing[0].links[0]] };
  expect(page([note({}), { ...note({}), id: "two", threadId: "other", pr: "acme/web#2" }], left)).toMatch(/Not ready yet.*#2 checks failed, nobody on it.*#1’s agent is working/s);
  // Whose question it is, as an answer won't help the other.
  const asks = item({ ...question.body, kind: "question" }, { ...question, id: "q2", threadId: left[0].id, pr: "acme/web#1" });
  expect(page([note({}), { ...note({}), id: "two", threadId: "other", pr: "acme/web#2" }, asks], [{ ...left[0], status: "idle" }, left[1]] as Thread[])).toMatch(/#2 checks failed, nobody on it.*#1’s agent has a question/s);
  // Each is said of the right agent when both show.
  expect(page([note({}), { ...note({}), id: "two", threadId: "other", pr: "acme/web#2" }, asks], [{ ...left[0], status: "idle" }, { ...left[1], status: "running" }] as Thread[])).toMatch(/#2 checks failed<\/span> · its agent is working · <[^>]*>#1’s agent has a question/);
  // One that another thread asked has no agent here to name.
  expect(page([note({}), { ...note({}), id: "two", pr: "acme/web#2" }, item({ ...question.body, kind: "question" }, { ...question, id: "q3", threadId: "elsewhere", pr: "acme/web#2" })], stack)).toMatch(/#1 checks running.*question open.*web #1, #2/s);
  // One a request left out waits by itself, with nothing to ship it.
  const request = { threadId: stack[0].id, reviews: [{ ref: "acme/web#1", revision: "v" }], ship: true, status: "queued" as const };
  const { held: [rest] } = dashboard({ projects, threads: stack, waiting: [], tasks: {}, live, actions: [request], notes: notesByPr([note({}), { ...note({}), id: "two", pr: "acme/web#2" }]) });
  const alone = renderToStaticMarkup(createElement(Ready, { setReading: vi.fn(), context, nameOf: () => "web", reviews: [], items: [], held: [rest], stuck: [], outcomes: [], threads: stack, reading: rest.prs[0].id }));
  expect(alone).toMatch(/Totals.*Waiting for #1 below it to be ready · not in your Ship request.*Ask anything…/s);
  expect(alone).not.toMatch(/>Ship<|fix it|stopped/);
  // Several keep the whole stack's name, though each has the one it was marked with.
  const three = [{ ...stack[0], links: [...stack[0].links, { ...stack[0].links[1], ref: "acme/web#3", pr: { ...stack[0].links[1].pr!, below: 2 } }] }] as Thread[];
  const old = { stack: { title: "Old name", at: 1 } };
  const { held: more } = dashboard({ projects, threads: three, waiting: [], tasks: {}, live, actions: [request],
    notes: notesByPr([note({ stack: { title: "Receipts", at: 2 } }), { ...note(old), id: "two", pr: "acme/web#2" }, { ...note(old), id: "three", pr: "acme/web#3" }]) });
  const several = renderToStaticMarkup(createElement(Ready, { setReading: vi.fn(), context, nameOf: () => "web", reviews: [], items: [], held: more, stuck: [], outcomes: [], threads: three, reading: null }));
  expect(several).toMatch(/Receipts <span[^>]*>rest of stack, 2 PRs</);
  expect(several).not.toMatch(/>Ship<|Old name/);
});

it("offers a reply to an idle report listed in In progress", () => {
  // How it ended isn't known yet.
  const worker = { ...threads[0], links: [], attentionAt: 1 };
  const { progress } = dashboard({ projects, threads: [worker], waiting: [], tasks: {}, live: null, notes: new Map() });
  const row = renderToStaticMarkup(createElement(InProgress, { items: progress, tasks: {}, reading: progress[0].id, context, nameOf: () => "web", setReading: vi.fn() }));
  expect(row).toContain("Ask, or say what’s next…");
});

it("counts only unsaved options, keeps older results in Ready and never launches from a preview", async () => {
  const organizeOutcome = vi.fn(async () => {});
  const dashboardReply = vi.fn(async () => "sent");
  vi.stubGlobal("window", { nimis: { organizeOutcome, dashboardReply } });
  const result = { kind: "outcome", text: "Fly over the ridge", choices: ["Start flight", "Check controls"] };
  const flight = item({ ...result, title: "Flight", experience: { kind: "playtest", seconds: 75 } }, { id: "flight", revision: 1 }) as Outcome;
  const sound = item({ ...result, title: "Wind", experience: { kind: "listen" }, saved: true }, { id: "sound", revision: 3 });
  const old = item({ kind: "outcome", title: "Older demo", text: "Read this" }, { id: "old", revision: 1 }) as Outcome;
  const html = page([old, flight, sound], []);
  expect(html).toContain("1 ready to look at · 1 to try");
  expect(html).toMatch(/Older demo.*Things to try.*1 min 15 sec.*Flight.*How to play.*Saved for later.*Wind.*How to listen/s);
  expect(html).not.toContain("Start flight");
  expect(page([sound], [])).toContain("All caught up.");
  expect(page([sound], [])).not.toMatch(/ready to look at|to try|Nothing needs you/);
  buttons.get("Save for later: Flight")!();
  buttons.get("Restore: Wind")!();
  expect(organizeOutcome.mock.calls).toEqual([["flight", 1, "save"], ["sound", 3, "restore"]]);
  const props = { threads, context, nameOf: () => "web", setReading: vi.fn() };
  renderToStaticMarkup(createElement(Ready, { ...props, reviews: [], items: [], stuck: [], outcomes: [old], reading: "outcome:old" }));
  buttons.get("Move to Things to try: Older demo")!();
  expect(organizeOutcome).toHaveBeenLastCalledWith("old", 1, "try");
  const expanded = (list: Thread[]) => renderToStaticMarkup(createElement(ThingsToTry, { ...props, items: [flight], later: [], threads: list, reading: "preview:flight:1" }));
  expect(expanded([])).toContain("The original thread is gone");
  expect(expanded(threads)).toMatch(/Fly over the ridge.*Sending a message.*Start flight.*Check controls.*Open thread/s);
  expect(expanded([{ ...threads[0], assistantDisabled: true }])).not.toContain("Sending a message");
  expect(dashboardReply).not.toHaveBeenCalled();
  buttons.get("Check controls")!();
  expect(dashboardReply).toHaveBeenCalledWith("t", { target: { outcome: "flight", revision: 1 }, text: "", choice: "Check controls" });
  await vi.waitFor(() => expect(submissions()).toMatchObject([{ item: "flight", status: "sent" }]));
  reconciled(submissions());
  vi.unstubAllGlobals();
});

it("shows pending results only in progress or stuck, keeping other options in their own sections", () => {
  const result = (title: string, extra = {}) => item({ kind: "outcome", title, text: "Details", ...extra }, { id: title });
  const experience = { kind: "demo", group: "Flights" };
  const shown = [{ ...threads[0], links: [] }];
  const items = [result("Both", { experience: { ...experience, combined: true } }), result("Lift", { experience }),
    result("Steering", { experience, saved: true }), result("Report")];
  const action = (item: string, status: DashboardAction["status"]): DashboardAction => ({ item, status, threadId: "t", reviews: [], ship: false });
  const sending = page(items, shown, [action("Both", "sending"), action("Steering", "queued"), action("Report", "paused")]);
  expect(sending).toMatch(/1 stuck · 1 to try.*Stuck.*Report.*Queue paused.*Things to try.*Lift.*In progress.*Steering.*Queued.*Both.*Sending…/s);
  expect(sending).not.toMatch(/Ready to look at|Saved for later|Combined session|Restore/);
  for (const title of ["Both", "Steering", "Report"]) expect(sending.split(">" + title + "<")).toHaveLength(2);
  // A refused send leaves the result in its original section.
  expect(page(items, shown)).toMatch(/1 ready to look at · 2 to try.*Report.*Things to try.*Combined session.*Both.*Lift.*Saved for later.*Steering/s);
});

it("counts hidden options and keeps the current preview visible if another group pushes it past the cutoff", () => {
  const options = Array.from({ length: 16 }, (_, i) => item({
    kind: "outcome", title: String(i), text: "Try it", experience: { kind: "demo", group: i < 10 ? undefined : i < 13 ? "One" : "Two" },
  }, { id: String(i), projectId: "web", revision: 1 }) as Outcome);
  expect(page(options, [])).toMatch(/16 to try.*Show 6 more/s);
  const expanded = renderToStaticMarkup(createElement(ThingsToTry, { items: options, later: [], threads, context,
    nameOf: () => "web", reading: "preview:11:1", setReading: vi.fn() }));
  expect(expanded).toMatch(/One.*Try it.*Reply to Work.*Show less/s);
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

it("gives adjacent full-control and local reviews their own native Ship, with no shortcut for a blocked top", async () => {
  const { combined } = await import("./combined");
  const head = "a".repeat(40);
  const worker = (n: number, below: number | null) => ({
    ...threads[0],
    links: [{ ...threads[0].links[0], title: "Tax " + n, ref: "acme/web#" + n, pr: { ...threads[0].links[0].pr!, head, below } }],
  });
  const peer = {
    name: "Studio",
    device: "studio01",
    trustId: "remote",
    online: true,
    directory: {
      control: true,
      projects,
      approvals: [],
      tasks: {},
      threads: [worker(2, null)],
      dashboard: { snapshot: { items: [{ ...note({ reviewedHead: head }), pr: "acme/web#2" }], closed: [] }, live },
    },
  } as unknown as DesktopState;
  const local = { items: [note({ reviewedHead: head })], closed: [] };
  const here = [worker(1, null)];
  const render = () => {
    const all = combined([peer], local);
    return renderToStaticMarkup(
      createElement(DashboardPage, {
        projects: [...projects, ...all.projects],
        threads: [...here, ...all.threads],
        saved: { snapshot: all.snapshot, cards: null, failed: "test" },
        waiting: [],
        tasks: {},
        settings: null,
        loadRemoteImages: false,
        loaded: true,
        linked: null,
        extra: all.live,
        peers: all.legacy,
        onOpen,
      }),
    );
  };
  const html = render();
  expect(html.match(/>Ship</g)).toHaveLength(2);
  expect(html).toContain("Studio · studio01 · web acme/web#2");
  for (const [owner, below] of [[here, 2], [peer.directory!.threads, 1]] as const) {
    owner.push({ ...worker(3, below), id: "asleep", snoozedUntil: Date.now() + 60000 });
    expect(render()).toContain("Wake acme/web#3 to ship the stack");
    expect(render().match(/>Ship</g)).toHaveLength(1);
    owner.pop();
  }
  here.push({ ...worker(3, 2), id: "dismissed" });
  Object.assign(local, { dismissed: ["acme/web#3"] });
  expect(render()).toContain("Check the missing review for acme/web#3");
  expect(render().match(/>Ship</g)).toHaveLength(1);
  here.pop();
  Object.assign(local, { dismissed: [] });
  peer.directory!.threads[0].links.push({ ...worker(3, 2).links[0], state: "draft" });
  expect(render().match(/>Ship</g)).toHaveLength(1);
  peer.online = false;
  expect(render()).not.toContain("Tax 2");
  peer.missingStackBases = ["acme/web#1"];
  expect(render()).toContain("Reconnect Studio");
  expect(render()).not.toContain(">Ship<");
  peer.online = true;
  delete peer.missingStackBases;
  expect(render().match(/>Ship</g)).toHaveLength(1);
});

it("uses the elected review owner in either directory order and projects live work before notes load", async ()=>{
  const {combined}=await import("./combined");
  const peer=(trustId:string,electedReviews:string[])=>({online:true,trustId,electedReviews,directory:{threads,projects,approvals:[],control:true,tasks:{},dashboard:{live,snapshot:{items:[note({})],closed:[]}}}} as unknown as DesktopState);
  const winner=peer("one",["acme/web#1"]), loser=peer("two",[]);
  for(const peers of [[winner,loser],[loser,winner]]){
    expect(combined(peers,null).live.open["paired/one/t"]).toEqual(live.open.t);
    expect(combined(peers,{items:[],closed:[]}).snapshot?.items.map(i=>i.threadId)).toEqual(["paired/one/t"]);
  }
});

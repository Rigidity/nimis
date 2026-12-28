import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { notesByPr, type DashboardItem } from "@shared/dashboard";
import type { Project, Thread } from "@shared/types";
import { dashboardCards, type SavedCards } from "../dashboardItems";
import { DashboardPage } from "./DashboardPage";
import { dashboard } from "./model";
import type { Outcome, Suggestion } from "./notes";
import { Ready } from "./Ready";
import type { ReportContext } from "./Report";
import { InProgress } from "./Rest";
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
const page = (written: DashboardItem[] | null, shown = threads) => {
  const snapshot = written && { items: written, closed: [] };
  const saved: SavedCards = { snapshot, failed, retry: retry.saved, cards: snapshot && dashboardCards(snapshot, { client: "me", paired: false }, () => false) };
  return renderToStaticMarkup(createElement(DashboardPage, { projects, threads: shown, waiting: [], saved, tasks: {}, settings: null, loadRemoteImages: false, loaded: true, linked: null, onOpen: vi.fn() }));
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

it("counts only unsaved options, keeps older results in Ready and never launches from a preview", async () => {
  const organizeOutcome = vi.fn(async () => {});
  const dashboardReply = vi.fn();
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
  vi.unstubAllGlobals();
});

it("counts hidden options in the same units as the Things to try heading", () => {
  const options = Array.from({ length: 16 }, (_, i) => item({
    kind: "outcome", title: String(i), text: "Try it", experience: { kind: "demo", group: i < 10 ? undefined : i < 13 ? "One" : "Two" },
  }, { id: String(i), projectId: "web" }));
  expect(page(options, [])).toMatch(/16 to try.*Show 6 more/s);
});

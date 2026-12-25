import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { ApprovalRequest, Thread } from "@shared/types";
import type { DashboardLive } from "@shared/dashboardPage";
import { DashboardPage, liveKey, summary } from "./DashboardPage";
import { Groups } from "./parts";
import { Report } from "./Report";
import { DashboardButton } from "./DashboardButton";
import { needsYou, type WaitingItem } from "./model";
import { prDetail } from "./Ready";
import { Waiting } from "./Waiting";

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
const waiting = (items: WaitingItem[]) => html(createElement(Waiting, { items, nameOf: () => "web", onOpen: vi.fn() }));

it("shows what a permission is for, with only a way to its thread", () => {
  const page = waiting([permission]);
  expect(page).toContain("Title p wants to run a command");
  expect(page).toContain("rm -rf build");
  const buttons = page.match(/<button.*?<\/button>/gs) ?? [];
  expect(buttons.map((b) => b.replace(/<[^>]*>/g, ""))).toEqual(["Open"]);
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
    prDetail({ kind: "pr", id: "pr", thread: thread("a"), since: 1, holdsUp: 0, link: link(1, checks as string, { pr: { checks, review } }), ...extra }, "acme/web");
  expect(detail({}, null)).toBe("no checks");
  expect(detail({ holdsUp: 2, basedOn: link(4, "passing") }, "passing", "approved")).toBe("checks passed · approved · goes on top of #4 · holds up 2 other PRs");
});

it("shows nothing for an empty part", () => {
  expect(waiting([])).toBe("");
});

it("sums up the page, naming linked computers only when something waits there", () => {
  const some = (n: number) => Array.from({ length: n }) as never[];
  expect(summary({ waiting: some(2), ready: some(1) }, null)).toBe("2 waiting for you · 1 ready to look at");
  expect(summary({ waiting: [], ready: [] }, 3)).toBe("3 on linked computers, in the sidebar");
  expect(summary({ waiting: [], ready: [] }, 0)).toBe("All caught up on this computer.");
  expect(summary({ waiting: [], ready: [] }, null)).toBe("All caught up.");
});

it("says the count to a screen reader", () => {
  const button = (needs: number) => html(createElement(DashboardButton, { needs, current: true, onOpen: vi.fn() }));
  expect(button(1)).toContain('aria-label="Dashboard, 1 needs you"');
  expect(button(0)).toContain('aria-label="Dashboard"');
  expect(button(0)).toContain('aria-current="page"');
});

const idle = (id: string, extra: Partial<Thread> = {}) => ({ ...thread(id), status: "idle", settledAt: null, snoozedUntil: null, attentionAt: null, parentId: null, createdAt: 1, updatedAt: 1, ...extra }) as Thread;
const link = (n: number, checks: string, extra: object = {}) => ({ kind: "github-pr", ref: `acme/web#${n}`, url: `https://github.com/acme/web/pull/${n}`, title: `Change ${n}`, role: "implementing", state: "open", createdAt: 1, updatedAt: 1,
  pr: { checks, review: null, unresolved: 0, conflicts: false }, ...extra }) as unknown as Thread["links"][number];
const live = (threads: Thread[] = [], stopped: string[] = []): DashboardLive =>
  ({ since: 1, merged: {}, open: Object.fromEntries(threads.map((t) => [t.id, { stopped: t.status === "idle" ? stopped.includes(t.id) : null, coordinators: [], heardBy: [] }])) });
const page = (threads: Thread[], loaded = true, failure?: string) => html(createElement(DashboardPage, {
  projects: [{ id: "web", name: "web", githubRepo: "acme/web" } as never], threads, waiting: needsYou({ threads, approvals: [] }), tasks: {}, settings: null, loadRemoteImages: false, loaded, failure, linked: null, onOpen: vi.fn(),
}));

it("claims nothing before it knows, and records no look until then", () => {
  Object.assign(state, { live: live(), failed: null });
  const loading = page([], false);
  expect(loading).toContain("Loading…");
  expect(loading).not.toMatch(/caught up|Nothing needs you/);
  expect(state.showing).toBe(false);
  const failed = page([], false, "Couldn't load your projects and threads.");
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

it("draws each part, with a way to review a PR and read a report", () => {
  const threads = [idle("pr", { links: [link(1, "passing")] }), idle("done", { attentionAt: 1 }), idle("cut", { attentionAt: 1 }), idle("busy", { status: "running" }), idle("old", { settledAt: 5 })];
  Object.assign(state, { live: live(threads, ["cut"]), failed: null });
  const drawn = page(threads);
  expect(drawn).toMatch(/<a [^>]*href="https:\/\/github.com\/acme\/web\/pull\/1"[^>]*>Review<\/a>/);
  expect(drawn).toContain(">Read<");
  expect(drawn).toContain("stopped before it finished");
  expect(drawn).toMatch(/In progress.*Done since/s);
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
  state.report = { reply: { at: 1, text: "", error: "Nimis quit during this turn." } };
  expect(report()).toContain("Nimis quit during this turn.");
  expect(report()).not.toContain("without a report");
  state.report = { reply: { at: 1, text: "Half **way**.", error: "Nimis quit during this turn." } };
  expect(report()).toMatch(/Nimis quit.*way/s);
  state.report = { reply: null };
  expect(report()).toContain("It ended without a report.");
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

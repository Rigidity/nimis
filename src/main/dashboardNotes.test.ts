import { followUpVersion } from "@shared/dashboardPage";
import { remoteCallAllowed } from "./remote";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import type { LinkRecord } from "./links";
import { DASHBOARD_LIMITS, type DashboardBody, marksReady, MAX_CLOSED_SHOWN, prReady } from "@shared/dashboard";
import { NO_PROJECT, type Thread } from "@shared/types";
import { createHandlers } from "./api";
import { MAX_SUGGESTIONS } from "./dashboardNotes";
import { linkedReady } from "./linkedReady";
import { type NimisToolName, nimisMcp } from "./mcp";

async function setUp() {
  const t = await makeProject();
  const start = async (parent?: string) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "work", workspace: "local", permissionMode: "auto" }, parent);
    await waitFor(() => t.statusOf(id) === "idle", "idle");
    return id;
  };
  const link = (threadId: string, ref: string, extra: Partial<LinkRecord> = {}) => t.store.saveLink({ id: `${threadId}/${ref}`, threadId, kind: "github-pr", ref, url: null,
    role: "implementing", source: "agent", title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false, ...extra });
  const call = async (self: string, name: NimisToolName, input: Record<string, unknown>) => {
    const { content: [{ text }], isError } = await nimisMcp(t.backend, self).call(name, input);
    if (isError) throw new Error(text);
    return JSON.parse(text);
  };
  const items = () => t.backend.dashboard.snapshot().items;
  /** How often the page was told to look again. */
  const changes = () => t.events.filter((e) => e.type === "dashboard-changed").length;
  const { linkContext } = t.backend["threadLinks"];
  vi.spyOn(t.backend["threadLinks"], "linkContext").mockImplementation(async (id) => ({ ...await linkContext.call(t.backend["threadLinks"], id), repo: "acme/app" }));
  const lead = await start();
  return { ...t, start, link, call, items, changes, lead, worker: await start(lead) };
}
const note = { changed: "Receipts show the tax line.", tested: "Unit tests. Not refunds.", reviewedHead: "a".repeat(40) };

it("keeps one note per PR, under the thread that did the work whoever writes it", async () => {
  const t = await setUp();
  t.link(t.lead, "acme/app#12");
  t.link(t.worker, "Acme/App#12");
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "https://github.com/acme/app/pull/12/files", lookClosely: "rounding on refunds" });
  expect(t.items()).toMatchObject([{ id: itemId, threadId: t.worker, leadId: t.lead, pr: "Acme/App#12", revision: 1,
    body: { kind: "ready", ...note, lookClosely: "rounding on refunds", notReady: null } }]);
  expect(await t.call(t.lead, "mark_ready", { pr: "#12", notReady: "the refund case\n is still wrong" })).toMatchObject({ itemId });
  expect(() => t.backend.dashboard.dismiss(itemId, 1)).toThrow(/changed/);
  expect(t.items()).toMatchObject([{ id: itemId, threadId: t.worker, revision: 2, body: { notReady: "the refund case is still wrong", changed: null } }]);
  expect(t.changes()).toBe(2);
  // As the next look at GitHub finds it.
  const saw = (state: "open" | "merged", title: string, head?: string) => t.backend["threadLinks"].saveLinks(t.lead, [{ kind: "github-pr", ref: "acme/app#12", url: null, role: "implementing", state, title, ...(head && { pr: { head } as never }) }], "auto");
  saw("open", "Tax line");
  // New commits keep it too: the agent updates it.
  saw("open", "Tax line", "first");
  saw("open", "Tax line", "second");
  expect(t.items()).toHaveLength(1);
  saw("merged", "Tax line");
  expect(t.items()).toEqual([]);
});

it("has an agent name a stack once, for the first PR on top of another", async () => {
  const t = await setUp();
  const pr = (below: number | null) => ({ pr: { below } as never });
  t.link(t.lead, "acme/app#1", pr(null));
  t.link(t.worker, "acme/app#2", pr(1));
  t.link(t.worker, "acme/app#3", pr(2));
  const mark = (n: number, extra: object = {}) => t.call(t.lead, "mark_ready", { ...note, pr: `acme/app#${n}`, ...extra });
  const titles = () => Object.fromEntries(t.items().map((i) => [i.pr!.slice(-1), i.body.kind === "ready" ? i.body.stack?.title : null]));
  await mark(1);
  await expect(mark(2)).rejects.toThrow("Give stackTitle too");
  await mark(2, { stackTitle: "CSV\n import" });
  await mark(3);
  expect(titles()).toEqual({ 1: undefined, 2: "CSV import", 3: "CSV import" });
  // Saying why one isn't ready needs none, and keeps what it had.
  await t.call(t.lead, "mark_ready", { pr: "acme/app#2", notReady: "a test is missing" });
  await mark(3, { stackTitle: "Imports" });
  const given = t.items().find((i) => i.pr === "acme/app#3")!.body;
  await mark(3);
  expect(titles()).toEqual({ 1: undefined, 2: "CSV import", 3: "Imports" });
  expect(t.items().find((i) => i.pr === "acme/app#3")!.body).toEqual(given);
});

it("reports a lower PR holding up the stack until its checks pass, even outside the caller's own notes", async () => {
  const t = await setUp();
  const link = (thread: string, ref: string, below: number | null, checks: "pending" | "passing" = "passing") => t.link(thread, ref, {
    pr: { head: note.reviewedHead, checks, running: checks === "pending" ? 1 : 0, failed: [], review: null, unresolved: 0, conflicts: false, below },
  });
  link(t.lead, "Acme/App#23", null, "pending");
  link(t.worker, "acme/app#12", 23, "pending");
  link(t.worker, "acme/app#13", 12);
  const mark = (pr: string) => t.call(t.worker, "mark_ready", { ...note, pr, stackTitle: "Receipts" });
  const listed = async () => (await t.call(t.worker, "list_dashboard", {})).items;
  await t.call(t.lead, "mark_ready", { ...note, pr: "#23" });
  expect((await mark("#12")).notListed).toBe("checks running");
  link(t.worker, "acme/app#12", 23);
  expect((await mark("#12")).notListed).toMatch(/#23.*checks running/);
  expect((await mark("#13")).notListed).toContain("#12");
  expect(await listed()).toMatchObject([{ notListed: expect.stringMatching(/#23.*checks running/) }, { notListed: expect.stringContaining("#12") }]);
  link(t.lead, "Acme/App#23", null);
  const cleared = await listed();
  expect(cleared).toHaveLength(2);
  for (const item of cleared) expect(item).not.toHaveProperty("notListed");
  t.backend.snoozeThread(t.lead, 60);
  expect(await mark("#12")).not.toHaveProperty("notListed");
  t.backend.unsnoozeThread(t.lead);
  link(t.lead, "Acme/App#23", 13);
  expect((await mark("#12")).notListed).toContain("#23");
  link(t.lead, "Acme/App#23", null);
  await t.call(t.lead, "mark_ready", { pr: "#23", notReady: "private reason" });
  expect((await mark("#12")).notListed).toBe("waiting for #23 below it to be ready");
});

it("looks at GitHub before marking a PR it hasn't seen, and marks it anyway if that fails", async () => {
  const t = await setUp();
  t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Quotes", state: "open",
    status: { head: "second", checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below: 1 } });
  t.link(t.worker, "acme/app#2");
  const mark = (extra: object = {}) => t.call(t.worker, "mark_ready", { ...note, pr: "acme/app#2", ...extra });
  await expect(mark()).rejects.toThrow("Give stackTitle too");
  t.link(t.worker, "acme/app#3");
  t.github.failWith = new Error("offline");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  await t.call(t.worker, "mark_ready", { ...note, pr: "acme/app#3" });
  expect(t.items()).toMatchObject([{ pr: "acme/app#3" }]);
  // Nor does GitHub hanging hold it up.
  t.link(t.worker, "acme/app#4");
  vi.spyOn(t.backend, "refreshLinks").mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  const marked = t.backend.notes.markReady(t.worker, { ...note, pr: "acme/app#4" });
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(marked).resolves.toMatchObject({ pr: "acme/app#4" });
});

it("keeps a marked PR ready across a restart, before GitHub answers again and while it works out conflicts", async () => {
  const t = await setUp();
  const put = (conflicts: boolean | null) => t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Tax line", state: "open",
    status: { head: "a".repeat(40), checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts, below: null } });
  t.link(t.worker, "acme/app#12");
  put(false);
  await t.backend.refreshLinks();
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "acme/app#12" });
  await t.backend.shutdown();

  t.github.failWith = new Error("offline");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  let now = Date.now();
  const again = await makeBackend(t.dir, { github: t.github, backend: { now: () => now } });
  /** What the page reads about it: the mark, GitHub's last word on it and the PR below it, and how its thread ended. */
  const seen = () => {
    const link = again.thread(t.worker)!.links[0];
    return { marks: again.backend.dashboard.snapshot().items.map((i) => [i.id, i.revision, i.state]), ready: prReady(link), below: link.pr?.below, stopped: again.backend.dashboardLive(false).open[t.worker].stopped };
  };
  const listed = { marks: [[itemId, 1, "open"]], ready: true, below: null, stopped: false };
  expect(seen()).toEqual(listed);
  /** What the page has after GitHub is asked once more, past any wait after a failure. */
  const look = async () => {
    now += 5 * 60_000;
    const asked = t.github.queries.length;
    await again.backend.refreshLinks();
    expect(t.github.queries.length).toBeGreaterThan(asked);
    return seen();
  };
  expect(await look()).toEqual(listed);
  t.github.failWith = null;
  put(null);
  expect(await look()).toEqual(listed);
  // What it does find still counts.
  put(true);
  expect(await look()).toEqual({ ...listed, ready: false });
  warn.mockRestore();
});

it("keeps a mark from before notes named a commit through a restart and a push", async () => {
  const t = await setUp();
  const put = (c: string, checks: "passing" | "failing" = "passing") => t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Tax line", state: "open",
    status: { head: c.repeat(40), checks, failed: [], running: 0, review: null, unresolved: 0, conflicts: false, below: null } });
  t.link(t.worker, "acme/app#12");
  put("a");
  await t.backend.refreshLinks();
  t.store.dashboard.add({ body: { kind: "ready", changed: "It", tested: "Tests", lookClosely: null, notReady: null }, threadId: t.worker, leadId: null,
    threadTitle: "Worker", projectId: t.project.id, projectName: "app", pr: "acme/app#12" }, Date.now());
  await t.backend.shutdown();
  let now = Date.now();
  const again = await makeBackend(t.dir, { github: t.github, backend: { now: () => now } });
  for (const [c, checks, why] of [["a", "passing", null], ["b", "passing", null], ["b", "failing", "checks failed"]] as const) {
    put(c, checks);
    now += 5 * 60_000;
    await again.backend.refreshLinks();
    expect(again.thread(t.worker)!.links[0].pr?.head).toBe(c.repeat(40));
    expect(again.backend.notes.whyNotListed(again.backend.dashboard.snapshot().items[0])).toBe(why);
    expect(linkedReady(again.store, again.backend.listThreads(), "grant", true, { tracked: [], edits: {} }).items).toHaveLength(why ? 0 : 1);
  }
});

it("records a review while CI runs, which counts only for that commit's own passing checks", async () => {
  const t = await setUp();
  const [first, second] = ["a", "b"].map((c) => c.repeat(40));
  let now = Date.now();
  const put = (head: string, checks: "pending" | "failing" | "passing" | null) => t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Tax line", state: "open",
    status: { head, checks, failed: [], running: checks === "pending" ? 1 : 0, review: null, unresolved: 0, conflicts: false, below: null } });
  /** Whether the page has it as ready, once GitHub has been asked again. */
  const listed = async (b = t) => {
    now += 5 * 60_000;
    await b.backend.refreshLinks();
    const [item] = b.backend.dashboard.snapshot().items;
    return item.body.kind === "ready" && marksReady(item.body, b.thread(t.worker)!.links[0]);
  };
  const review = (reviewedHead: string) => t.call(t.worker, "mark_ready", { ...note, pr: "#12", reviewedHead });
  t.link(t.worker, "acme/app#12");
  put(first, "pending");
  // It looks at GitHub first, which hadn't said anything about the PR.
  const recorded = await review(first.toUpperCase());
  expect(recorded.notListed).toBe("checks running");
  expect(t.items()).toMatchObject([{ revision: 1, body: { ...note, notReady: null, reviewedHead: first } }]);
  expect((await t.call(t.worker, "list_dashboard", {})).items).toMatchObject([{ reviewedHead: first, notListed: recorded.notListed }]);
  const seen: boolean[] = [];
  for (const checks of ["pending", "failing", "pending", "passing"] as const) {
    put(first, checks);
    seen.push(await listed());
  }
  expect(seen).toEqual([false, false, false, true]);
  // Nothing wrote the note meanwhile, and no turn was started for it.
  expect(t.items()).toMatchObject([{ revision: 1 }]);
  expect(t.backend.getEvents(t.worker).filter((e) => e.event.kind === "user")).toHaveLength(1);
  // Another commit needs its own review, though its checks pass.
  put(second, "passing");
  expect(await listed()).toBe(false);
  expect((await review(first)).notListed).toBe("GitHub shows commit bbbbbbbbbbbb, not the reviewed one");
  expect(await review(second)).not.toHaveProperty("notListed");
  expect((await t.call(t.worker, "list_dashboard", {})).items[0]).not.toHaveProperty("notListed");
  // The page leaves out what a snoozed or settled thread worked on.
  const why = () => t.backend.notes.whyNotListed(t.items()[0]);
  t.backend.snoozeThread(t.worker, 60);
  expect(why()).toBe("its thread is snoozed");
  t.backend.unsnoozeThread(t.worker);
  expect(why()).toBeNull();
  // Taken back by a hold, which no check lifts.
  await t.call(t.worker, "mark_ready", { pr: "#12", notReady: "CI is still running" });
  expect(t.items()[0].body).not.toHaveProperty("reviewedHead");
  expect(await listed()).toBe(false);
  await review(second);
  put(second, null);
  expect(await listed()).toBe(false);
  expect((await review(second)).notListed).toBe("no checks reported yet");
  // Nor does saying there's no CI carry a review over to another commit, with checks or without.
  expect(await t.call(t.worker, "mark_ready", { ...note, pr: "#12", reviewedHead: second, noCi: true })).not.toHaveProperty("notListed");
  expect(await listed()).toBe(true);
  for (const checks of [null, "passing"] as const) {
    put(first, checks);
    expect(await listed()).toBe(false);
  }
  // Right after a push, it looks at GitHub before it says anything about that commit.
  put(second, "passing");
  expect(await review(second)).not.toHaveProperty("notListed");
  // It's kept over a restart, and still goes by what GitHub says then.
  put(second, "pending");
  await review(second);
  await listed();
  await t.backend.shutdown();
  const again = await makeBackend(t.dir, { github: t.github, backend: { now: () => now } }) as unknown as typeof t;
  expect(await listed(again)).toBe(false);
  put(second, "passing");
  expect(await listed(again)).toBe(true);
});

it("takes a review only of one full commit, and never together with a hold", async () => {
  const t = await setUp();
  t.link(t.worker, "acme/app#12");
  for (const reviewedHead of ["abc1234", "main", ""]) await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12", reviewedHead })).rejects.toThrow(/full SHA/);
  await expect(t.call(t.worker, "mark_ready", { pr: "#12", reviewedHead: "a".repeat(40) })).rejects.toThrow(/changed and tested/);
  // GitHub hasn't shown whether there are checks, and the claim that there are none names no commit.
  for (const noCi of [undefined, true]) await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12", reviewedHead: undefined, noCi })).rejects.toThrow(/Give reviewedHead/);
  await expect(t.call(t.worker, "mark_ready", { pr: "#12", noCi: true, notReady: "CI runs" })).rejects.toThrow(/not both/);
  await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12", reviewedHead: "a".repeat(40), notReady: "CI runs" })).rejects.toThrow(/not both/);
  expect(t.items()).toEqual([]);
});

it("doesn't write over a hold or a dismissal that came while it asked GitHub", async () => {
  const t = await setUp();
  t.link(t.worker, "acme/app#12");
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "#12" });
  const during = (change: () => void) => vi.spyOn(t.backend, "refreshLinks").mockImplementationOnce(async () => change());
  during(() => void t.store.dashboard.markReady(t.items()[0] as never, { body: { ...t.items()[0].body, notReady: "the user asked to hold it" } as never, threadId: t.worker, threadTitle: "", projectId: t.project.id, projectName: "", leadId: t.lead, pr: "acme/app#12" }, 9));
  await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12" })).rejects.toThrow(/changed or put away meanwhile/);
  expect(t.items()).toMatchObject([{ id: itemId, body: { notReady: "the user asked to hold it" } }]);
  during(() => void t.backend.dashboard.dismiss(itemId));
  await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12" })).rejects.toThrow(/changed or put away meanwhile/);
  expect(t.items()).toEqual([]);
});

it("credits the worker though its lead writes first, and drops only the note whose PR closed", async () => {
  const t = await setUp();
  for (const pr of ["acme/app#13", "acme/app#14"]) {
    t.link(t.lead, pr);
    t.link(t.worker, pr);
    await t.call(t.lead, "mark_ready", { ...note, pr });
  }
  expect(t.items()).toMatchObject([{ threadId: t.worker, leadId: t.lead }, { threadId: t.worker }]);
  const changed = t.changes();
  t.backend.notes.sawPr({ kind: "github-pr", ref: "Acme/App#13", state: "closed" });
  expect(t.items()).toMatchObject([{ pr: "acme/app#14" }]);
  expect(t.changes()).toBe(changed + 1);
});

it("reads a bare number as the project's own PR, as other tools do", async () => {
  const t = await setUp();
  t.link(t.worker, "acme/web#12");
  await expect(t.call(t.lead, "mark_ready", { ...note, pr: "#12" })).rejects.toThrow(/No thread of yours on this computer has acme\/app#12 linked/);
  t.link(t.lead, "acme/app#12");
  await t.call(t.lead, "mark_ready", { ...note, pr: "#12" });
  expect(t.items()).toMatchObject([{ threadId: t.lead, pr: "acme/app#12" }]);
});

it("updates the note the page shows after an older one was brought back", async () => {
  const t = await setUp();
  t.link(t.worker, "acme/app#12");
  const { itemId: old } = await t.call(t.worker, "mark_ready", { ...note, pr: "#12" });
  t.backend.dashboard.dismiss(old);
  const { itemId } = await t.call(t.worker, "mark_ready", { pr: "#12", notReady: "a test is missing" });
  t.backend.dashboard.reopen(old);
  expect(await t.call(t.worker, "mark_ready", { ...note, pr: "#12" })).toMatchObject({ itemId });
});

it("refuses a note that's incomplete, or on a PR that isn't the caller's to describe", async () => {
  const t = await setUp();
  const stranger = await t.start();
  t.link(t.worker, "acme/app#12");
  t.link(t.worker, "acme/app#13", { role: "reviewing" });
  t.link(t.worker, "acme/app#14", { state: "merged" });
  t.link(t.worker, "acme/app#15", { state: "closed" });
  for (const [input, error] of [
    [{ pr: "#12", changed: "It" }, /Give tested/], [{ pr: "#12" }, /changed and tested/], [{ ...note, pr: "#13" }, /No thread of yours on this computer/], [{ ...note, pr: "#2" }, /No thread of yours on this computer/],
    [{ ...note, pr: "#14" }, /already merged/], [{ ...note, pr: "#15" }, /already closed/], [{ ...note, pr: "ABC-12" }, /isn't a GitHub pull request/], [{ ...note, pr: "soon" }, /isn't a GitHub issue or PR/], [{ ...note, pr: "#12", threadId: t.worker }, /Unrecognized key/],
  ] as const) await expect(t.call(t.worker, "mark_ready", input), JSON.stringify(input)).rejects.toThrow(error);
  await expect(t.call(stranger, "mark_ready", { ...note, pr: "acme/app#12" })).rejects.toThrow(/No thread of yours on this computer/);
  t.store.updateThread(t.worker, { settledAt: 1 });
  await expect(t.call(t.lead, "mark_ready", { ...note, pr: "acme/app#12" })).rejects.toThrow(/No thread of yours on this computer/);
  t.store.updateThread(t.worker, { settledAt: null });
  t.store.updateThread(t.worker, { permissionMode: "plan" });
  await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12" })).rejects.toThrow(/plan mode/);
  // Also when that changes while the project's repository is looked up.
  t.store.updateThread(t.worker, { permissionMode: "auto" });
  vi.spyOn(t.backend["threadLinks"], "linkContext").mockImplementation(async () => {
    t.store.updateThread(t.worker, { permissionMode: "plan" });
    return { repo: "acme/app" } as never;
  });
  await expect(t.call(t.worker, "mark_ready", { ...note, pr: "#12" })).rejects.toThrow(/plan mode/);
  expect(t.items()).toEqual([]);
});

it("puts a result on the dashboard, and replaces its own by title", async () => {
  const t = await setUp();
  const share = (self: string, title: string, text = "Use CSV.") => t.call(self, "share_outcome", { title, text, choices: ["Add export"] });
  const { itemId } = await share(t.lead, "Export formats compared");
  expect(await share(t.lead, "export formats\ncompared", "Use JSON.")).toEqual({ itemId, image: "none" });
  expect(t.changes()).toBe(2);
  expect(t.items()).toMatchObject([{ threadId: t.lead, revision: 2, body: { kind: "outcome", title: "export formats compared", text: "Use JSON." } }]);
  // Another thread's result under the same title is its own.
  await share(t.worker, "Export formats compared");
  expect(t.items()).toHaveLength(2);
  t.backend.dashboard.dismiss(itemId);
  expect(t.items()).toMatchObject([{ threadId: t.worker, leadId: t.lead }]);
  t.store.updateThread(t.worker, { permissionMode: "plan" });
  await share(t.worker, "More");
  expect(t.items()).toHaveLength(2);
  t.store.updateThread(t.worker, { settledAt: 1 });
  await expect(share(t.worker, "Late")).rejects.toThrow(/unavailable/);
});

it("takes a note on a watched thread's PR from its watcher", async () => {
  const t = await setUp();
  const watched = await t.start();
  t.link(watched, "acme/app#12");
  vi.spyOn(t.store, "watching").mockImplementation((id) => (id === t.lead ? [{ threadId: watched }] : []) as never);
  await t.call(t.lead, "mark_ready", { ...note, pr: "#12" });
  expect(t.items()).toMatchObject([{ threadId: watched, leadId: t.lead }]);
});

const idea = { title: "Speed up the first run", why: "it reads every file twice", prompt: "Read each file once on the first run." };

it("starts a suggestion once, as an ordinary thread with the project's defaults", async () => {
  const t = await setUp();
  await t.backend.updateProject(t.project.id, { defaults: { workspace: "local", effort: "low" } });
  t.store.updateThread(t.worker, { permissionMode: "plan" });
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: t.project.name });
  expect(t.items()).toMatchObject([{ id: itemId, projectId: t.project.id, threadId: t.worker, body: { kind: "suggestion", ...idea } }]);
  const before = t.backend.listThreads().length;
  const turn = vi.spyOn(t.backend as unknown as { startTurn: (...args: unknown[]) => void }, "startTurn");
  const shown: number[] = [];
  vi.spyOn(t.backend.dashboard, "changed").mockImplementation(() => void shown.push(t.items().length));
  const { startDashboardItem } = createHandlers(t.backend, {} as never);
  const prompt = "Measure the first run before changing anything.";
  await t.call(t.worker, "suggest_work", { ...idea, project: t.project.name, prompt });
  await expect(startDashboardItem(itemId, 1)).rejects.toThrow(/suggestion changed/);
  await expect(t.backend.dashboard.start(itemId)).rejects.toThrow(/suggestion changed/);
  expect(turn).not.toHaveBeenCalled();
  expect(t.backend.listThreads()).toHaveLength(before);
  const starting = Promise.all([startDashboardItem(itemId, 2), startDashboardItem(itemId, 2)]);
  await expect(t.call(t.worker, "suggest_work", { ...idea, project: t.project.name })).rejects.toThrow(/already starting/);
  const [first, second] = await starting as Thread[];
  expect(turn.mock.calls[0]).toContainEqual(expect.stringContaining("The user started this work from their dashboard. Another agent wrote the text."));
  expect(second.id).toBe(first.id);
  // The page looks again once it's gone.
  expect(shown.at(-1)).toBe(0);
  expect(t.backend.listThreads()).toHaveLength(before + 1);
  expect(first).toMatchObject({ projectId: t.project.id, title: idea.title, parentId: null, startedByAgent: false, workspace: "local", effort: "low" });
  await waitFor(() => t.statusOf(first.id) === "idle", "first turn");
  // An agent wrote it, so it's never passed on as the user's own words.
  expect(t.backend.getEvents(first.id)[0].event).toMatchObject({ kind: "user", text: prompt });
  expect(t.backend.getEvents(first.id)[0].event).not.toHaveProperty("fromUser");
  expect(t.items()).toEqual([]);
  await expect(t.backend.dashboard.start(itemId, 2)).rejects.toThrow(/no longer on the dashboard/);
  await expect(t.call(t.lead, "suggest_work", { ...idea, project: t.project.id })).rejects.toThrow(/already started/);
});

it("keeps a suggestion that couldn't be started", async () => {
  const t = await setUp();
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: t.project.id });
  vi.spyOn(t.backend, "createThread").mockRejectedValueOnce(new Error("Usage stopped."));
  await expect(t.backend.dashboard.start(itemId, 1)).rejects.toThrow("Usage stopped.");
  expect(t.items()).toMatchObject([{ id: itemId, state: "open" }]);
  await expect(t.backend.dashboard.start(itemId, 1)).resolves.toMatchObject({ title: idea.title });
});

it("keeps a suggestion for a project that's gone, but can't start it", async () => {
  const t = await setUp();
  const { id: gone } = await t.backend.addProject(makeRepo(join(t.dir, "gone")));
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: gone });
  await t.backend.removeProject(gone);
  await expect(t.backend.dashboard.start(itemId, 1)).rejects.toThrow("Its project was removed from Nimis.");
  expect(t.items()).toMatchObject([{ id: itemId, projectName: "gone" }]);
});

it.each(["there", "deleted"])("starts one from a hidden thread hidden, with that thread %s", async (now) => {
  const t = await setUp();
  t.backend.setHideFromComputers(t.worker, true);
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: t.project.id });
  if (now === "deleted") await t.backend.deleteThread(t.worker, false);
  expect(t.store.isHiddenFromComputers((await t.backend.dashboard.start(itemId, 1)).id)).toBe(true);
});

it("starts a visible thread's suggestion hidden only while some thread is, as its title says what was suggested", async () => {
  const t = await setUp();
  const begin = async (title: string) => {
    const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, title, project: t.project.id });
    return t.store.isHiddenFromComputers((await t.backend.dashboard.start(itemId, 1)).id);
  };
  expect(await begin("Before")).toBe(false);
  t.backend.setHideFromComputers(t.lead, true);
  expect(await begin("After")).toBe(true);
});

it("doesn't let one thread reword another's suggestion, which would carry its text under the other's name", async () => {
  const t = await setUp();
  await t.call(t.lead, "suggest_work", { ...idea, project: t.project.id });
  await expect(t.call(t.worker, "suggest_work", { ...idea, prompt: "Something else.", project: t.project.id })).rejects.toThrow(/Another thread has already suggested/);
  expect(t.items()).toMatchObject([{ threadId: t.lead, revision: 1, body: idea }]);
});

it("limits suggestions, rewords a repeat and doesn't bring back one the user put away", async () => {
  const t = await setUp();
  const suggest = (title: string, extra = {}) => t.call(t.worker, "suggest_work", { ...idea, title, project: t.project.id, ...extra });
  const { itemId } = await suggest("Idea 0");
  expect(await suggest("idea 0", { why: "users asked" })).toMatchObject({ itemId });
  expect(t.items()).toMatchObject([{ revision: 2, body: { why: "users asked" } }]);
  for (let i = 1; i < MAX_SUGGESTIONS; i++) await suggest(`Idea ${i}`);
  await expect(suggest("One more")).rejects.toThrow(new RegExp(`already shows ${MAX_SUGGESTIONS} suggestions: .*${itemId}.*close_item`));
  t.backend.dashboard.dismiss(itemId);
  // However much has been closed since.
  for (let i = 0; i <= MAX_CLOSED_SHOWN; i++) {
    const { id } = t.store.dashboard.add({ body: { kind: "outcome", title: `${i}`, text: "x" }, threadId: t.lead, threadTitle: "Lead", projectId: null, projectName: "" }, 1e15);
    t.store.dashboard.close(id, "dismissed", 1e15);
  }
  await expect(suggest("Idea 0")).rejects.toThrow(/put this suggestion away/);
  // That was about this project only.
  const other = await t.backend.addProject(makeRepo(join(t.dir, "elsewhere")));
  t.backend.dashboard.dismiss((await suggest("Idea 0", { project: other.id })).itemId);
  await suggest("One more");
  const { projectId: home } = await t.backend.createAssistant({ permissionMode: "auto" });
  for (const project of ["missing", home]) await expect(suggest("Elsewhere", { project }), project).rejects.toThrow(/No project is/);
  await expect(suggest("Elsewhere", { project: NO_PROJECT })).rejects.toThrow(/requires a repository/);
  // Start would run it wherever it was filed, so a name two projects share won't do.
  await t.backend.addProject(makeRepo(join(t.dir, "other", t.project.name)));
  await expect(suggest("Elsewhere", { project: t.project.name })).rejects.toThrow(/Several projects are named/);
  await expect(suggest("Elsewhere", { threadId: t.lead })).rejects.toThrow(/Unrecognized key/);
  expect(t.items()).toHaveLength(MAX_SUGGESTIONS);
});

it("sends the phone a line about what waits once quiet hours end", async () => {
  const at = (day: number, hour: number) => new Date(2026, 0, day, hour).getTime();
  let now = at(1, 21);
  const sent: string[] = [];
  const t = await makeProject({ backend: { now: () => now, fetch: async (_url, init) => (sent.push(JSON.parse(String(init?.body)).message), new Response()) } });
  await t.backend.updateSettings({ ntfyTopic: "https://example.invalid/test", phoneQuietHours: { enabled: true, start: "22:00", end: "08:00" } });
  const start = async (extra = {}) => {
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "work", workspace: "local", permissionMode: "auto" });
    t.store.updateThread(id, extra);
    return id;
  };
  const waiting = await start();
  const [settled, snoozed, hidden] = [await start({ settledAt: 1 }), await start({ snoozedUntil: 9e15 }), await start()];
  const get = t.store.getThread.bind(t.store);
  vi.spyOn(t.store, "getThread").mockImplementation((id) => (id === hidden ? { ...get(id)!, privacy: "private" } as Thread : get(id)));
  vi.spyOn(t.backend, "pendingApprovals").mockReturnValue([waiting, settled, snoozed, hidden].map((id) => ({ id, threadId: id, toolName: "Bash", input: {}, requestedAt: 1 })) as never);
  const body = { kind: "question", question: "Which?", context: "", options: [], recommended: null, why: null, held: null, carryingOn: null, decided: null } as unknown as DashboardBody;
  t.store.dashboard.add({ body, threadId: waiting, threadTitle: "Work", projectId: null, projectName: "" }, now);
  now = at(2, 8);
  t.backend["phoneDigest"].refresh();
  await waitFor(() => sent.length === 1, "the line");
  expect(sent).toEqual(["1 question waiting, 1 thread waiting for permission"]);
});

it("doesn't give a temporary watcher lasting close rights by rewording a worker's mark", async () => {
  const t = await setUp();
  const watcher = await t.start();
  t.link(t.worker, "acme/app#12");
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "#12" });
  t.backend.watchThread(watcher, t.worker, ["finished"]);
  await t.call(watcher, "mark_ready", { ...note, pr: "#12" });
  t.backend.unwatchThread(watcher, t.worker);
  expect(t.items()[0].leadId).toBe(t.lead);
  await expect(t.call(watcher, "close_item", { itemId, as: "withdrawn", note: "done" })).rejects.toThrow(/coordinating/);
});

it("a second implementing link cannot take over an active worker’s note or gain permission to close it", async () => {
  const t = await setUp();
  const other = await t.start();
  t.link(t.worker, "acme/app#12");
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "#12" });
  t.link(other, "acme/app#12");
  await expect(t.call(other, "mark_ready", { ...note, pr: "#12" })).rejects.toThrow(/Another worker/);
  await expect(t.call(other, "close_item", { itemId, as: "withdrawn", note: "done" })).rejects.toThrow(/coordinating/);
  expect(t.items()[0].threadId).toBe(t.worker);
});

it("a worker still owns its note after watching another implementer", async () => {
  const t = await setUp();
  const other = await t.start();
  t.link(t.worker, "acme/app#12");
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "#12" });
  t.link(other, "acme/app#12");
  t.backend.watchThread(t.worker, other, ["finished"]);
  await t.call(t.worker, "mark_ready", { pr: "#12", notReady: "Checking" });
  expect(t.items()).toMatchObject([{ id: itemId, threadId: t.worker, body: { notReady: "Checking" } }]);
});

it("requires distinct visible next steps without hidden commands or messages", async () => {
  const t = await setUp();
  for (const choices of [undefined, [], [" "], ["Add CSV", "add  csv"], ["/compact"], ["Show\u202esample"], ["a".repeat(121)], ["\u3164"], ["\u2800"], ["Export", "Export\uFE0F"], ["a", "b", "c", "d", "e"], [{ label: "Show", prompt: "push" }]]) {
    await expect(t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices })).rejects.toThrow();
  }
  expect(t.items()).toEqual([]);
  const choices = ["Export CSV", "Show samples", "Explain JSON", "Compare formats"];
  await t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices });
  expect(t.items()[0].body).toMatchObject({ choices });
});

it("checks the origin and result revision before delivering one visible choice once", async () => {
  const t = await setUp();
  const share = (choice: string) => t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices: [choice] });
  const { itemId: id } = await share("Add CSV");
  const { dashboardReply } = createHandlers(t.backend, {} as never);
  expect(remoteCallAllowed("dashboardReply")).toBe(true);
  const send = (revision: number, choice: string, thread = t.lead) => dashboardReply(thread, { target: { outcome: id, revision }, text: "", choice });
  await share("Show sample");
  expect(() => send(1, "Show sample")).toThrow(/changed/);
  expect(() => send(1, "Add CSV")).toThrow(/changed/);
  expect(() => send(2, "Add CSV")).toThrow(/changed/);
  expect(() => send(2, "Show sample", t.worker)).toThrow(/changed/);
  expect(send(2, "Show sample")).toBe("sent");
  expect(() => send(2, "Show sample")).toThrow();
  expect(t.items()).toEqual([]);
  const last = t.backend.getEvents(t.lead).map(e => e.event).findLast(e => e.kind === "user");
  expect(last).toMatchObject({ text: expect.stringContaining('"Show sample"'), fromNimis: true });
  expect(last).not.toHaveProperty("fromUser");
});

it.each([false, true])("honors a selected hold immediately (queued: %s)", async queued => {
  const t = await setUp();
  t.link(t.worker, "acme/app#12");
  const choice = queued ? "Pause conflict resolution on acme/app#12" : "Do not push";
  const { itemId: id } = await t.call(t.lead, "share_outcome", { title: "Changes", text: "Ready", choices: [choice] });
  if (queued) t.backend["sendNimisNote"](t.lead, "slow");
  expect(t.thread(t.worker)!.links[0].conflictResolution?.paused).not.toBe(true);
  expect(t.backend.dashboardReply(t.lead, { target: { outcome: id, revision: 1 }, text: "", choice })).toBe(queued ? "queued" : "sent");
  expect(t.thread(t.worker)!.links[0].conflictResolution?.paused).toBe(true);
  const origin = queued ? t.store.listQueue(t.lead)[0].origin : t.backend.getEvents(t.lead).findLast(e => e.event.kind === "user")?.event;
  expect(origin).toMatchObject({ fromNimis: true });
});

it("accepts a written reply on a legacy result and keeps it available on failure", async () => {
  const t = await setUp();
  const { itemId: id } = await t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices: ["Show sample"] });
  t.store.dashboard.reword(id, { kind: "outcome", title: "Export", text: "CSV" }, Date.now());
  const send = (text: string) => t.backend.dashboardReply(t.lead, { target: { outcome: id, revision: 2 }, text });
  expect(() => send("  ")).toThrow();
  expect(t.items()).toHaveLength(1);
  expect(send("Show three rows")).toBe("sent");
  expect(t.backend.getEvents(t.lead).map(e => e.event).findLast(e => e.kind === "user")).toMatchObject({ text: expect.stringMatching(/, dashboard\)\]\n> Export\n>\n> CSV\n\nShow three rows$/), fromUser: true });
  expect(t.items()).toEqual([]);
});

it("sends a reply about suggested work to the thread that suggested it, once, and leaves it there", async () => {
  const t = await setUp();
  const suggest = (prompt: string) => t.call(t.worker, "suggest_work", { project: t.project.id, title: "Add dates", why: "Guests ask for it.", prompt });
  const { itemId: suggestion } = await suggest("Add a date picker.");
  const send = (revision: number, text: string, thread = t.worker) => t.backend.dashboardReply(thread, { target: { suggestion, revision }, text });
  expect([send(1, "Only for hosts"), send(1, "Only for hosts")]).toEqual(["sent", "sent"]);
  const said = t.backend.getEvents(t.worker).map(e => e.event).filter(e => e.kind === "user" && e.fromUser && e.text.includes("Only for hosts"));
  expect(said).toMatchObject([{ text: expect.stringMatching(/, dashboard\)\]\n> Suggested work: Add dates\n>\n> Guests ask for it\.\n>\n> Add a date picker\.\n\nOnly for hosts$/) }]);
  expect(t.items()).toHaveLength(1);
  expect(() => send(1, "Hi", t.lead)).toThrow(/changed/);
  await suggest("Add a date picker for hosts.");
  expect(() => send(1, "And guests")).toThrow(/changed/);
  t.backend.dashboard.dismiss(suggestion);
  expect(() => send(2, "And guests")).toThrow(/put away/);
});

it("a late report read from another device cannot dismiss new attention", async () => {
  const t = await setUp();
  const api = createHandlers(t.backend, {} as never);
  t.store.updateThread(t.worker, { attentionAt: 12 });
  api.markThreadSeen(t.worker, { attentionAt: 10 });
  expect(t.thread(t.worker)?.attentionAt).toBe(12);
  t.store.updateThread(t.worker, { status: "awaiting-approval" });
  api.markThreadSeen(t.worker, { attentionAt: 12 });
  expect(t.thread(t.worker)?.attentionAt).toBe(12);
  t.store.updateThread(t.worker, { status: "idle" });
  api.markThreadSeen(t.worker, { attentionAt: 12 });
  expect(t.thread(t.worker)?.attentionAt).toBeNull();
});

it("a report cannot restart changed work, reopen a settled thread or turn a second tap into queued work", async () => {
  const t = await setUp();
  const send = (version: string) => t.backend.dashboardReply(t.worker, { target: { version }, text: "Continue" });
  const version = () => followUpVersion(t.thread(t.worker)!);
  const before = version();
  t.store.updateThread(t.worker, { activityAt: 42 });
  expect(() => send(before)).toThrow(/changed/);
  expect(t.store.listQueue(t.worker)).toEqual([]);
  t.store.updateThread(t.worker, { settledAt: 1 });
  expect(() => send(before)).toThrow(/changed/);
  expect(() => send(version())).toThrow(/changed/);
  t.store.updateThread(t.worker, { settledAt: null, status: "running" });
  expect(() => send(version())).toThrow(/changed/);
  t.store.updateThread(t.worker, { status: "error", error: "API Error: 529 Overloaded" });
  const failed = version();
  expect(send(failed)).toBe("sent");
  expect(t.backend.getEvents(t.worker).findLast(({ event }) => event.kind === "user")?.event).toMatchObject({ text: expect.stringMatching(/stopped on an error: API Error: 529 Overloaded.*Continue$/s) });
  expect(() => send(failed)).toThrow(/changed/);
  expect(t.store.listQueue(t.worker)).toEqual([]);
});

it("refuses a reply its thread can't take now, or that says too much or two things at once", async () => {
  const t = await setUp();
  const said = () => t.backend.getEvents(t.worker).filter(({ event }) => event.kind === "user").length;
  const before = said();
  const version = () => ({ version: followUpVersion(t.thread(t.worker)!) });
  type Input = Parameters<typeof t.backend.dashboardReply>[1];
  const refused = (input: Partial<Input>, why: RegExp) => {
    expect(() => t.backend.dashboardReply(t.worker, { target: version(), text: "Continue", ...input })).toThrow(why);
    expect([t.store.listQueue(t.worker), said()]).toEqual([[], before]);
  };
  t.store.updateThread(t.worker, { snoozedUntil: Date.now() + 60_000 });
  refused({}, /changed/);
  t.store.updateThread(t.worker, { snoozedUntil: null });
  const tasks = vi.spyOn(t.backend as unknown as { hasActiveTasks: () => boolean }, "hasActiveTasks").mockReturnValue(true);
  refused({}, /changed/);
  tasks.mockRestore();
  for (const busy of ["pendingStops", "resumes", "handoffs"] as const) {
    const has = vi.spyOn(t.backend[busy as never] as Map<string, unknown>, "has").mockReturnValue(true);
    refused({}, /changed/);
    has.mockRestore();
  }
  refused({ text: "a".repeat(DASHBOARD_LIMITS.answer + 1) }, /message/);
  refused({ text: "", choice: "Add CSV" }, /next step/);
  const { itemId: outcome } = await t.call(t.worker, "share_outcome", { title: "Export", text: "CSV", choices: ["Add CSV"] });
  refused({ target: { outcome, revision: 1 }, text: "Add it", choice: "Add CSV" }, /next step/);
  refused({ target: { outcome, revision: 1 }, text: "", choice: "Merge everything" }, /changed/);
  refused({ target: {} as never }, /Choose one item/);
});

it("queues a result choice only once behind a working agent", async () => {
  const t = await setUp();
  const choice = "Compare formats";
  const { itemId: id } = await t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices: [choice] });
  t.backend.sendUserMessage(t.lead, "slow");
  const input = { target: { outcome: id, revision: 1 }, text: "", choice };
  expect(t.backend.dashboardReply(t.lead, input)).toBe("queued");
  expect(() => t.backend.dashboardReply(t.lead, input)).toThrow();
  expect(t.store.listQueue(t.lead)).toMatchObject([{ origin: { fromNimis: true }, text: expect.stringContaining(choice) }]);
});

it("gets a reply or chosen step through the user's own pause of an idle thread's queue, and says when a busy one holds it", async () => {
  const t = await setUp();
  const share = async (title: string) => (await t.call(t.lead, "share_outcome", { title, text: "CSV", choices: ["Compare formats"] })).itemId as string;
  const send = (outcome: string, words: object) => t.backend.dashboardReply(t.lead, { target: { outcome, revision: 1 }, text: "", ...words });
  const [first, second, third] = [await share("One"), await share("Two"), await share("Three")];
  await waitFor(() => t.statusOf(t.lead) === "idle", "idle");
  t.backend.pauseForUser(t.lead);
  expect(send(first, { choice: "Compare formats" })).toBe("sent");
  await waitFor(() => t.statusOf(t.lead) === "idle", "its turn");
  expect(send(second, { text: "slow" })).toBe("sent");
  expect(send(third, { choice: "Compare formats" })).toBe("paused");
  await waitFor(() => t.statusOf(t.lead) === "idle", "its turn");
  expect(t.store.listQueue(t.lead)).toHaveLength(1);
});

it("says that a chosen next step is the user's choice, sent at once or from the queue, and lets no agent rewrite one", async () => {
  const t = await setUp();
  const send = vi.spyOn(t.backend["runners"].get(t.lead)!, "send");
  const choose = async (choice: string) => {
    const { itemId: id } = await t.call(t.lead, "share_outcome", { title: choice, text: "CSV", choices: [choice] });
    return t.backend.dashboardReply(t.lead, { target: { outcome: id, revision: 1 }, text: "", choice });
  };
  const told = () => JSON.stringify(send.mock.calls.at(-1));
  expect(await choose("Take it slow")).toBe("sent");
  expect(told()).toContain("The user's choice from the dashboard.");
  t.backend["sendNimisNote"](t.lead, "slow");
  expect(await choose("Add CSV")).toBe("queued");
  const queue = t.backend.getQueue(t.lead).items;
  const item = queue.at(-1)!;
  expect(() => t.backend.changeAgentQueue(t.worker, { threadId: t.lead, messageId: item.id, revision: t.backend["queueRevisions"].get(t.lead)! },
    { kind: "edit", text: item.text.replace("Add CSV", "Merge everything"), userRequested: true })).toThrow(/only they can change it/);
  await waitFor(() => t.statusOf(t.lead) === "idle" && !t.backend.getQueue(t.lead).items.length, "idle");
  expect(told()).toContain("Add CSV");
  expect(told()).toContain("The user's choice from the dashboard.");
});

it("doesn't queue duplicate paid follow-ups behind a message being edited", async () => {
  const { backend, worker, thread, statusOf } = await setUp();
  backend.sendUserMessage(worker, "slow");
  backend.sendUserMessage(worker, "first");
  const [head] = backend.getQueue(worker).items;
  backend.updateQueuedMessage(head.id, { editor: "w", editing: true });
  await waitFor(() => statusOf(worker) === "idle", "held queue");
  const input = { target: { version: followUpVersion(thread(worker)!) }, text: "Continue" };
  for (let i = 0; i < 2; i++) expect(() => backend.dashboardReply(worker, input)).toThrow(/queue/);
  expect(backend.getQueue(worker).items.map(m => m.id)).toEqual([head.id]);
});

it("keeps a saved result open and out of immediate view through updates, rejecting stale actions on either device", async () => {
  const t = await setUp();
  const api = createHandlers(t.backend, {} as never);
  expect(remoteCallAllowed("organizeOutcome")).toBe(true);
  const share = (extra = {}) => t.call(t.lead, "share_outcome", { title: "Flight", text: "Try the controls", choices: ["Start flight"], ...extra });
  const { itemId } = await share();
  const original = t.items()[0];
  const turn = vi.spyOn(t.backend as unknown as { startTurn: () => void }, "startTurn");
  api.organizeOutcome(itemId, 1, "try");
  api.organizeOutcome(itemId, 2, "save");
  expect(t.items()).toMatchObject([{ state: "open", revision: 3, updatedAt: original.updatedAt, body: { saved: true, movedToTry: true } }]);
  expect(() => api.dashboardReply(t.lead, { target: { outcome: itemId, revision: 2 }, choice: "Start flight", text: "" })).toThrow(/changed/);
  const experience = { kind: "playtest", group: "Flight school", combined: true, seconds: 75 };
  expect(await share({ experience })).toEqual({ itemId, image: "none" });
  expect(t.items()[0].body).toMatchObject({ saved: true, experience });
  expect(() => api.organizeOutcome(itemId, 3, "restore")).toThrow(/changed/);
  expect(() => api.organizeOutcome(itemId, 4, "ready")).toThrow(/organize/);
  api.organizeOutcome(itemId, 4, "restore");
  expect(t.items()[0].body).not.toHaveProperty("saved");
  expect(t.changes()).toBe(5);
  expect(turn).not.toHaveBeenCalled();
  t.backend.dashboard.dismiss(itemId);
  expect(() => api.organizeOutcome(itemId, t.store.dashboard.get(itemId)!.revision, "save")).toThrow(/put away/);
  const other = await t.call(t.lead, "suggest_work", { project: t.project.id, title: "Flight", prompt: "Fly", why: "Explore" });
  expect(() => api.organizeOutcome(other.itemId, 1, "save")).toThrow(/changed/);
});

it("keeps saved and restored siblings independent of replies in flight on desktop and phone", async () => {
  const { backend, call, lead } = await setUp();
  const desktop = createHandlers(backend, {} as never);
  const phone = createHandlers(backend, {} as never);
  const share = (title: string, combined = false) => call(lead, "share_outcome", {
    title, text: "Compare the routes", choices: ["Try " + title], experience: { kind: "demo", group: "Routes", combined },
  });
  const { itemId: both } = await share("Both", true);
  const { itemId: one } = await share("One");
  backend.sendUserMessage(lead, "slow");
  desktop.organizeOutcome(both, 1, "save");
  expect(phone.dashboardReply(lead, { target: { outcome: one, revision: 1 }, choice: "Try One", text: "" })).toBe("queued");
  expect(() => desktop.organizeOutcome(one, 1, "save")).toThrow(/put away/);
  expect(desktop.getDashboard()).toMatchObject({
    items: [{ id: both, body: { saved: true } }], actions: [{ item: one, status: "queued" }],
  });
  phone.organizeOutcome(both, 2, "restore");
  const reply = (revision: number) => desktop.dashboardReply(lead, { target: { outcome: both, revision }, text: "Compare both routes" });
  expect(() => reply(2)).toThrow(/changed/);
  expect(reply(3)).toBe("queued");
  expect(() => phone.organizeOutcome(both, 3, "save")).toThrow(/put away/);
  backend.pauseForUser(lead);
  expect(phone.getDashboard()).toMatchObject({ items: [], actions: [{ item: one, status: "paused" }, { item: both, status: "paused" }] });
  expect(backend.getQueue(lead).items).toHaveLength(2);
  backend.resumeQueue(lead);
  await waitFor(() => backend.getDashboard().actions.length === 0, "both replies to complete");
  expect(phone.getDashboard()).toMatchObject({ items: [], actions: [] });
});

it("accepts only explicit supported experiences, no unknown image fields or agent control over saving", async () => {
  const t = await setUp();
  const share = (extra: object) => t.call(t.lead, "share_outcome", { title: "Music", text: "Sample", choices: ["Compare"], ...extra });
  for (const experience of [{ kind: "run" }, { kind: "demo", combined: true }, { kind: "preview", url: "file:///tmp/x" },
    { kind: "demo", seconds: -1 }, { kind: "listen", seconds: 2.5 }, { kind: "preview", group: " " }]) {
    await expect(share({ experience })).rejects.toThrow();
  }
  for (const extra of [{ saved: true }, { movedToTry: true }, { image: { file: "x.png" } },
    { image: { source: "attachment", number: 1, alt: "Demo" }, experience: { kind: "demo" } }]) {
    await expect(share(extra)).rejects.toThrow();
  }
  expect(t.items()).toEqual([]);
});

it("keeps older saved results across a restart and past the closed item retention period", async () => {
  const t = await setUp();
  const body = { kind: "outcome", title: "An older result", text: "See the demo" } as const;
  const { id } = t.store.dashboard.add({ body, threadId: t.worker, threadTitle: "Demo", projectId: t.project.id, projectName: t.project.name }, 1);
  t.backend.dashboard.organizeOutcome(id, 1, "save");
  await t.backend.shutdown();
  const again = await makeBackend(t.dir);
  expect(again.backend.dashboard.snapshot().items).toMatchObject([{ id, body: { ...body, saved: true } }]);
  again.backend.dashboard.organizeOutcome(id, 2, "restore");
  expect(again.store.dashboard.get(id)?.body).toEqual(body);
});

it("keeps a combined choice distinct from an individual one, sent immediately or queued", async () => {
  const t = await setUp();
  const share = (title: string, choice: string, combined = false) => t.call(t.lead, "share_outcome", {
    title, text: "Compare controls", choices: [choice], experience: { kind: "playtest", group: "Flight", combined },
  });
  const first = await share("Lift", "Test lift");
  await expect(share("Both", "Test  Lift", true)).rejects.toThrow(/same message/);
  const both = await share("Both", "Test lift and steering", true);
  const choose = (outcome: string, choice: string) => t.backend.dashboardReply(t.lead, { target: { outcome, revision: 1 }, text: "", choice });
  expect(choose(first.itemId, "Test lift")).toBe("sent");
  expect(choose(both.itemId, "Test lift and steering")).toBe("queued");
  expect(t.store.listQueue(t.lead)).toMatchObject([{ origin: { fromNimis: true }, text: expect.stringContaining("Test lift and steering") }]);
});

it("keeps current questions visible when saved results fill list_dashboard", async () => {
  const t = await setUp();
  const about = t.backend.dashboard.about(t.thread(t.lead)!);
  for (let i = 0; i < 40; i++) t.store.dashboard.add({ ...about, body: { kind: "outcome", saved: true, title: String(i), text: "Read later" } }, 1);
  const { itemId } = await t.call(t.lead, "ask_user", {
    question: "Keep both exports?", context: "Space is limited.", held: "Exports", userRequested: true,
    options: [{ label: "Both", consequence: "More space" }, { label: "Just CSV", consequence: "Less space" }],
    recommended: "Both", why: "Easier to compare.",
  });
  expect((await t.call(t.lead, "list_dashboard", {})).items[0].itemId).toBe(itemId);
});

import { followUpVersion } from "@shared/dashboardPage";
import { remoteCallAllowed } from "./remote";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeBackend, makeProject, makeRepo, waitFor } from "../test/helpers";
import type { LinkRecord } from "./links";
import { type DashboardBody, MAX_CLOSED_SHOWN, prReady } from "@shared/dashboard";
import { NO_PROJECT, type Thread } from "@shared/types";
import { createHandlers } from "./api";
import { MAX_SUGGESTIONS } from "./dashboardNotes";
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
const note = { changed: "Receipts show the tax line.", tested: "Unit tests. Not refunds." };

it("keeps one note per PR, under the thread that did the work whoever writes it", async () => {
  const t = await setUp();
  t.link(t.lead, "acme/app#12");
  t.link(t.worker, "Acme/App#12");
  const { itemId } = await t.call(t.worker, "mark_ready", { ...note, pr: "https://github.com/acme/app/pull/12/files", lookClosely: "rounding on refunds" });
  expect(t.items()).toMatchObject([{ id: itemId, threadId: t.worker, leadId: t.lead, pr: "Acme/App#12", revision: 1,
    body: { kind: "ready", ...note, lookClosely: "rounding on refunds", notReady: null } }]);
  expect(await t.call(t.lead, "mark_ready", { pr: "#12", notReady: "the refund case\n is still wrong" })).toMatchObject({ itemId });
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

it("keeps a marked PR ready across a restart, before GitHub answers again and while it works out conflicts", async () => {
  const t = await setUp();
  const put = (conflicts: boolean | null) => t.github.put("acme/app", { kind: "github-pr", number: 12, title: "Tax line", state: "open",
    status: { head: "first", checks: "passing", failed: [], running: 0, review: null, unresolved: 0, conflicts, below: null } });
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
  expect(await share(t.lead, "export formats\ncompared", "Use JSON.")).toEqual({ itemId });
  expect(t.changes()).toBe(2);
  expect(t.items()).toMatchObject([{ threadId: t.lead, revision: 2, body: { kind: "outcome", title: "export formats compared", text: "Use JSON." } }]);
  // Another thread's result under the same title is its own.
  await share(t.worker, "Export formats compared");
  expect(t.items()).toHaveLength(2);
  t.backend.dashboard.dismiss(itemId);
  expect(t.items()).toMatchObject([{ threadId: t.worker, leadId: t.lead }]);
  t.store.updateThread(t.worker, { permissionMode: "plan" });
  await expect(share(t.worker, "More")).rejects.toThrow(/plan mode/);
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
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: t.project.name });
  expect(t.items()).toMatchObject([{ id: itemId, projectId: t.project.id, threadId: t.worker, body: { kind: "suggestion", ...idea } }]);
  const before = t.backend.listThreads().length;
  const turn = vi.spyOn(t.backend as unknown as { startTurn: (...args: unknown[]) => void }, "startTurn");
  const shown: number[] = [];
  vi.spyOn(t.backend.dashboard, "changed").mockImplementation(() => void shown.push(t.items().length));
  const { startDashboardItem } = createHandlers(t.backend, {} as never);
  const [first, second] = await Promise.all([startDashboardItem(itemId), startDashboardItem(itemId)]) as Thread[];
  expect(turn.mock.calls[0]).toContain("The user started this work from their dashboard. Another agent wrote the text.");
  expect(second.id).toBe(first.id);
  // The page looks again once it's gone.
  expect(shown.at(-1)).toBe(0);
  expect(t.backend.listThreads()).toHaveLength(before + 1);
  expect(first).toMatchObject({ projectId: t.project.id, title: idea.title, parentId: null, startedByAgent: false, workspace: "local", effort: "low" });
  await waitFor(() => t.statusOf(first.id) === "idle", "first turn");
  // An agent wrote it, so it's never passed on as the user's own words.
  expect(t.backend.getEvents(first.id)[0].event).toMatchObject({ kind: "user", text: idea.prompt });
  expect(t.backend.getEvents(first.id)[0].event).not.toHaveProperty("fromUser");
  expect(t.items()).toEqual([]);
  await expect(t.backend.dashboard.start(itemId)).rejects.toThrow(/no longer on the dashboard/);
  await expect(t.call(t.lead, "suggest_work", { ...idea, project: t.project.id })).rejects.toThrow(/already started/);
});

it("keeps a suggestion that couldn't be started", async () => {
  const t = await setUp();
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: t.project.id });
  vi.spyOn(t.backend, "createThread").mockRejectedValueOnce(new Error("Usage stopped."));
  await expect(t.backend.dashboard.start(itemId)).rejects.toThrow("Usage stopped.");
  expect(t.items()).toMatchObject([{ id: itemId, state: "open" }]);
  await expect(t.backend.dashboard.start(itemId)).resolves.toMatchObject({ title: idea.title });
});

it("keeps a suggestion for a project that's gone, but can't start it", async () => {
  const t = await setUp();
  const { id: gone } = await t.backend.addProject(makeRepo(join(t.dir, "gone")));
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: gone });
  await t.backend.removeProject(gone);
  await expect(t.backend.dashboard.start(itemId)).rejects.toThrow("Its project was removed from Nimis.");
  expect(t.items()).toMatchObject([{ id: itemId, projectName: "gone" }]);
});

it.each(["there", "deleted"])("starts one from a hidden thread hidden, with that thread %s", async (now) => {
  const t = await setUp();
  t.backend.setHideFromComputers(t.worker, true);
  const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, project: t.project.id });
  if (now === "deleted") await t.backend.deleteThread(t.worker, false);
  expect(t.store.isHiddenFromComputers((await t.backend.dashboard.start(itemId)).id)).toBe(true);
});

it("starts a visible thread's suggestion hidden only while some thread is, as its title says what was suggested", async () => {
  const t = await setUp();
  const begin = async (title: string) => {
    const { itemId } = await t.call(t.worker, "suggest_work", { ...idea, title, project: t.project.id });
    return t.store.isHiddenFromComputers((await t.backend.dashboard.start(itemId)).id);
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
  const { dashboardFollowUp } = createHandlers(t.backend, {} as never);
  expect(remoteCallAllowed("dashboardFollowUp")).toBe(true);
  const send = (revision: number, choice: string, thread = t.lead) => dashboardFollowUp(thread, {
    version: followUpVersion(t.thread(thread)!), text: "", outcome: { id, revision, choice },
  });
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

it.each([false, true])("honors a selected hold immediately without inheriting GitHub-only alerts (queued: %s)", async queued => {
  const t = await setUp();
  t.link(t.worker, "acme/app#12");
  const choice = queued ? "Pause conflict resolution on acme/app#12" : "Do not push";
  const { itemId: id } = await t.call(t.lead, "share_outcome", { title: "Changes", text: "Ready", choices: [choice] });
  t.backend["appendEvent"](t.lead, { kind: "user", text: "An update", uuid: "update", fromUpdates: true });
  if (queued) t.backend["sendNimisNote"](t.lead, "slow");
  expect(t.thread(t.worker)!.links[0].conflictResolution?.paused).not.toBe(true);
  expect(t.backend.dashboardFollowUp(t.lead, {
    version: followUpVersion(t.thread(t.lead)!), text: "", outcome: { id, revision: 1, choice },
  })).toBe(queued ? "queued" : "sent");
  expect(t.thread(t.worker)!.links[0].conflictResolution?.paused).toBe(true);
  const origin = queued ? t.store.listQueue(t.lead)[0].origin : t.backend.getEvents(t.lead).findLast(e => e.event.kind === "user")?.event;
  expect(origin).toMatchObject({ fromNimis: true });
  expect(origin).not.toHaveProperty("fromUpdates");
});

it("accepts a written reply on a legacy result and keeps it available on failure", async () => {
  const t = await setUp();
  const { itemId: id } = await t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices: ["Show sample"] });
  t.store.dashboard.reword(id, { kind: "outcome", title: "Export", text: "CSV" }, Date.now());
  const version = followUpVersion(t.thread(t.lead)!);
  const send = (text: string) => t.backend.dashboardFollowUp(t.lead, { version, text, outcome: { id, revision: 2 } });
  expect(() => send("  ")).toThrow();
  expect(t.items()).toHaveLength(1);
  expect(send("Show three rows")).toBe("sent");
  expect(t.backend.getEvents(t.lead).map(e => e.event).findLast(e => e.kind === "user")).toMatchObject({ text: "Show three rows", fromUser: true });
  expect(t.items()).toEqual([]);
});

it("a late report read from another device cannot dismiss new attention", async () => {
  const t = await setUp();
  const api = createHandlers(t.backend, {} as never);
  t.store.updateThread(t.worker, { attentionAt: 12 });
  api.markThreadSeen(t.worker, { attentionAt: 10 });
  expect(t.thread(t.worker)?.attentionAt).toBe(12);
  api.markThreadSeen(t.worker, { attentionAt: 12 });
  expect(t.thread(t.worker)?.attentionAt).toBeNull();
});

it("a report cannot restart changed work, reopen a settled thread or turn a second tap into queued work", async () => {
  const t = await setUp();
  const send = (version: string) => t.backend.dashboardFollowUp(t.worker, { version, text: "Continue" });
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
  t.store.updateThread(t.worker, { status: "error" });
  const failed = version();
  expect(send(failed)).toBe("sent");
  expect(() => send(failed)).toThrow(/changed/);
  expect(t.store.listQueue(t.worker)).toEqual([]);
});

it("queues a result choice only once behind a working agent", async () => {
  const t = await setUp();
  const choice = "Compare formats";
  const { itemId: id } = await t.call(t.lead, "share_outcome", { title: "Export", text: "CSV", choices: [choice] });
  t.backend.sendUserMessage(t.lead, "slow");
  const input = { version: followUpVersion(t.thread(t.lead)!), text: "", outcome: { id, revision: 1, choice } };
  expect(t.backend.dashboardFollowUp(t.lead, input)).toBe("queued");
  expect(() => t.backend.dashboardFollowUp(t.lead, input)).toThrow();
  expect(t.store.listQueue(t.lead)).toMatchObject([{ origin: { fromNimis: true }, text: expect.stringContaining(choice) }]);
});

it("doesn't queue duplicate paid follow-ups behind a message being edited", async () => {
  const { backend, worker, thread, statusOf } = await setUp();
  backend.sendUserMessage(worker, "slow");
  backend.sendUserMessage(worker, "first");
  const [head] = backend.getQueue(worker).items;
  backend.updateQueuedMessage(head.id, { editor: "w", editing: true });
  await waitFor(() => statusOf(worker) === "idle", "held queue");
  const input = { version: followUpVersion(thread(worker)!), text: "Continue" };
  for (let i = 0; i < 2; i++) expect(() => backend.dashboardFollowUp(worker, input)).toThrow(/queue/);
  expect(backend.getQueue(worker).items.map(m => m.id)).toEqual([head.id]);
});

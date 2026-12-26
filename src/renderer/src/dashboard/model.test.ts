import { describe, expect, it } from "vitest";
import type { DashboardLive } from "@shared/dashboardPage";
import type { ApprovalRequest, PrStatus, Project, TaskCounts, Thread, ThreadLink } from "@shared/types";
import { arrange, byProject, dashboard, type DashboardInput, keepAbove, needsYou, permissionText, prBlocker, projectSummary } from "./model";
import { STATUS } from "../status";
import type { ReadyNote } from "./notes";
import { prIdentity } from "@shared/workDecision";

const project = (id: string, extra: Partial<Project> = {}) => ({ id, name: id, path: `/tmp/${id}`, githubRepo: `acme/${id}`, ...extra }) as Project;
const pr = (extra: Partial<PrStatus> = {}) => ({ checks: "passing", review: null, unresolved: 0, conflicts: false, below: null, ...extra }) as PrStatus;
const link = (ref: string, extra: Partial<ThreadLink> = {}) => ({ kind: "github-pr", ref, role: "implementing", state: "open", title: ref, createdAt: 10, updatedAt: 10, pr: pr(), ...extra }) as ThreadLink;
const thread = (id: string, extra: Partial<Thread> = {}) =>
  ({ id, title: `Title ${id}`, projectId: "web", status: "idle", links: [], createdAt: 0, updatedAt: 0, settledAt: null, snoozedUntil: null, attentionAt: null, parentId: null, ...extra }) as unknown as Thread;
const ask = (id: string, threadId: string, requestedAt: number) =>
  ({ id, threadId, requestedAt, toolName: "AskUserQuestion", input: { questions: [{ question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }] } }) as unknown as ApprovalRequest;
const permit = (id: string, threadId: string, requestedAt: number, toolName = "Bash") => ({ id, threadId, requestedAt, toolName, input: { command: "ls" } }) as unknown as ApprovalRequest;
const agent: TaskCounts = { subagents: 1, otherTasks: 0 };

/** What the backend says of `threads`: who coordinates and hears of each, and which were stopped. */
const known = (threads: readonly Thread[] = [], heardBy: Record<string, string[]> = {}, stopped: string[] = [], since = 100): DashboardLive =>
  ({ since, merged: {}, open: Object.fromEntries(threads.map((t) => [t.id, { stopped: t.status === "idle" ? stopped.includes(t.id) : null, coordinators: heardBy[t.id] ?? [], heardBy: heardBy[t.id] ?? [] }])) });
const note = (notReady: string | null = null) => ({ body: { kind: "ready", notReady } }) as ReadyNote;
/** As if an agent had marked each of these PRs ready. */
const marked = (threads: readonly Thread[] = []) => new Map(threads.flatMap((t) => t.links.map((l) => [prIdentity(l.ref)!, note()])));
/** The page, with every PR marked ready unless `notes` says otherwise. */
const show = (input: Partial<Omit<DashboardInput, "waiting">> & { approvals?: ApprovalRequest[] }) =>
  dashboard({
    projects: [project("web"), project("api")], threads: [], tasks: {}, live: known(input.threads), notes: marked(input.threads), ...input,
    waiting: needsYou({ threads: input.threads ?? [], approvals: input.approvals ?? [] }),
  });
const ids = (items: readonly { id: string }[]) => items.map((i) => i.id);

describe("waiting for you", () => {
  it("lists questions, permissions once per thread, and unseen failures, the longest waiting first", () => {
    const threads = [thread("failed", { status: "error", attentionAt: 50, activityAt: 5 }), thread("a", { status: "awaiting-approval" }), thread("b", { status: "awaiting-approval" })];
    const approvals = [ask("q", "a", 7), permit("p1", "b", 9), permit("p2", "b", 3)];
    const { waiting, progress } = show({ threads, approvals });
    expect(waiting.map((w) => [w.id, w.since])).toEqual([["permission:b", 3], ["failed:failed", 5], ["question:q", 7]]);
    expect(progress).toEqual([]);
    expect(needsYou({ threads, approvals }).map((w) => w.id)).toEqual(ids(waiting));
  });

  it("moves a failure to In progress once it's been seen", () => {
    const { waiting, progress } = show({ threads: [thread("a", { status: "error" })] });
    expect(waiting).toEqual([]);
    expect(progress[0]).toMatchObject({ text: "Failed", tone: "destructive" });
  });

  it("leaves out settled and snoozed threads", () => {
    const threads = [thread("a", { settledAt: 1, status: "error", attentionAt: 1 }), thread("b", { snoozedUntil: 9e15, status: "error", attentionAt: 1 })];
    expect(needsYou({ threads, approvals: [] })).toEqual([]);
    const all = show({ threads });
    expect([all.waiting, all.ready, all.progress]).toEqual([[], [], []]);
  });

  it("says a stopped thread waits for an answer, along with what its PR still needs", () => {
    const threads = [thread("a", { attentionAt: 1 }), thread("b", { links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] }), thread("c", { status: "running" })];
    const { ready, progress } = show({ threads, asking: new Set(["a", "b", "c"]) });
    expect(ready).toEqual([]);
    expect(progress.map((p) => p.text)).toEqual(expect.arrayContaining(["Waiting for your answer", expect.stringMatching(/^Waiting for your answer · .*#1 /), "Working"]));
  });

  it("keeps items above the groups when others come before them, and otherwise leaves the order", () => {
    const items = [..."abcdefg"].map((id) => ({ id }));
    const order = (kept: string) => ids(keepAbove(items, [...kept], 5) as never).join("");
    expect([order("g"), order("eg"), order("e"), order("x"), order("")]).toEqual(["abcdgef", "abcegdf", "abcdefg", "abcdefg", "abcdefg"]);
  });

  it("still says an assistant was stopped while a question of its waits", () => {
    const assistant = thread("as", { attentionAt: 1, assistant: true } as unknown as Partial<Thread>);
    const { ready, progress } = show({ threads: [assistant], live: known([assistant], {}, ["as"]), asking: new Set(["as"]) });
    expect([ids(ready), progress]).toEqual([["report:as:0"], []]);
  });

  it("lists a conflict Nimis gave up on until the user has seen it, once it isn't being worked on", () => {
    const conflicting = (extra: Partial<ThreadLink> = { conflictGivenUp: true }, conflicts = true) => link("acme/web#1", { pr: pr({ conflicts }), conflictResolution: { paused: false, attempts: 3, blocked: true }, ...extra });
    const t = thread("a", { attentionAt: 5, links: [conflicting()] });
    const { waiting, progress } = show({ threads: [t] });
    expect([ids(waiting), progress]).toEqual([["conflict:a"], []]);
    // Once for a PR two threads are linked to.
    expect(needsYou({ threads: [t, { ...t, id: "b" }], approvals: [] })).toHaveLength(1);
    // The last attempt has only just finished: GitHub hasn't said how it went.
    expect(needsYou({ threads: [{ ...t, attentionAt: null }, { ...t, status: "running" }, { ...t, links: [conflicting({})] }, { ...t, links: [conflicting(undefined, false)] }], approvals: [] })).toEqual([]);
  });

  it("doesn't count finished work", () => {
    expect(needsYou({ threads: [thread("a", { attentionAt: 1 })], approvals: [] })).toEqual([]);
  });
});

describe("ready PRs", () => {
  it("counts anything GitHub hasn't confirmed against a PR", () => {
    expect(prBlocker(link("acme/web#1"))).toBeNull();
    // No checks at all is fine.
    expect(prBlocker(link("acme/web#1", { pr: pr({ checks: null }) }))).toBeNull();
    const why = (extra: Partial<PrStatus>) => prBlocker(link("acme/web#1", { pr: pr(extra) }));
    expect(why({ conflicts: true })).toBe("conflicts with the base branch");
    expect(why({ conflicts: undefined })).toBe("checking for conflicts");
    expect(why({ conflicts: null })).toBe("checking for conflicts");
    expect(why({ checks: "failing" })).toBe("checks failed");
    expect(why({ checks: "pending" })).toBe("checks running");
    expect(why({ running: 1 })).toBe("checks running");
    expect(why({ review: "changes-requested" })).toBe("changes requested");
    expect(why({ unresolved: 2 })).toContain("2");
    expect(prBlocker(link("acme/web#1", { pr: null }))).toBe("checking GitHub");
    expect(prBlocker(link("acme/web#1", { state: "draft" }))).toBe("draft");
  });

  it("lists a marked PR whatever its thread does, and says what that is", () => {
    const own = thread("a", { links: [link("acme/web#1")] });
    const idle = show({ threads: [own] });
    expect([ids(idle.ready), idle.progress]).toEqual([["pr:acme/web#1"], []]);
    const row = (extra: Partial<Thread>, more: Parameters<typeof show>[0] = {}) => {
      const { ready, progress } = show({ threads: [{ ...own, ...extra }], ...more });
      expect(ids(ready), JSON.stringify(extra)).toEqual(["pr:acme/web#1"]);
      return progress.map((p) => p.text);
    };
    expect(row({}, { tasks: { a: agent } })).toEqual(["Working in the background"]);
    expect(row({ status: "running" })).toEqual(["Working"]);
    expect(row({ status: "setting-up" })).toEqual([STATUS["setting-up"].label]);
    expect(row({ status: "error" })).toEqual(["Failed"]);
    expect(row({}, { live: known([own], {}, ["a"]) })).toEqual(["Stopped before it finished"]);
    // How its turn ended isn't known yet, or couldn't be read.
    expect(row({}, { live: known([{ ...own, status: "running" }]) })).toEqual(["Finished"]);
    expect(row({}, { live: null })).toEqual(["Finished"]);
    expect(row({}, { asking: new Set(["a"]) })).toEqual(["Waiting for your answer"]);
    const asking = show({ threads: [{ ...own, status: "awaiting-approval" }], approvals: [permit("p", "a", 1)] });
    expect([ids(asking.ready), ids(asking.waiting), asking.progress]).toEqual([["pr:acme/web#1"], ["permission:a"], []]);
  });

  it("still holds back a busy thread's marked PR that GitHub shows something wrong with", () => {
    const busy = (extra: Partial<ThreadLink>) => show({ threads: [thread("a", { status: "running", links: [link("acme/web#1", extra), link("acme/web#2")] })] });
    for (const [why, extra] of Object.entries({
      draft: { state: "draft" }, "conflicts with the base branch": { pr: pr({ conflicts: true }) }, "checks failed": { pr: pr({ checks: "failing" }) },
      "checks running": { pr: pr({ checks: "pending" }) }, "changes requested": { pr: pr({ review: "changes-requested" }) }, "2 unresolved comments": { pr: pr({ unresolved: 2 }) },
    } satisfies Record<string, Partial<ThreadLink>>)) {
      const { ready, progress } = busy(extra);
      expect([ids(ready), progress.map((p) => p.text)]).toEqual([["pr:acme/web#2"], [`Working · #1 ${why}`]]);
    }
  });

  it("lists a PR two threads are linked to once, for the one doing the work", () => {
    const newer = link("Acme/Web#1", { updatedAt: 20, pr: pr({ checks: "failing" }) });
    const lead = thread("lead", { links: [link("acme/web#1")], activityAt: 99 });
    const worker = thread("worker", { links: [newer] });
    const heard = (threads: Thread[]) => ({ threads, live: known(threads, { worker: ["lead"] }) });
    // The newest copy of what GitHub said decides.
    expect(show(heard([lead, worker])).ready).toEqual([]);
    const passing = { ...worker, links: [link("acme/web#1", { updatedAt: 20 })] };
    // The coordinator may go on working while its worker's PR is ready.
    const { ready } = show(heard([{ ...lead, status: "running" }, passing]));
    expect(ready.map((r) => [r.id, r.thread.id])).toEqual([["pr:acme/web#1", "worker"]]);
    // Of two workers on one PR, the one that did something last. The other is still on the page while it works.
    const two = show({ threads: [lead, { ...passing, status: "running" }] });
    expect([two.ready.map((r) => r.thread.id), two.progress.map((p) => [p.thread.id, p.text])]).toEqual([["lead"], [["worker", "Working"]]]);
    expect(show({ threads: [lead, { ...passing, status: "error" }] }).ready).toHaveLength(1);
    expect(show({ threads: [lead, passing], live: known([lead, passing], {}, ["worker"]) }).ready).toHaveLength(1);
    // It only coordinates, whether or not it hears of this turn.
    const live = known([lead, passing], { worker: ["lead"] });
    live.open.worker.heardBy = [];
    expect(show({ threads: [{ ...lead, status: "running" }, passing], live }).ready.map((r) => r.thread.id)).toEqual(["worker"]);
    // Two that watch each other both work on it.
    const mutual = known([lead, passing], { worker: ["lead"], lead: ["worker"] });
    expect(show({ threads: [{ ...lead, status: "running" }, passing], live: mutual }).ready).toHaveLength(1);
  });

  it("lists it for an open thread rather than a snoozed one, whatever that still does", () => {
    for (const extra of [{ status: "running" }, { activityAt: 99 }] as Partial<Thread>[]) {
      const snoozed = thread("b", { snoozedUntil: 9e15, links: [link("acme/web#1")], ...extra });
      const { ready, progress } = show({ threads: [thread("a", { links: [link("acme/web#1")] }), snoozed] });
      expect([ready.map((r) => r.thread.id), progress], JSON.stringify(extra)).toEqual([["a"], []]);
      expect(show({ threads: [snoozed] }).ready).toEqual([]);
    }
  });

  it("leaves out a settled or withheld thread on the same PR", () => {
    const own = () => link("acme/web#1");
    for (const other of [{ settledAt: 1, status: "error" }, { privacy: "private", status: "running" }] as Partial<Thread>[]) {
      const { ready, progress } = show({ threads: [thread("a", { links: [own()] }), thread("b", { links: [own()], ...other })] });
      expect([ready.map((r) => r.thread.id), progress], JSON.stringify(other)).toEqual([["a"], []]);
    }
  });

  it("lists it for the PR's own thread, though it started a helper on it", () => {
    const own = link("acme/web#1", { pr: pr({ target: { branch: "tidy", base: "main", repo: "acme/web", baseHead: "" } }) });
    const author = thread("author", { status: "running", branch: "tidy", activityAt: 9, links: [own] });
    const { ready, progress } = show({ threads: [author, thread("helper", { parentId: "author", links: [own] })] });
    expect(ready.map((r) => [r.id, r.thread.id])).toEqual([["pr:acme/web#1", "author"]]);
    expect(progress.map((p) => p.thread.id)).toContain("author");
  });

  it("lists it for the thread doing the work, not a parent that only started it", () => {
    const own = () => link("acme/web#1");
    const { ready } = show({ threads: [thread("parent", { status: "running", links: [own()] }), thread("child", { parentId: "parent", links: [own()] })] });
    expect(ready.map((r) => r.thread.id)).toEqual(["child"]);
  });

  it("lists a thread's unready PR though it has a ready one too", () => {
    const { ready, progress } = show({ threads: [thread("a", { links: [link("acme/web#1"), link("acme/web#2", { pr: pr({ checks: "failing" }) })] })] });
    expect(ids(ready)).toEqual(["pr:acme/web#1"]);
    expect(progress.map((p) => p.text)).toEqual(["Stopped · #2 checks failed"]);
  });

  it("lists only open PRs the thread is implementing, for a thread rather than an assistant", () => {
    const threads = [thread("a", { links: [link("acme/web#1", { role: "reviewing" }), link("acme/web#2", { state: "closed" }), link("acme/web#3", { state: "merged" })] })];
    expect(show({ threads }).ready).toEqual([]);
    const assistant = thread("as", { assistant: true, activityAt: 99, links: [link("acme/web#4")] } as unknown as Partial<Thread>);
    expect(show({ threads: [assistant, thread("w", { links: [link("acme/web#4")] })] }).ready.map((r) => r.thread.id)).toEqual(["w"]);
  });

  it("puts PRs that hold up others first, with their stack from the bottom up, then the oldest", () => {
    const threads = [
      thread("old", { links: [link("acme/web#1", { createdAt: 1 })] }),
      thread("top", { links: [link("acme/web#4", { createdAt: 2, pr: pr({ below: 3 }) })] }),
      thread("middle", { links: [link("Acme/Web#3", { createdAt: 4, pr: pr({ below: 2 }) })] }),
      thread("base", { links: [link("Acme/Web#2", { createdAt: 3 })] }),
    ];
    const { ready } = show({ threads });
    expect(ids(ready)).toEqual(["pr:acme/web#2", "pr:acme/web#3", "pr:acme/web#4", "pr:acme/web#1"]);
    expect(ready.map((r) => r.kind === "pr" && [r.holdsUp, r.basedOn])).toEqual([[1, undefined], [1, "acme/web#2"], [0, "acme/web#3"], [0, undefined]]);
  });

  it("stacks only PRs in the same repository", () => {
    const { ready, progress } = show({ threads: [thread("a", { links: [link("acme/web#1")] }), thread("b", { links: [link("acme/api#2", { pr: pr({ below: 1 }) })] })] });
    expect(ready).toMatchObject([{ id: "pr:acme/web#1", holdsUp: 0 }]);
    expect(progress.map((p) => p.text)).toEqual(["Stopped · acme/api#2 goes on top of #1, which no open thread here works on"]);
  });
});

describe("a stack", () => {
  const stack = (base: Partial<ThreadLink> = {}, own: Partial<Thread> = {}) => [
    thread("base", { links: [link("acme/web#1", base)], ...own }),
    thread("middle", { links: [link("acme/web#2", { pr: pr({ below: 1 }) })] }),
    thread("top", { links: [link("acme/web#3", { pr: pr({ below: 2 }) })] }),
  ];
  const without = (key: string, instead?: ReadyNote) => { const notes = marked(stack()); notes.delete(key); return instead ? notes.set(key, instead) : notes; };
  const waiting = ["Stopped · #2 waiting for #1 below it to be ready", "Stopped · #3 waiting for #2 below it to be ready"];

  it("is listed whole once every PR in it is ready", () => {
    expect(ids(show({ threads: stack() }).ready)).toEqual(["pr:acme/web#1", "pr:acme/web#2", "pr:acme/web#3"]);
  });

  it("waits for each PR below, whatever holds that up", () => {
    for (const [why, input] of Object.entries({
      "checks failed": { threads: stack({ pr: pr({ checks: "failing" }) }) },
      draft: { threads: stack({ state: "draft" }) },
      "not marked ready": { threads: stack(), notes: without("acme/web#1") },
      "not ready: half done": { threads: stack(), notes: without("acme/web#1", note("half done")) },
    } satisfies Record<string, Parameters<typeof show>[0]>)) {
      const { ready, progress } = show(input);
      expect(ready, why).toEqual([]);
      expect(progress.map((p) => p.text), why).toEqual(expect.arrayContaining([expect.stringContaining(`#1 ${why}`), ...waiting]));
    }
  });

  it("doesn't wait for a thread below, whatever it does", () => {
    for (const [status, stopped] of [["running", []], ["error", []], ["idle", ["base"]]] as [Thread["status"], string[]][]) {
      const threads = stack({}, { status });
      const { ready, progress } = show({ threads, live: known(threads, {}, stopped) });
      expect(ids(ready), status).toEqual(["pr:acme/web#1", "pr:acme/web#2", "pr:acme/web#3"]);
      expect(progress.map((p) => p.thread.id)).toEqual(["base"]);
    }
  });

  it("lists what's below the first one that isn't ready", () => {
    const { ready, progress } = show({ threads: stack(), notes: without("acme/web#2") });
    expect(ready).toMatchObject([{ id: "pr:acme/web#1", holdsUp: 1 }]);
    expect(progress.map((p) => p.text)).toEqual(["Stopped · #2 not marked ready", waiting[1]]);
  });

  it("says why a PR itself isn't ready before what's below it", () => {
    const { progress } = show({ threads: stack({ pr: pr({ checks: "failing" }) }), notes: without("acme/web#2") });
    expect(progress.map((p) => p.text)).toEqual(["Stopped · #1 checks failed", "Stopped · #2 not marked ready", waiting[1]]);
  });

  it("goes by a snoozed thread's PR, but not by one no open thread works on", () => {
    const listed = (own: Partial<Thread>) => ids(show({ threads: stack({}, own) }).ready);
    expect(listed({ snoozedUntil: 9e15 })).toEqual(["pr:acme/web#2", "pr:acme/web#3"]);
    expect(listed({ snoozedUntil: 9e15, status: "running" })).toEqual(["pr:acme/web#2", "pr:acme/web#3"]);
    expect(listed({ settledAt: 1 })).toEqual([]);
    const unlinked = show({ threads: stack().slice(1) });
    expect([unlinked.ready, unlinked.progress.map((p) => p.text)]).toEqual([[], ["Stopped · #2 goes on top of #1, which no open thread here works on", waiting[1]]]);
  });

  it("carries on once the PR below has merged, as GitHub then says there's none", () => {
    // Until then, it doesn't blame the thread that merged it.
    expect(show({ threads: stack({ state: "merged" }) }).progress.map((p) => p.text)).toContain("Stopped · #2 checking GitHub");
    const threads = [thread("middle", { links: [link("acme/web#2")] }), stack()[2]];
    expect(ids(show({ threads }).ready)).toEqual(["pr:acme/web#2", "pr:acme/web#3"]);
  });

  it("isn't listed before GitHub has said what's below, or if it goes in circles", () => {
    const unknown = show({ threads: [thread("a", { links: [link("acme/web#1", { pr: pr({ below: undefined }) })] })] });
    expect([unknown.ready, unknown.progress.map((p) => p.text)]).toEqual([[], ["Stopped · #1 checking GitHub"]]);
    expect(show({ threads: stack({ pr: pr({ below: 3 }) }) }).ready).toEqual([]);
  });
});

describe("finished work", () => {
  it("lists unread work with no PR, and keeps the report being read", () => {
    const unread = thread("a", { attentionAt: 5 });
    expect(show({ threads: [unread] }).ready).toMatchObject([{ id: "report:a:0", unread: true }]);
    const read = thread("a");
    expect(show({ threads: [read], reading: "report:a:0" }).ready).toMatchObject([{ id: "report:a:0", unread: false }]);
    expect(show({ threads: [read] }).ready).toEqual([]);
  });

  it("lists it when no agent said whether its PR is ready, without calling the PR ready", () => {
    const threads = [thread("a", { attentionAt: 5, links: [link("acme/web#1"), link("acme/web#2", { pr: pr({ checks: "failing" }) })] })];
    const { ready, progress } = show({ threads, notes: new Map() });
    expect(ready).toMatchObject([{ id: "report:a:0", kind: "report", unread: true, stopped: false, prs: "#1 not marked ready, #2 checks failed" }]);
    expect(progress).toEqual([]);
    expect(ready[0]).toMatchObject({ step: { label: "Fix checks", message: expect.stringContaining("acme/web#2") } });
    // Beside another PR of its that was marked.
    const two = [thread("a", { attentionAt: 5, links: [link("acme/web#1"), link("acme/web#3")] })];
    expect(ids(show({ threads: two, notes: new Map([["acme/web#3", note()]]) }).ready)).toEqual(["report:a:0", "pr:acme/web#3"]);
    expect(show({ threads: two, notes: new Map([["acme/web#3", note("half done")]]) }).ready).toMatchObject([{ id: "report:a:0", prs: "#1 not marked ready, #3 not ready: half done" }]);
    // Closed once it's read, and gone from here as soon as it's marked.
    const read = [{ ...threads[0], attentionAt: null }];
    expect(ids(show({ threads: read, notes: new Map(), reading: "report:a:0" }).ready)).toEqual(["report:a:0"]);
    expect(show({ threads: read, notes: new Map() }).progress.map((p) => p.text)).toEqual(["Stopped · #1 not marked ready, #2 checks failed"]);
    expect(ids(show({ threads: two }).ready)).toEqual(["pr:acme/web#1", "pr:acme/web#3"]);
  });

  const pull = (extra: Partial<PrStatus> = {}) => ({ attentionAt: 5, links: [link("acme/web#1", { pr: pr(extra) })] });

  it("lists it whatever else holds that PR up, or if it was cut off first", () => {
    const threads = [thread("a", pull({ checks: "pending" }))];
    expect(show({ threads, notes: new Map() }).ready).toMatchObject([{ id: "report:a:0", prs: "#1 checks running" }]);
    expect(show({ threads, notes: new Map(), live: known(threads, {}, ["a"]) }).ready).toMatchObject([{ id: "report:a:0", stopped: true }]);
  });

  it("leaves it to In progress once an agent said something, while a thread still works or asks, or if marks couldn't be loaded", () => {
    const of = (input: Parameters<typeof show>[0], own: Partial<Thread> = {}) => show({ threads: [thread("a", { ...pull(), ...own })], notes: new Map(), ...input }).ready;
    expect(of({ notes: new Map([["acme/web#1", note("half done")]]) })).toEqual([]);
    expect(of({ notes: null })).toEqual([]);
    expect(of({}, { status: "running" })).toEqual([]);
    expect(of({ asking: new Set(["a"]) })).toEqual([]);
    for (const status of ["running", "awaiting-approval"] as const) expect(of({ threads: [thread("a", pull()), thread("b", { ...pull(), status, snoozedUntil: 9e15 })] }), status).toEqual([]);
  });

  it("lists a worker that didn't say, unless the thread coordinating it still works", () => {
    const of = (lead: Partial<Thread>, notes: DashboardInput["notes"] = new Map(), tasks = {}, own: Partial<Thread> = {}) => {
      const threads = [thread("lead", { activityAt: 9, ...lead }), thread("w", { ...pull(), ...own })];
      return show({ threads, notes, tasks, live: known(threads, { w: ["lead"] }) }).ready.map((r) => [r.id, r.kind === "report" && r.prs]);
    };
    const worker = ["report:w:0", "#1 not marked ready"];
    expect(of({})).toEqual([worker]);
    expect(of({ assistant: true } as unknown as Partial<Thread>)).toEqual([worker]);
    expect(of({ status: "running" })).toEqual([]);
    expect(of({ status: "awaiting-approval" })).toEqual([]);
    expect(of({}, new Map(), { lead: agent })).toEqual([]);
    // Any of several.
    const both = [thread("idle"), thread("busy", { status: "running" }), thread("w", pull())];
    for (const heardBy of [["idle", "busy"], ["busy", "idle"]]) expect(show({ threads: both, notes: new Map(), live: known(both, { w: heardBy }) }).ready).toEqual([]);
    // The worker is out of the way, so only the coordinator can say.
    expect(of(pull(), new Map(), {}, { snoozedUntil: 9e15 })).toEqual([["report:lead:9", "#1 not marked ready"]]);
    // The coordinator is linked to it too, and hasn't been read either.
    expect(of(pull())).toEqual([worker, ["report:lead:9", "#1 not marked ready"]]);
    expect(of(pull(), new Map([["acme/web#1", note()]]))).toEqual([["pr:acme/web#1", false]]);
  });

  it("lists an assistant for a PR of its own, not for one it only follows", () => {
    const assistant = thread("as", { ...pull(), assistant: true } as unknown as Partial<Thread>);
    expect(ids(show({ threads: [assistant], notes: new Map() }).ready)).toEqual(["report:as:0"]);
    expect(ids(show({ threads: [assistant, thread("w", { ...pull(), attentionAt: null })], notes: new Map() }).ready)).toEqual([]);
  });

  it("leaves a worker's report to the thread that coordinates it", () => {
    const threads = [thread("lead", { status: "running" }), thread("w", { attentionAt: 5 })];
    const { ready, progress } = show({ threads, live: known(threads, { w: ["lead"] }) });
    expect(ready).toEqual([]);
    expect(progress.find((p) => p.thread.id === "w")).toMatchObject({ text: "Finished, coordinated by Title lead", followUp: true });
    expect(show({ threads: [thread("w")] }).progress[0].followUp).toBe(true);
    expect(show({ threads: [thread("w")], asking: new Set(["w"]) }).progress[0].followUp).toBeUndefined();
  });

  it("lists it after all when its coordinator can't report it", () => {
    const w = thread("w", { attentionAt: 5 });
    const live = known([thread("lead"), w], { w: ["lead"] });
    for (const gone of [{ settledAt: 1 }, { snoozedUntil: 9e15 }, { assistantDisabled: true }] as Partial<Thread>[]) {
      expect(ids(show({ threads: [thread("lead", gone), w], live }).ready), JSON.stringify(gone)).toEqual(["report:w:0"]);
    }
    const both = show({ threads: [thread("a", { attentionAt: 5 }), thread("b", { attentionAt: 6 })], live: known([thread("a"), thread("b")], { a: ["b"], b: ["a"] }) });
    expect(ids(both.ready)).toEqual(["report:a:0", "report:b:0"]);
    // The next one that hears of it does.
    const threads = [thread("lead", { snoozedUntil: 9e15 }), thread("other"), w];
    expect(show({ threads, live: known(threads, { w: ["lead", "other"] }) }).ready).toEqual([]);
  });

  it("waits for its background work, and leaves work with an open PR to the PR", () => {
    expect(show({ threads: [thread("a", { attentionAt: 5 })], tasks: { a: agent } }).ready).toEqual([]);
    expect(show({ threads: [thread("a", { attentionAt: 5, links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] })] }).ready).toEqual([]);
  });

  it("says when it was stopped rather than finished", () => {
    const live = known([thread("a")], {}, ["a"]);
    expect(show({ threads: [thread("a", { attentionAt: 5 })], live }).ready).toMatchObject([{ stopped: true }]);
    expect(show({ threads: [thread("a")], live }).progress[0].text).toBe("Stopped before it finished");
  });

  it("leaves out an assistant's reply, unless it was stopped before it finished", () => {
    const assistant = thread("as", { assistant: true, attentionAt: 5, links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] } as unknown as Partial<Thread>);
    const replied = show({ threads: [assistant] });
    expect([replied.ready, replied.progress.map((p) => p.text)]).toEqual([[], ["Stopped · #1 checks failed"]]);
    expect(ids(show({ threads: [assistant], live: known([assistant], {}, ["as"]) }).ready)).toEqual(["report:as:0"]);
  });

  it("keeps the next reply closed in both sections and lets a read, stopped assistant continue", () => {
    const next = thread("a", { activityAt: 9, attentionAt: 9 });
    expect(show({ threads: [next], reading: "report:a:7" }).ready[0]).toMatchObject({ id: "report:a:9", unread: true });
    const read = { ...next, attentionAt: null, assistant: { name: "Reader" } } as unknown as Thread;
    const { progress } = show({ threads: [read], reading: "progress:a:7", live: known([read], {}, ["a"]) });
    expect(progress[0]).toMatchObject({ id: "progress:a:9", followUp: { label: "Continue" } });
  });

  it("keeps its time and place once it's read", () => {
    const of = (attentionAt: number | null) => show({ threads: [thread("a", { attentionAt, activityAt: 7 })], reading: "report:a:7" }).ready[0].since;
    expect([of(50), of(null)]).toEqual([7, 7]);
  });

  it("lists no report until it's known who reports for whom", () => {
    expect(show({ threads: [thread("a", { attentionAt: 5 })], live: null }).ready).toEqual([]);
    // It finished since the last answer, which says how it was then.
    const before = known([thread("a", { status: "running" })]);
    const unknown = [show({ threads: [thread("a", { attentionAt: 5 })], live: before }), show({ threads: [thread("a", { attentionAt: 5 })], live: null })];
    for (const { ready, progress } of unknown) expect([ready, progress.map((p) => [p.text, p.unread])]).toEqual([[], [["Finished", true]]]);
  });
});

it("orders what's in progress by project, working threads first, and names one stopped for something else", () => {
  const threads = [thread("a", { projectId: "api", status: "running" }), thread("b"), thread("c", { status: "awaiting-approval" }), thread("d", { status: "running" })];
  expect(show({ threads }).progress.map((p) => [p.thread.id, p.text])).toEqual([["d", "Working"], ["b", "Finished"], ["c", "Needs approval"], ["a", "Working"]]);
});

it("lists an assistant in progress only while it works", () => {
  const assistant = thread("a", { assistant: { name: "Robin" } } as unknown as Partial<Thread>);
  expect(show({ threads: [assistant] }).progress).toEqual([]);
  expect(show({ threads: [{ ...assistant, status: "running" }] }).progress).toHaveLength(1);
  // Set to be silent, a failure of its isn't waiting for the user.
  expect(show({ threads: [{ ...assistant, status: "error" }] }).progress[0].text).toBe("Failed");
  // A PR of its own has no other row to say why it isn't ready.
  const missing = note("a test is missing");
  const held = show({ threads: [{ ...assistant, links: [link("acme/web#1")] }], notes: new Map([["acme/web#1", missing]]) });
  expect(held.ready).toEqual([]);
  expect(held.progress).toMatchObject([{ text: expect.stringContaining("#1 not ready: a test is missing"), notes: [missing] }]);
});

it("lists what merged or settled since the last look, a merged PR once", () => {
  const merged = (n = 1) => link(`acme/web#${n}`, { state: "merged", updatedAt: 999 });
  const threads = [
    thread("a", { settledAt: 160, links: [merged()] }),
    thread("b", { settledAt: 170 }),
    thread("c", { settledAt: 90, links: [merged()] }),
    thread("old", { settledAt: 50 }),
    // Its link changed since, but the PR merged before the last look, or before it was linked.
    thread("reference", { links: [merged(2)] }),
    thread("reviewer", { links: [{ ...merged(3), role: "reviewing" }] }),
  ];
  const live = { since: 100, open: {}, merged: { "acme/web#1": 150, "acme/web#3": 150 } };
  expect(show({ threads, live }).done.map((d) => [d.id, d.thread.id, d.at])).toEqual([["settled:b", "b", 170], ["merged:acme/web#1", "a", 150]]);
});

it("never lists a withheld private thread", () => {
  const threads = [
    thread("failed", { privacy: "private", status: "error", attentionAt: 1 }),
    thread("unread", { privacy: "private", attentionAt: 1 }),
    thread("pr", { privacy: "private", links: [link("acme/web#1")] }),
    thread("settled", { privacy: "private", settledAt: 200 }),
  ];
  expect(show({ threads })).toEqual({ waiting: [], ready: [], progress: [], done: [] });
  expect(needsYou({ threads, approvals: [permit("p", "failed", 1)] })).toEqual([]);
});

describe("a very full list", () => {
  const projects = ["web", "api", "docs", "tools", "site"].map((id) => project(id));
  const nameOf = (id: string) => id;
  const items = (counts: number[]) => counts.flatMap((n, i) => Array.from({ length: n }, (_, j) => ({ id: `${i}-${j}`, thread: thread(`${i}-${j}`, { projectId: projects[i].id }) })));

  it("groups by project past five, with single ones together", () => {
    expect(arrange(items([5]), nameOf)).toMatchObject({ groups: [], listed: { length: 5 } });
    expect(arrange(items([4, 2]), nameOf).groups).toHaveLength(2);
    const { listed, groups } = arrange(items([4, 3, 1, 1]), nameOf);
    expect(listed).toEqual([]);
    expect(groups.map((g) => [g.label, g.items.length])).toEqual([["web", 4], ["api", 3], ["2 other projects", 2]]);
    expect(byProject(items([1, 1]), nameOf)).toHaveLength(2);
  });

  it("keeps the most pressing above the groups", () => {
    const { listed, groups } = arrange(items([6, 4]), nameOf, 5);
    expect(listed).toHaveLength(5);
    expect(groups.map((g) => g.items.length)).toEqual([1, 4]);
  });

  it("loses and repeats nothing with forty threads", () => {
    const threads = Array.from({ length: 40 }, (_, i) => thread(`t${i}`, {
      projectId: projects[i % 5].id,
      ...(i % 4 === 0 ? { links: [link(`acme/${projects[i % 5].id}#${i}`)] } : i % 4 === 1 ? { status: "running" as const } : i % 4 === 2 ? { attentionAt: i } : { status: "error" as const, attentionAt: i }),
    }));
    const { waiting, ready, progress } = show({ projects, threads });
    expect([waiting.length, ready.length, progress.length]).toEqual([10, 20, 10]);
    expect(new Set([...waiting, ...ready, ...progress].map((i) => i.thread.id)).size).toBe(40);
    const { listed, groups } = arrange(waiting, nameOf, 5);
    expect(listed.length + groups.reduce((n, g) => n + g.items.length, 0)).toBe(10);
  });

  it("sums up by project", () => {
    expect(projectSummary(items([2, 1]), nameOf)).toBe("web 2 · api 1");
    expect(projectSummary(items([4, 3, 2, 1, 1]), nameOf)).toBe("web 4 · api 3 · docs 2 · 2 more in 2 projects");
  });
});

it("says what a permission is for without what it would run", () => {
  expect(permissionText([permit("a", "t", 1)])).toBe("wants to run a command");
  expect(permissionText([permit("a", "t", 1, "Write"), permit("b", "t", 1)])).toBe("wants to use Write, and 1 more");
  expect(permissionText([{ ...permit("a", "t", 1), assistantProposal: {} } as unknown as ApprovalRequest])).toBe("wants to change assistant settings");
  expect(permissionText([{ ...permit("a", "t", 1), roleProposal: {} } as unknown as ApprovalRequest])).toBe("wants to save a worker role");
});

describe("a PR is ready only when an agent marked it", () => {
  const green = thread("a", { links: [link("acme/web#1")] });
  const one = (n: ReadyNote) => new Map([["acme/web#1", n]]);

  it("keeps one GitHub shows green in progress until it's marked", () => {
    const none = show({ threads: [green], notes: new Map() });
    expect(none.ready).toEqual([]);
    expect(none.progress).toMatchObject([{ text: "Stopped · #1 not marked ready", notes: [] }]);
    // GitHub's own capitals don't matter.
    const done = show({ threads: [{ ...green, links: [link("Acme/Web#1")] }], notes: one(note()) });
    expect(done.ready).toMatchObject([{ id: "pr:acme/web#1", note: note() }]);
    expect(done.progress).toEqual([]);
  });

  it("doesn't list a stacked PR that GitHub calls mergeable into another open one", () => {
    const base = thread("base", { links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] });
    const stacked = thread("top", { links: [link("acme/web#2", { pr: pr({ conflicts: false, below: 1 }) })] });
    const { ready, progress } = show({ threads: [base, stacked], notes: new Map() });
    expect(ready).toEqual([]);
    expect(progress.map((p) => p.text)).toEqual(["Stopped · #1 checks failed", "Stopped · #2 not marked ready"]);
    // Not even once it's marked itself.
    expect(show({ threads: [base, stacked], notes: new Map([["acme/web#2", note()]]) }).ready).toEqual([]);
  });

  it("says why a working thread's isn't", () => {
    const text = (notes: DashboardInput["notes"]) => show({ threads: [{ ...green, status: "running" }], notes }).progress.map((p) => p.text);
    expect(text(new Map())).toEqual(["Working · #1 not marked ready"]);
    expect(text(one(note("a test is missing")))).toEqual(["Working · #1 not ready: a test is missing"]);
  });

  it("keeps an idle assistant's own PR on the page while it isn't ready", () => {
    const own = (extra: Partial<PrStatus> = {}) => thread("as", { assistant: true, links: [link("acme/web#1", { pr: pr(extra) })] } as unknown as Partial<Thread>);
    const { ready, progress } = show({ threads: [own()], notes: new Map() });
    expect([ready, progress.map((p) => p.text)]).toEqual([[], ["Stopped · #1 not marked ready"]]);
    // Once it's ready, only what else the assistant does is listed.
    const texts = (extra: Partial<Thread>, live?: DashboardLive) => {
      const { ready, progress } = show({ threads: [{ ...own(), ...extra }], notes: one(note()), ...(live && { live }) });
      expect(ids(ready)).toEqual(["pr:acme/web#1"]);
      return progress.map((p) => p.text);
    };
    expect(texts({})).toEqual([]);
    expect(texts({ status: "running" })).toEqual(["Working"]);
    expect(texts({ status: "awaiting-approval" })).toEqual(["Needs approval"]);
    expect(texts({}, known([own()], {}, ["as"]))).toEqual(["Stopped before it finished"]);
    expect(texts({}, known())).toEqual(["Finished"]);
    expect(show({ threads: [own({ checks: "failing" })], notes: one(note("it's half done")) }).progress).toMatchObject([{ text: "Stopped · #1 checks failed", notes: [note("it's half done")] }]);
  });

  it("gives an agent's reason why one isn't, unless GitHub shows one first", () => {
    const threads = [green, thread("b", { links: [link("acme/web#2", { pr: pr({ checks: "failing" }) })] })];
    const { ready, progress } = show({ threads, notes: new Map([["acme/web#1", note("the refund case is untested")], ["acme/web#2", note("it's half done")]]) });
    expect(ready).toEqual([]);
    expect(progress.map((p) => p.text)).toEqual(["Stopped · #1 not ready: the refund case is untested", "Stopped · #2 checks failed"]);
  });

  it("holds back a marked one while GitHub shows something left to do", () => {
    const failing = { ...green, links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] };
    const { ready, progress } = show({ threads: [failing], notes: one(note()) });
    expect([ready, progress.map((p) => p.text)]).toEqual([[], ["Stopped · #1 checks failed"]]);
  });

  it("doesn't claim one is unmarked when notes couldn't be loaded", () => {
    const { ready, progress } = show({ threads: [green], notes: null });
    expect([ready, progress.map((p) => p.text)]).toEqual([[], ["Stopped · #1 couldn't check if it's marked ready"]]);
  });
});

it("offers PR help while idle and leaves pending checks, stack waits and ongoing work alone", () => {
  const action = (extra: Partial<PrStatus>, status: Thread["status"] = "idle", unmarked = false) => {
    const t = thread("a", { status, links: [link("acme/web#1", { pr: pr(extra) })] });
    const step = show({ threads: [t], ...(unmarked && { notes: new Map() }) }).progress[0]?.followUp;
    return step === true ? undefined : step?.message;
  };
  for (const blocker of [{ checks: "failing" }, { conflicts: true }, { unresolved: 1 }, { review: "changes-requested" }] as const) {
    expect(action(blocker)).toContain("acme/web#1");
    expect(action(blocker, "running")).toBeUndefined();
  }
  expect(action({ conflicts: true })).toBe("Resolve the merge conflict on acme/web#1.");
  expect(action({}, "idle", true)).toContain("acme/web#1");
  for (const waiting of [{ checks: "pending" }, { below: 2 }, { conflicts: null }] as const) expect(action(waiting)).toBeUndefined();
});

import { describe, expect, it } from "vitest";
import type { DashboardLive } from "@shared/dashboardPage";
import type { ApprovalRequest, PrStatus, Project, TaskCounts, Thread, ThreadLink } from "@shared/types";
import { byProject, dashboard, hasNewReport, type DashboardInput, type DashboardModel, needsYou, permissionTitle, projectSummary, type ReviewGroup, shorten, stillOpen } from "./model";
import { STATUS } from "../status";
import { prBlocker, type ReadyNote } from "@shared/dashboard";
import type { DashboardAction } from "@shared/dashboardReview";
import { prIdentity } from "@shared/workDecision";

const project = (id: string, extra: Partial<Project> = {}) => ({ id, name: id, path: `/tmp/${id}`, githubRepo: `acme/${id}`, ...extra }) as Project;
const pr = (extra: Partial<PrStatus> = {}) => ({ checks: "passing", review: null, unresolved: 0, conflicts: false, below: null, ...extra }) as PrStatus;
const link = (ref: string, extra: Partial<ThreadLink> = {}) => ({ kind: "github-pr", ref, role: "implementing", state: "open", title: null, createdAt: 10, updatedAt: 10, pr: pr(), ...extra }) as ThreadLink;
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
    waiting: needsYou({ threads: input.threads ?? [], approvals: input.approvals ?? [], stale: input.stale }),
  });
const ids = (items: readonly { id: string }[]) => items.map((i) => i.id);
/** Each stuck item in a line: how its thread ended, or its stack's PRs, with why they aren't ready. */
const lines = (stuck: DashboardModel["stuck"] | DashboardModel["reviews"]) =>
  stuck.map((s) => ("kind" in s && s.kind === "linked" ? "linked" : "kind" in s ? `${s.failed ? "Failed" : "Stopped"} ${s.prs}`.trim() : s.prs.map((p) => `#${p.link.ref.split("#")[1]} ${p.blocker ?? "ready"}`).join(", ")));

describe("waiting for you", () => {
  it("lists questions, permissions once per thread, and unseen failures, the longest waiting first", () => {
    const threads = [thread("failed", { status: "error", attentionAt: 50, activityAt: 5 }), thread("a", { status: "awaiting-approval" }), thread("b", { status: "awaiting-approval" })];
    const approvals = [ask("q", "a", 7), permit("p1", "b", 9), permit("p2", "b", 3)];
    const { waiting, progress } = show({ threads, approvals });
    expect(waiting.map((w) => [w.id, w.since])).toEqual([["permission:b", 3], ["failed:failed", 5], ["question:q", 7]]);
    expect(progress).toEqual([]);
    expect(needsYou({ threads, approvals }).map((w) => w.id)).toEqual(ids(waiting));
  });

  it("moves a failure to Stuck once it's been seen", () => {
    const { waiting, stuck, progress } = show({ threads: [thread("a", { status: "error" })] });
    expect([waiting, progress]).toEqual([[], []]);
    expect(stuck).toMatchObject([{ kind: "thread", failed: true, prs: "" }]);
  });

  it("leaves out settled and snoozed threads", () => {
    const threads = [thread("a", { settledAt: 1, status: "error", attentionAt: 1 }), thread("b", { snoozedUntil: 9e15, status: "error", attentionAt: 1 })];
    expect(needsYou({ threads, approvals: [] })).toEqual([]);
    const all = show({ threads });
    expect([all.waiting, all.ready, all.stuck, all.progress]).toEqual([[], [], [], []]);
  });

  it("leaves a stopped thread that waits for an answer to its question, whatever its PR still needs", () => {
    const threads = [thread("a", { attentionAt: 1 }), thread("b", { links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] }), thread("c", { status: "running" })];
    const { ready, stuck, progress } = show({ threads, asking: new Set(["a", "b", "c"]) });
    expect([ready, stuck, progress.map((p) => [p.thread.id, p.text])]).toEqual([[], [], [["c", "Working"]]]);
  });

  it("lists the first ten of a long part, and hides more than one or none", () => {
    const split = (all: string) => {
      const { listed, rest } = shorten([...all]);
      return [listed, rest].map((part) => part.join(""));
    };
    expect(split("abcdefghijk")).toEqual(["abcdefghijk", ""]);
    expect(split("abcdefghijkl")).toEqual(["abcdefghij", "kl"]);
  });

  it("still says an assistant was stopped while a question of its waits", () => {
    const assistant = thread("as", { attentionAt: 1, assistant: true } as unknown as Partial<Thread>);
    const { ready, stuck, progress } = show({ threads: [assistant], live: known([assistant], {}, ["as"]), asking: new Set(["as"]) });
    expect([ready, ids(stuck), progress]).toEqual([[], ["stuck:as:0"], []]);
  });

  it("lists a conflict Nimis gave up on until the user has seen it, once it isn't being worked on", () => {
    const conflicting = (extra: Partial<ThreadLink> = { conflictGivenUp: true }, conflicts = true) => link("acme/web#1", { pr: pr({ conflicts }), conflictResolution: { paused: false, attempts: 3, blocked: true }, ...extra });
    const t = thread("a", { attentionAt: 5, links: [conflicting()] });
    const { waiting, progress } = show({ threads: [t] });
    expect([ids(waiting), progress]).toEqual([["conflict:a"], []]);
    // That row says it all. Another PR of the thread has no other place.
    const other = link("acme/web#2", { pr: pr({ checks: "pending" }) });
    expect(lines(show({ threads: [{ ...t, links: [conflicting(), other] }] }).held)).toEqual(["#2 checks running"]);
    expect(lines(show({ threads: [t] }).held)).toEqual([]);
    // Once for a PR two threads are linked to.
    expect(needsYou({ threads: [t, { ...t, id: "b" }], approvals: [] })).toHaveLength(1);
    const merged = thread("merged", { links: [link("acme/web#1", { state: "merged" })] });
    expect(needsYou({ threads: [t, merged], approvals: [] })).toEqual([]);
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
      const { ready, stuck, progress } = show({ threads: [{ ...own, ...extra }], ...more });
      expect(ids(ready), JSON.stringify(extra)).toEqual(["pr:acme/web#1"]);
      return [...lines(stuck), ...progress.map((p) => p.text)];
    };
    expect(row({}, { tasks: { a: agent } })).toEqual(["Working in the background"]);
    expect(row({ status: "running" })).toEqual(["Working"]);
    expect(row({ status: "setting-up" })).toEqual([STATUS["setting-up"].label]);
    expect(row({ status: "error" })).toEqual(["Failed"]);
    expect(row({}, { live: known([own], {}, ["a"]) })).toEqual(["Stopped"]);
    // How its turn ended isn't known yet, or couldn't be read.
    expect(row({}, { live: known([{ ...own, status: "running" }]) })).toEqual([]);
    expect(row({}, { live: null })).toEqual([]);
    expect(row({}, { asking: new Set(["a"]) })).toEqual([]);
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

  it("keeps a paired worker distinct from its parent and uses the viewer’s last visit", async () => {
    const { combined } = await import("./combined");
    const own = () => link("acme/web#1");
    const workers = [thread("parent", { status: "running", links: [own()] }), thread("child", { parentId: "parent", links: [own()] })];
    const peer = { online: true, trustId: "desk", directory: { threads: workers, control: true, projects: [], tasks: {}, approvals: [],
      dashboard: { live: { ...known(), since: 0, merged: { "acme/web#1": 50 } } } } } as unknown as import("@shared/desktop").DesktopState;
    const { threads, live } = combined([peer], null);
    expect(show({ threads }).ready.map(r => r.thread.id)).toEqual(["paired/desk/child"]);
    expect(show({ threads, live: { ...live, since: 51 } }).done).toEqual([]);
    expect(show({ threads, live: { ...live, since: 49 } }).done).toHaveLength(1);
  });

  it("lists a thread's unready PR though it has a ready one too", () => {
    const links = (checks: PrStatus["checks"]) => [link("acme/web#1"), link("acme/web#2", { pr: pr({ checks }) })];
    const failing = show({ threads: [thread("a", { links: links("failing") })] });
    expect([ids(failing.ready), lines(failing.stuck), failing.progress]).toEqual([["pr:acme/web#1"], ["#2 checks failed"], []]);
    const pending = show({ threads: [thread("a", { links: links("pending") })] });
    expect([ids(pending.ready), pending.stuck, pending.progress.map((p) => p.text)]).toEqual([["pr:acme/web#1"], [], ["Waiting · #2 checks running"]]);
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
    const { ready, stuck } = show({ threads: [thread("a", { links: [link("acme/web#1")] }), thread("b", { links: [link("acme/api#2", { pr: pr({ below: 1 }) })] })] });
    expect(ready).toMatchObject([{ id: "pr:acme/web#1", holdsUp: 0 }]);
    expect(lines(stuck)).toEqual(["#2 goes on top of #1, which no open thread here works on"]);
  });
});

describe("a stack", () => {
  const stack = (base: Partial<ThreadLink> = {}, own: Partial<Thread> = {}) => [
    thread("base", { links: [link("acme/web#1", base)], ...own }),
    thread("middle", { links: [link("acme/web#2", { pr: pr({ below: 1 }) })] }),
    thread("top", { links: [link("acme/web#3", { pr: pr({ below: 2 }) })] }),
  ];
  const without = (key: string, instead?: ReadyNote) => { const notes = marked(stack()); notes.delete(key); return instead ? notes.set(key, instead) : notes; };
  const waiting = "#2 waiting for #1 below it to be ready, #3 waiting for #2 below it to be ready";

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
      const { ready, stuck, progress } = show(input);
      expect([ready, lines(stuck), progress], why).toEqual([[], [`#1 ${why}, ${waiting}`], []]);
    }
  });

  it("doesn't wait for a thread below, whatever it does", () => {
    for (const [status, stopped] of [["running", []], ["error", []], ["idle", ["base"]]] as [Thread["status"], string[]][]) {
      const threads = stack({}, { status });
      const { ready, stuck, progress } = show({ threads, live: known(threads, {}, stopped) });
      expect(ids(ready), status).toEqual(["pr:acme/web#1", "pr:acme/web#2", "pr:acme/web#3"]);
      expect([...stuck, ...progress].map((p) => p.thread.id)).toEqual(["base"]);
    }
  });

  it("lists what's below the first one that isn't ready", () => {
    const { ready, reviews, stuck, progress } = show({ threads: stack(), notes: without("acme/web#2") });
    expect(ready).toMatchObject([{ id: "pr:acme/web#1", holdsUp: 1 }]);
    // The rest of the stack is listed with it, and nowhere else.
    expect(lines(reviews)).toEqual(["#1 ready, #2 not marked ready, #3 waiting for #2 below it to be ready"]);
    expect([stuck, progress]).toEqual([[], []]);
  });

  it("says why a PR itself isn't ready before what's below it", () => {
    const { stuck } = show({ threads: stack({ pr: pr({ checks: "failing" }) }), notes: without("acme/web#2") });
    expect(lines(stuck)).toEqual(["#1 checks failed, #2 not marked ready, #3 waiting for #2 below it to be ready"]);
  });

  it("goes by a snoozed thread's PR, but not by one no open thread works on", () => {
    const listed = (own: Partial<Thread>) => ids(show({ threads: stack({}, own) }).ready);
    expect(listed({ snoozedUntil: 9e15 })).toEqual(["pr:acme/web#2", "pr:acme/web#3"]);
    expect(listed({ snoozedUntil: 9e15, status: "running" })).toEqual(["pr:acme/web#2", "pr:acme/web#3"]);
    expect(listed({ settledAt: 1 })).toEqual([]);
    const unlinked = show({ threads: stack().slice(1) });
    expect([unlinked.ready, lines(unlinked.stuck)]).toEqual([[], ["#2 goes on top of #1, which no open thread here works on, #3 waiting for #2 below it to be ready"]]);
  });

  it("carries on once the PR below has merged, as GitHub then says there's none", () => {
    // Until then, it doesn't blame the thread that merged it.
    const merged = show({ threads: stack({ state: "merged" }) });
    expect([merged.stuck, merged.progress, lines(merged.held)]).toEqual([[], [], ["#2 checking GitHub, #3 waiting for #2 below it to be ready"]]);
    const threads = [thread("middle", { links: [link("acme/web#2")] }), stack()[2]];
    expect(ids(show({ threads }).ready)).toEqual(["pr:acme/web#2", "pr:acme/web#3"]);
  });

  it("isn't listed before GitHub has said what's below, or if it goes in circles", () => {
    const unknown = show({ threads: [thread("a", { links: [link("acme/web#1", { pr: pr({ below: undefined }) })] })] });
    expect([unknown.ready, unknown.progress.map((p) => p.text)]).toEqual([[], ["Waiting · #1 checking GitHub"]]);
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

  it.each([true, false])("keeps an unread draft in Stuck while reading (conflicts %s)", (conflicts) => {
    const links = [link("acme/web#1", { state: "draft", pr: pr({ conflicts }) })];
    for (const [attentionAt, reading] of [[5, null], [null, "stuck:a:0"], [null, null]] as const) {
      const { ready, stuck, progress } = show({ threads: [thread("a", { attentionAt, links })], notes: new Map(), reading });
      expect([ready, progress]).toEqual([[], []]);
      expect(stuck).toMatchObject([{ id: "stuck:a:0", unread: attentionAt !== null, prs: "#1 draft" }]);
    }
  });

  it("lists it when no agent said whether its PR is ready, without calling the PR ready", () => {
    const threads = [thread("a", { attentionAt: 5, links: [link("acme/web#1")] })];
    const { ready, progress } = show({ threads, notes: new Map() });
    expect(ready).toMatchObject([{ id: "report:a:0", kind: "report", unread: true, prs: "#1 not marked ready" }]);
    expect(progress).toEqual([]);
    // Beside another PR of its that was marked.
    const two = [thread("a", { attentionAt: 5, links: [link("acme/web#1"), link("acme/web#3")] })];
    expect(ids(show({ threads: two, notes: new Map([["acme/web#3", note()]]) }).ready)).toEqual(["report:a:0", "pr:acme/web#3"]);
    expect(show({ threads: two, notes: new Map([["acme/web#3", note("half done")]]) }).ready).toMatchObject([{ id: "report:a:0", prs: "#1 not marked ready, #3 not ready: half done" }]);
    // Closed once it's read, and gone from here as soon as it's marked.
    const read = [{ ...threads[0], attentionAt: null }];
    expect(ids(show({ threads: read, notes: new Map(), reading: "report:a:0" }).ready)).toEqual(["report:a:0"]);
    expect(lines(show({ threads: read, notes: new Map() }).stuck)).toEqual(["Stopped #1 not marked ready"]);
    expect(ids(show({ threads: two }).ready)).toEqual(["pr:acme/web#1", "pr:acme/web#3"]);
  });

  const pull = (extra: Partial<PrStatus> = {}) => ({ attentionAt: 5, links: [link("acme/web#1", { pr: pr(extra) })] });

  it("keeps another open review from reading the reply while the finish status refreshes", () => {
    const threads = [thread("a", { attentionAt: 5, links: [link("acme/web#1"), link("acme/web#2", { pr: pr({ checks: "failing" }) })] })];
    for (const live of [known([thread("a", { status: "running" })]), known(threads)]) {
      const { reviews, stuck } = show({ threads, live, reading: "pr:acme/web#1", notes: new Map([["acme/web#1", note()]]) });
      expect(reviews[0].prs[0]).toMatchObject({ kind: "pr", report: null });
      expect(stuck).toMatchObject([{ id: "stuck:a:0", unread: true }]);
    }
  });

  it("doesn't inherit an open review when it gains a stuck reply or another turn", () => {
    const review = (failing: boolean, activityAt: number, attentionAt: number | null = 5) => {
      const links = [link("acme/web#1", { pr: pr({ checks: failing ? "failing" : "passing" }) }), link("acme/web#2", { state: "draft" })];
      const page = show({ threads: [thread("a", { links, activityAt, attentionAt })], notes: new Map([["acme/web#1", note()]]) });
      return (page.reviews[0] ?? page.stuck[0]) as ReviewGroup;
    };
    const stuck = review(true, 1);
    expect(hasNewReport(stuck, review(false, 1))).toBe(true);
    expect(hasNewReport(review(true, 2), stuck)).toBe(true);
    expect(hasNewReport(review(true, 1, null), stuck)).toBe(false);
    expect(hasNewReport(stuck, stuck)).toBe(false);
  });

  it("protects a worker's stuck reply once its coordinator finishes", () => {
    const links = [link("acme/web#1"), link("acme/web#2", { pr: pr({ checks: "failing" }) })];
    const threads = [thread("lead"), thread("w", { attentionAt: 5, links })];
    const notes = new Map([["acme/web#1", note()], ["acme/web#2", note("Needs work")]]);
    const { reviews, stuck } = show({ threads, notes, live: known(threads, { w: ["lead"] }) });
    expect(reviews[0].prs[0]).toMatchObject({ kind: "pr", report: null });
    expect(stuck).toMatchObject([{ id: "stuck:w:0", unread: true }]);
  });

  it("keeps the whole report in Stuck when only one of two unmarked PRs needs work", () => {
    for (const extra of [{ conflicts: true }, { checks: "failing" }, { review: "changes-requested" }, { unresolved: 1 }] as const) {
      const links = [...pull(extra).links, link("acme/web#2")];
      const { ready, stuck, progress } = show({ threads: [thread("a", { attentionAt: 5, links })], notes: new Map() });
      expect([ready, progress]).toEqual([[], []]);
      expect(stuck).toMatchObject([{ unread: true, prs: expect.stringMatching(/^#1 .+, #2 not marked ready$/) }]);
    }
  });

  it("lists it whatever else holds that PR up, but in Stuck if it was cut off first", () => {
    const threads = [thread("a", pull({ checks: "pending" }))];
    expect(show({ threads, notes: new Map() }).ready).toMatchObject([{ id: "report:a:0", prs: "#1 checks running" }]);
    const cut = show({ threads, notes: new Map(), live: known(threads, {}, ["a"]) });
    expect([cut.ready, lines(cut.stuck)]).toEqual([[], ["Stopped #1 checks running"]]);
  });

  it("leaves it out once an agent said something, while a thread still works or asks, or if marks couldn't be loaded", () => {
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
      const live = known(threads, { w: ["lead"] });
      live.open.w.attendedBy = [{ id: "lead", activityAt: 9 }];
      return show({ threads, notes, tasks, live }).ready.map((r) => [r.id, r.kind === "report" && r.prs]);
    };
    const worker = ["report:w:0", "#1 not marked ready"];
    expect(of({})).toEqual([worker]);
    expect(of({ assistant: true } as unknown as Partial<Thread>)).toEqual([worker]);
    expect(of({ status: "running" })).toEqual([]);
    expect(of({ status: "awaiting-approval" })).toEqual([]);
    expect(of({}, new Map(), { lead: agent })).toEqual([]);
    // Any of several.
    const both = [thread("idle"), thread("busy", { status: "running" }), thread("w", pull())];
    for (const heardBy of [["idle", "busy"], ["busy", "idle"]]) {
      const live = known(both, { w: heardBy });
      live.open.w.attendedBy = [{ id: "busy" }];
      expect(show({ threads: both, notes: new Map(), live }).ready).toEqual([]);
    }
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
    const { ready, stuck, progress } = show({ threads, live: known(threads, { w: ["lead"] }) });
    expect([ready, stuck, ids(progress)]).toEqual([[], [], ["progress:lead:0"]]);
  });

  it("moves only the reported PR while one of several coordinators handles CI", () => {
    const failing = (n: number) => link(`acme/web#${n}`, { pr: pr({ checks: "failing" }) });
    const leads = ["first", "second"];
    const workers = [
      thread("one", { links: [failing(1)] }), thread("two", { links: [failing(2)] }),
      thread("other", { links: [failing(3)], attentionAt: 5 }),
      thread("failed", { status: "error" }), thread("stopped"),
      thread("working", { links: [failing(4)] }), thread("asking", { links: [failing(5)] }),
    ];
    const notes = marked(workers);
    notes.delete("acme/web#3");
    for (const status of ["idle", "running", "idle"] as const) {
      const threads = [thread("first"), thread("second", { status }), ...workers];
      const live = known(threads, Object.fromEntries(workers.map(w => [w.id, leads])), ["stopped"]);
      if (status === "running") live.open.one.attendedBy = [{ id: "second", pr: "acme/web#1" }];
      const page = show({ threads, live, notes, tasks: { working: agent }, asking: new Set(["asking"]) });
      expect(ids(page.stuck)).toEqual([
        ...(status === "idle" ? ["stack:acme/web#1"] : []), "stack:acme/web#2", "stuck:other:0", "stuck:failed:0", "stuck:stopped:0",
      ]);
      expect(page.stuck).toContainEqual(expect.objectContaining({ id: "stuck:other:0", unread: true, prs: "#3 checks failed" }));
      expect(page.progress.map(p => p.text)).toEqual([
        ...(status === "running" ? ["Working"] : []),
        "Working in the background · #4 checks failed",
        ...(status === "running" ? ["Coordinated by Title second · #1 checks failed"] : []),
      ]);
    }
  });

  it("keeps the other PR and unread reply separate from a coordinator's PR update", () => {
    for (const order of [[1, 2], [2, 1]]) {
      const links = order.map(n => link(`acme/web#${n}`, { state: "draft" }));
      const threads = [thread("lead", { status: "running", activityAt: 8 }), thread("worker", { links, attentionAt: 5 })];
      const live = known(threads, { worker: ["lead"] });
      const stuck = () => ids(show({ threads, live }).stuck).sort();
      const both = ["stack:acme/web#1", "stack:acme/web#2"];
      expect(stuck()).toEqual(both);
      live.open.worker.attendedBy = [{ id: "lead", activityAt: 7, pr: "acme/web#1" }];
      expect(stuck()).toEqual(both);
      live.open.worker.attendedBy = [{ id: "lead", activityAt: 8, pr: "acme/web#1" }];
      for (const notes of [marked(threads), new Map()]) {
        const page = show({ threads, live, notes });
        expect(page.progress).toMatchObject([{ text: "Working" }, { text: "Coordinated by Title lead · #1 draft", unread: false, working: false, skipReport: true }]);
        expect(page.stuck).toMatchObject(notes.size
          ? [{ id: "stack:acme/web#2", prs: [{ report: { unread: true, prs: "" } }] }]
          : [{ id: "stuck:worker:0", unread: true, prs: "#2 draft" }]);
      }
      live.open.worker.attendedBy.push({ id: "lead", activityAt: 8, pr: "acme/web#2" });
      const batch = show({ threads, live });
      expect(batch.stuck).toEqual([]);
      expect(batch.progress.filter(p => p.working).map(p => p.thread.id)).toEqual(["lead"]);
      expect(batch.progress.filter(p => !p.working && !p.skipReport)).toMatchObject([{ unread: true }]);
      live.open.worker.heardBy = [];
      expect(stuck()).toEqual(both);
    }
  });

  it("keeps a local draft in Stuck while the coordinator handles a PR owned elsewhere", () => {
    const links = [1, 2].map(n => link(`acme/web#${n}`, { state: "draft" }));
    const threads = [thread("lead", { status: "running" }), thread("worker", { links, attentionAt: 5 })];
    const live = known(threads, { worker: ["lead"] });
    const elsewhere = new Map([["acme/web#1", true]]);
    live.open.worker.attendedBy = [{ id: "lead", pr: "acme/web#1" }];
    const page = show({ threads, live, elsewhere });
    expect(page.stuck).toMatchObject([{ id: "stack:acme/web#2", prs: [{ report: { unread: true } }] }]);
    expect(page.progress.map(p => p.thread.id)).toEqual(["lead"]);
    live.open.worker.attendedBy = [{ id: "lead", pr: "acme/web#2" }];
    expect(show({ threads, live, elsewhere }).stuck).toEqual([]);
  });

  it("keeps the reply readable when the worker's other failing PR is in a partially ready stack", () => {
    const links = [
      link("acme/web#1"), link("acme/web#2", { pr: pr({ checks: "failing", below: 1 }) }),
      link("acme/web#3", { pr: pr({ checks: "failing" }) }),
    ];
    const threads = [thread("lead", { status: "running" }), thread("worker", { links, attentionAt: 5 })];
    const live = known(threads, { worker: ["lead"] });
    live.open.worker.attendedBy = [{ id: "lead", pr: "acme/web#3" }];
    const page = show({ threads, live });
    expect(ids(page.ready)).toEqual(["pr:acme/web#1"]);
    expect(page.stuck).toEqual([]);
    expect(page.progress).toMatchObject([{ text: "Working" }, { text: "Coordinated by Title lead · #3 checks failed", unread: true }]);
    expect(page.progress[1].skipReport).toBeFalsy();
  });

  it("shows who handles CI even when another worker represents the same PR", () => {
    const links = [link("acme/web#3", { pr: pr({ checks: "failing" }) })];
    const threads = [thread("lead", { status: "running" }), thread("old", { links }), thread("new", { links, activityAt: 9, attentionAt: 5 })];
    const live = known(threads, { old: ["lead"], new: ["lead"] });
    live.open.old.attendedBy = [{ id: "lead", pr: "acme/web#3" }];
    for (const notes of [marked(threads), new Map()]) {
      const page = show({ threads, live, notes });
      expect([page.stuck, page.ready]).toEqual([[], []]);
      expect(page.progress).toMatchObject([{ text: "Working" }, { thread: { id: "new" }, text: "Coordinated by Title lead · #3 checks failed", unread: true }]);
    }
    live.open.new.heardBy = [];
    expect(ids(show({ threads, live, notes: new Map() }).ready)).toEqual(["report:new:9"]);
  });

  it("leaves what a worker left undone to the thread that coordinates it, while that works", () => {
    const of = (lead: Partial<Thread>, own: Partial<Thread>, stopped: string[] = []) => {
      const threads = [thread("lead", lead), thread("w", own)];
      const live = known(threads, { w: ["lead"] }, stopped);
      live.open.w.attendedBy = [{ id: "lead" }];
      const { stuck, progress } = show({ threads, live });
      return [lines(stuck), progress.flatMap((p) => (p.thread.id === "w" ? [p.text] : []))];
    };
    const failing = { links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] };
    expect(of({ status: "running" }, failing)).toEqual([[], ["Coordinated by Title lead · #1 checks failed"]]);
    expect(of({}, failing)).toEqual([["#1 checks failed"], []]);
    for (const [own, stopped, line] of [[{ status: "error" }, [], "Failed"], [{}, ["w"], "Stopped"]] as [Partial<Thread>, string[], string][]) {
      expect(of({ status: "running" }, own, stopped)).toEqual([[], ["Coordinated by Title lead"]]);
      expect(of({}, own, stopped)).toEqual([[line], []]);
    }
  });

  it("drops a finished thread once it's been read", () => {
    const { ready, stuck, progress } = show({ threads: [thread("a")] });
    expect([ready, stuck, progress]).toEqual([[], [], []]);  });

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

  it("lists it in Stuck if it was stopped, read or not", () => {
    const live = known([thread("a")], {}, ["a"]);
    for (const attentionAt of [5, null]) {
      const { ready, stuck, progress } = show({ threads: [thread("a", { attentionAt })], live });
      expect([ready, lines(stuck), progress]).toEqual([[], ["Stopped"], []]);
    }
  });

  it("leaves out an assistant's reply, unless it was stopped before it finished", () => {
    const assistant = thread("as", { assistant: true, attentionAt: 5, links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] } as unknown as Partial<Thread>);
    const replied = show({ threads: [assistant] });
    expect([replied.ready, lines(replied.stuck)]).toEqual([[], ["#1 checks failed"]]);
    const chat = { ...assistant, links: [] };
    expect(show({ threads: [chat] })).toMatchObject({ ready: [], stuck: [], progress: [] });
    expect(ids(show({ threads: [chat], live: known([chat], {}, ["as"]) }).stuck)).toEqual(["stuck:as:0"]);
  });

  it("keeps the next reply closed in both sections", () => {
    const next = thread("a", { activityAt: 9, attentionAt: 9 });
    expect(show({ threads: [next], reading: "report:a:7" }).ready[0]).toMatchObject({ id: "report:a:9", unread: true });
    const read = { ...next, attentionAt: null, assistant: { name: "Reader" } } as unknown as Thread;
    expect(ids(show({ threads: [read], live: known([read], {}, ["a"]) }).stuck)).toEqual(["stuck:a:9"]);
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

it("orders what's in progress by project, working threads first, and names one that needs approval", () => {
  const threads = [thread("a", { projectId: "api", status: "running" }), thread("b"), thread("c", { status: "awaiting-approval" }), thread("d", { status: "running" })];
  expect(show({ threads }).progress.map((p) => [p.thread.id, p.text])).toEqual([["d", "Working"], ["c", "Needs approval"], ["a", "Working"]]);
});

it("lists an assistant in progress only while it works", () => {
  const assistant = thread("a", { assistant: { name: "Robin" } } as unknown as Partial<Thread>);
  expect(show({ threads: [assistant] }).progress).toEqual([]);
  expect(show({ threads: [{ ...assistant, status: "running" }] }).progress).toHaveLength(1);
  // Set to be silent, a failure of its isn't waiting for the user.
  expect(show({ threads: [{ ...assistant, status: "error" }] }).stuck).toMatchObject([{ failed: true }]);
  // A PR of its own has no other row to say why it isn't ready.
  const missing = note("a test is missing");
  const held = show({ threads: [{ ...assistant, links: [link("acme/web#1")] }], notes: new Map([["acme/web#1", missing]]) });
  expect(held.ready).toEqual([]);
  expect(held.stuck).toMatchObject([{ kind: "thread", prs: "#1 not ready: a test is missing" }]);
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
  expect(show({ threads })).toEqual({ reviews: [], waiting: [], ready: [], held: [], stuck: [], progress: [], done: [] });
  expect(needsYou({ threads, approvals: [permit("p", "failed", 1)] })).toEqual([]);
});

describe("a very full list", () => {
  const projects = ["web", "api", "docs", "tools", "site"].map((id) => project(id));
  const nameOf = (id: string) => id;
  const items = (counts: number[]) => counts.flatMap((n, i) => Array.from({ length: n }, (_, j) => ({ id: `${i}-${j}`, thread: thread(`${i}-${j}`, { projectId: projects[i].id }) })));

  it("groups by project, with single ones together", () => {
    expect(byProject(items([4, 3, 1, 1]), nameOf).map((g) => [g.label, g.items.length])).toEqual([["web", 4], ["api", 3], ["2 other projects", 2]]);
    expect(byProject(items([1, 1]), nameOf)).toHaveLength(2);
  });

  it("loses and repeats nothing with forty threads", () => {
    const threads = Array.from({ length: 40 }, (_, i) => thread(`t${i}`, {
      projectId: projects[i % 5].id,
      ...(i % 4 === 0 ? { links: [link(`acme/${projects[i % 5].id}#${i}`)] } : i % 4 === 1 ? { status: "running" as const } : i % 4 === 2 ? { attentionAt: i } : { status: "error" as const, attentionAt: i }),
    }));
    const { waiting, ready, progress } = show({ projects, threads });
    expect([waiting.length, ready.length, progress.length]).toEqual([10, 20, 10]);
    expect(new Set([...waiting, ...ready, ...progress].map((i) => i.thread.id)).size).toBe(40);
    const { listed, rest } = shorten(ready);
    expect([...listed, ...rest]).toEqual(ready);
  });

  it("sums up by project", () => {
    expect(projectSummary(items([2, 1]), nameOf)).toBe("web 2 · api 1");
    expect(projectSummary(items([4, 3, 2, 1, 1]), nameOf)).toBe("web 4 · api 3 · docs 2 · 2 more in 2 projects");
  });
});

it("titles a permission with what it would do", () => {
  const title = (toolName: string, input: Record<string, unknown> = {}, extra = {}) => permissionTitle({ ...permit("a", "t", 1, toolName), input, ...extra } as unknown as ApprovalRequest);
  expect(title("Bash", { command: "ls", description: " Add the phone column\nand more" })).toBe("Add the phone column");
  for (const description of [undefined, " ", 3]) expect(title("Bash", { command: "ls", description })).toBe("Run a command");
  expect(title("Write", { file_path: "/tmp/web/src/pay.ts" })).toBe("Write pay.ts");
  expect(title("Edit", { file_path: "C:\\web\\pay.ts" })).toBe("Edit pay.ts");
  expect(title("Edit")).toBe("Use Edit");
  // Only reading, but the tool's own name says so.
  expect(title("Read", { file_path: "/tmp/.env" })).toBe("Use Read");
  expect(title("x", {}, { assistantProposal: {} })).toBe("Change assistant settings");
  expect(title("x", {}, { roleProposal: {} })).toBe("Save a worker role");
});

describe("a PR is ready only when an agent marked it", () => {
  const green = thread("a", { links: [link("acme/web#1")] });
  const one = (n: ReadyNote) => new Map([["acme/web#1", n]]);

  it("doesn't list one GitHub shows green as ready until it's marked", () => {
    const none = show({ threads: [green], notes: new Map() });
    expect(none.ready).toEqual([]);
    expect(none.stuck).toMatchObject([{ prs: "#1 not marked ready", notes: [] }]);
    // GitHub's own capitals don't matter.
    const done = show({ threads: [{ ...green, links: [link("Acme/Web#1")] }], notes: one(note()) });
    expect(done.ready).toMatchObject([{ id: "pr:acme/web#1", note: note() }]);
    expect([done.stuck, done.progress]).toEqual([[], []]);
  });

  it("doesn't list a stacked PR that GitHub calls mergeable into another open one", () => {
    const base = thread("base", { links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] });
    const stacked = thread("top", { links: [link("acme/web#2", { pr: pr({ conflicts: false, below: 1 }) })] });
    const { ready, stuck } = show({ threads: [base, stacked], notes: new Map() });
    expect(ready).toEqual([]);
    expect(lines(stuck)).toEqual(["Stopped #1 checks failed", "Stopped #2 not marked ready"]);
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
    const { ready, stuck } = show({ threads: [own()], notes: new Map() });
    expect([ready, lines(stuck)]).toEqual([[], ["Stopped #1 not marked ready"]]);
    // Once it's ready, only what else the assistant does is listed.
    const texts = (extra: Partial<Thread>, live?: DashboardLive) => {
      const { ready, stuck, progress } = show({ threads: [{ ...own(), ...extra }], notes: one(note()), ...(live && { live }) });
      expect(ids(ready)).toEqual(["pr:acme/web#1"]);
      return [...lines(stuck), ...progress.map((p) => p.text)];
    };
    expect(texts({})).toEqual([]);
    expect(texts({ status: "running" })).toEqual(["Working"]);
    expect(texts({ status: "awaiting-approval" })).toEqual(["Needs approval"]);
    expect(texts({}, known([own()], {}, ["as"]))).toEqual(["Stopped"]);
    expect(texts({}, known())).toEqual([]);
    expect(show({ threads: [own({ checks: "failing" })], notes: one(note("it's half done")) }).stuck).toMatchObject([{ prs: "#1 checks failed", notes: [note("it's half done")] }]);
  });

  it("gives an agent's reason why one isn't, unless GitHub shows one first", () => {
    const threads = [green, thread("b", { links: [link("acme/web#2", { pr: pr({ checks: "failing" }) })] })];
    const { ready, stuck } = show({ threads, notes: new Map([["acme/web#1", note("the refund case is untested")], ["acme/web#2", note("it's half done")]]) });
    expect(ready).toEqual([]);
    expect(lines(stuck)).toEqual(["Stopped #1 not ready: the refund case is untested", "Stopped #2 checks failed"]);
    // Shown when opened, as the line above doesn't.
    expect(stuck).toMatchObject([{ notes: [] }, { notes: [note("it's half done")] }]);
  });

  it("holds back a marked one while GitHub shows something left to do", () => {
    const failing = { ...green, links: [link("acme/web#1", { pr: pr({ checks: "failing" }) })] };
    const { ready, stuck, progress } = show({ threads: [failing], notes: one(note()) });
    expect([ready, lines(stuck), progress]).toEqual([[], ["#1 checks failed"], []]);
  });

  it("doesn't claim one is unmarked when notes couldn't be loaded", () => {
    const { ready, progress } = show({ threads: [green], notes: null });
    expect([ready, progress.map((p) => p.text)]).toEqual([[], ["Waiting · #1 couldn't check if it's marked ready"]]);
  });
});

describe("a review recorded for a commit", () => {
  const reviewed = (head: string) => ({ body: { kind: "ready", notReady: null, reviewedHead: head } }) as ReadyNote;
  const view = (extra: Partial<PrStatus>, more: Parameters<typeof show>[0] = {}) => {
    const { ready, held, stuck, progress } = show({ threads: [thread("a", { links: [link("acme/web#1", { pr: pr({ head: "one", ...extra }) })] })], notes: new Map([["acme/web#1", reviewed("one")]]), ...more });
    return [ids(ready), [...held, ...stuck].map((s) => ("kind" in s ? s.prs : s.prs[0].blocker)), progress.map((p) => p.text)];
  };

  it("lists the PR only while GitHub shows that commit's checks passed", () => {
    const listed = [["pr:acme/web#1"], [], []];
    expect(view({ checks: "pending", running: 1 })).toEqual([[], [], ["Waiting · #1 checks running · agent review done"]]);
    expect(view({ checks: "failing" })).toEqual([[], ["checks failed · agent review done"], []]);
    // Run again on the same commit.
    expect(view({ checks: "pending", running: 1, previousCI: "failing" })).toEqual([[], [], ["Waiting · #1 checks running · agent review done"]]);
    expect(view({})).toEqual(listed);
    // It's no way around what else holds a PR back.
    expect(view({ unresolved: 1 })[1]).toEqual(["1 unresolved comment · agent review done"]);
    expect(view({ conflicts: true })[1]).toEqual(["conflicts with the base branch · agent review done"]);
  });

  it("goes to Stuck for a fresh review after a push, whatever CI says of the new commit", () => {
    expect(view({ head: "two" })).toEqual([[], ["changed since its review"], []]);
    expect(view({ head: "two", checks: "pending" })).toEqual([[], ["checks running · changed since its review"], []]);
    expect(view({ head: "two", checks: "failing" })[1]).toEqual(["checks failed · changed since its review"]);
    // Back at the commit it covers.
    expect(view({})[0]).toEqual(["pr:acme/web#1"]);
    expect(view({ head: null })[2]).toEqual(["Waiting · #1 checking GitHub"]);
  });

  it("takes no checks for a pass only once an agent found that the repository has no CI", () => {
    const since = (minutes: number) => view({ checks: null }, { notes: new Map([["acme/web#1", { body: { kind: "ready", notReady: null, reviewedHead: "one" }, updatedAt: Date.now() - minutes * 60_000 } as ReadyNote]]) });
    // They can take a moment after a push.
    expect(since(1)).toEqual([[], [], ["Waiting · #1 no checks reported yet"]]);
    expect(since(15)).toEqual([[], ["no checks reported yet"], []]);
    const noCi = (extra: Partial<PrStatus>) => view({ checks: null, ...extra }, { notes: new Map([["acme/web#1", { body: { kind: "ready", notReady: null, reviewedHead: "one", noCi: true } } as ReadyNote]]) });
    expect(noCi({})[0]).toEqual(["pr:acme/web#1"]);
    expect(noCi({ head: "two" })).toEqual([[], ["changed since its review"], []]);
    // One from before notes named a commit.
    expect(view({ checks: null }, { notes: new Map([["acme/web#1", note()]]) })[0]).toEqual(["pr:acme/web#1"]);
  });

  it("is still shown with what holds it back while its thread asks", () => {
    const asking = { asking: new Set(["a"]) };
    expect(view({ head: "two" }, asking)).toEqual([[], ["changed since its review"], []]);
    expect(view({ checks: "pending" }, asking)).toEqual([[], ["checks running · agent review done"], []]);
    expect(view({}, asking)[0]).toEqual(["pr:acme/web#1"]);
    // Or needs a permission.
    expect(view({ checks: "pending" }, { approvals: [permit("p", "a", 1)] })).toEqual([[], ["checks running · agent review done"], []]);
  });

  it("never lifts a hold, however green its commit", () => {
    const held = { body: { kind: "ready", notReady: "waiting for CI", reviewedHead: "one" } } as ReadyNote;
    expect(view({}, { notes: new Map([["acme/web#1", held]]) }).slice(0, 2)).toEqual([[], ["#1 not ready: waiting for CI"]]);
  });
});

describe("a stack that isn't ready yet", () => {
  const links = (bottom: Partial<PrStatus>) => [link("acme/web#1", { pr: pr(bottom) }), link("acme/web#2", { pr: pr({ below: 1 }) }), link("acme/web#3", { pr: pr({ below: 2 }) })];
  const waiting = "#1 checks running, #2 waiting for #1 below it to be ready, #3 waiting for #2 below it to be ready";

  it("is one row in merge order with every reason, also while its thread asks or works", () => {
    const own = thread("a", { links: links({ checks: "pending" }) });
    const view = (extra: Partial<Thread> = {}, more: Parameters<typeof show>[0] = {}) => show({ threads: [{ ...own, ...extra }], ...more });
    for (const page of [view(), view({}, { asking: new Set(["a"]) }), view({ status: "awaiting-approval" }, { approvals: [ask("q", "a", 1)] })]) {
      expect([lines(page.held), page.ready, page.reviews, page.stuck, page.progress]).toEqual([[waiting], [], [], [], []]);
    }
    // What its thread does is a row of its own, which doesn't repeat the PRs.
    const working = view({ status: "running" });
    expect([lines(working.held), working.progress.map((p) => p.text)]).toEqual([[waiting], ["Working · #1, #2, #3"]]);
    expect(view({ status: "error", attentionAt: 1 }).held[0].prs[0].doing).toBe("stopped on an error");
    const failed = view({ status: "error" });
    expect([lines(failed.held), lines(failed.stuck)]).toEqual([[waiting], ["Failed"]]);
  });

  it("keeps an agent's holds in it, with an open question or without", () => {
    const own = thread("a", { links: links({}) });
    const notes = new Map([["acme/web#1", note("needs your answer")], ["acme/web#2", note("built on #1")], ["acme/web#3", note()]]);
    const row = "#1 not ready: needs your answer, #2 not ready: built on #1, #3 waiting for #2 below it to be ready";
    const asked = show({ threads: [own], notes, asking: new Set(["a"]) });
    expect([lines(asked.held), asked.stuck, asked.progress]).toEqual([[row], [], []]);
    const idle = show({ threads: [own], notes });
    expect([idle.held, lines(idle.stuck), idle.progress]).toEqual([[], [row], []]);
  });

  it("shows a hold beside what GitHub says, whatever its thread does", () => {
    const own = thread("a", { links: links({ checks: "pending" }) });
    const notes = new Map([["acme/web#1", note("needs your decision")], ["acme/web#2", note()], ["acme/web#3", note()]]);
    for (const [status, asking] of [["idle", ["a"]], ["running", []]] as const) {
      expect(lines(show({ threads: [{ ...own, status }], notes, asking: new Set(asking) }).held)[0]).toMatch(/^#1 checks running · not ready: needs your decision, /);
    }
  });

  it("lists one that agents only held back", () => {
    const notes = new Map([1, 2, 3].map((n) => [`acme/web#${n}`, note("untested")]));
    const row = [1, 2, 3].map((n) => `#${n} not ready: untested`).join(", ");
    const view = (asking: string[]) => show({ threads: [thread("a", { links: links({}) })], notes, asking: new Set(asking) });
    expect([lines(view(["a"]).held), view(["a"]).stuck]).toEqual([[row], []]);
    expect([view([]).held, lines(view([]).stuck)]).toEqual([[], [row]]);
  });

  it("lists one no agent has marked yet in merge order while it only waits, and leaves the rest to its thread's row", () => {
    const own = thread("a", { links: links({ checks: "pending" }).reverse() });
    const view = (extra: Partial<Thread> = {}, asking: string[] = []) => show({ threads: [{ ...own, ...extra }], notes: new Map(), asking: new Set(asking) });
    const row = "#1 checks running, #2 not marked ready, #3 not marked ready";
    const asked = view({}, ["a"]);
    expect([lines(asked.held), asked.ready, asked.stuck, asked.progress]).toEqual([[row], [], [], []]);
    const green = view({ links: links({}) }, ["a"]);
    expect(lines(green.held)).toEqual([row.replace("checks running", "not marked ready")]);
    const working = view({ status: "running" });
    expect([working.held, working.progress]).toMatchObject([[], [{ text: expect.stringContaining("#1 checks running") }]]);
    // Finished work is still there to read once, and then stuck.
    const finished = view({ links: links({}), attentionAt: 5 });
    expect([finished.held, ids(finished.ready)]).toEqual([[], ["report:a:0"]]);
  });

  it("says who is on it", () => {
    const own = thread("a", { links: links({ checks: "failing" }) });
    expect(show({ threads: [{ ...own, status: "running" }] }).held[0].prs[0].doing).toBe("is working");
    const threads = [own, thread("lead", { status: "running" })];
    const live = known(threads, { a: ["lead"] });
    live.open.a.attendedBy = [{ id: "lead", activityAt: threads[1].activityAt }] as never;
    expect(show({ threads, live }).held[0]?.prs[0].doing).toBe("is coordinated by Title lead");
  });

  it("isn't also reported in Ready while its thread's reply is unread", () => {
    const pending = links({ checks: "pending" }).map((l) => ({ ...l, pr: { ...l.pr!, checks: "pending" as const } }));
    const some = new Map([["acme/web#1", note()]]);
    const own = show({ threads: [thread("a", { links: pending, attentionAt: 5 })], notes: some });
    expect([own.ready, own.held[0].prs[0].report?.unread]).toEqual([[], true]);
    // Another thread's reply can't be on it, so that has a row without the PRs.
    const both = show({ threads: [thread("a", { links: pending.slice(0, 1) }), thread("b", { links: pending.slice(1), attentionAt: 5 }), thread("c", { links: [pending[1]], attentionAt: 5, updatedAt: -1 })], notes: some });
    expect(both.held).toHaveLength(1);
    expect(both.ready.every((i) => i.kind === "report" && i.prs === "")).toBe(true);
  });

  it("isn't also reported in Ready once it's stuck", () => {
    // A hold and a PR no agent marked, both green.
    const own = thread("a", { links: links({}).slice(0, 2), attentionAt: 5 });
    const { ready, stuck } = show({ threads: [own], notes: new Map([["acme/web#1", note("needs your decision")]]) });
    expect([ready, lines(stuck)]).toEqual([[], ["#1 not ready: needs your decision, #2 not marked ready"]]);
    expect(stuck).toMatchObject([{ prs: [{ report: { unread: true } }, {}] }]);
    // One the stack gained after Ship was sent, on the same thread or another.
    const two = links({});
    for (const threads of [[thread("a", { links: two, attentionAt: 5 })], [thread("a", { links: two.slice(0, 2) }), thread("b", { links: two.slice(2), attentionAt: 5 })]]) {
      const page = show({ threads, notes: new Map([["acme/web#1", note()], ["acme/web#2", note()]]),
        actions: [{ threadId: "a", ship: true, status: "queued", reviews: [1, 2].map((n) => ({ ref: `acme/web#${n}`, revision: "v" })) }] });
      expect([page.ready, lines(page.stuck)]).toEqual([[], ["#3 not marked ready · not in your Ship request"]]);
      expect(page.stuck).toMatchObject([{ prs: [{ report: { unread: true } }] }]);
    }
  });

  it("has one row once its thread stopped, with another stuck PR's report on the stack's", () => {
    const own = thread("a", { links: [...links({}).slice(0, 2), link("acme/web#9", { pr: pr({ checks: "failing" }) })], attentionAt: 5 });
    const held = new Map([["acme/web#1", note("untested")], ["acme/web#2", note("untested")]]);
    const { stuck, ready, progress } = show({ threads: [own], notes: held });
    expect([ready, progress]).toEqual([[], []]);
    expect(stuck).toMatchObject([{ prs: [{ report: { unread: true, prs: expect.stringContaining("#9 checks failed") } }, {}] }]);
    // A stack that waits, beside one that's stuck.
    const both = thread("a", { status: "error", links: [...links({ checks: "pending" }).slice(0, 2), link("acme/web#8"), link("acme/web#9", { pr: pr({ below: 8 }) })] });
    const page = show({ threads: [both], notes: new Map([["acme/web#1", note()], ["acme/web#2", note()], ["acme/web#8", note("untested")], ["acme/web#9", note()]]) });
    expect([page.held.length, page.stuck.length]).toEqual([1, 1]);
  });

  it("isn't stuck, or listed twice, where two threads have the same PR", () => {
    // Its coordinator wrote the note and works on it, whatever it's on top of.
    const top = link("acme/web#2", { pr: pr({ below: 1 }) });
    const threads = [thread("lead", { status: "running", links: [top] }), thread("worker", { parentId: "lead", links: [top] })];
    const page = show({ threads, notes: new Map([["acme/web#2", { ...note(), threadId: "lead" }]]) });
    expect([page.stuck, page.progress.length]).toEqual([[], 1]);
    // One left out of a request, with two unread replies.
    const red = link("acme/web#2", { pr: pr({ below: 1, checks: "failing" }) });
    const both = show({ threads: [thread("a", { links: [link("acme/web#1"), red], attentionAt: 5 }), thread("b", { links: [red], attentionAt: 5 })], notes: new Map([["acme/web#1", note()]]),
      actions: [{ threadId: "a", ship: true, status: "unconfirmed", reviews: [{ ref: "acme/web#1", revision: "v" }] }] });
    expect(JSON.stringify(lines(both.stuck)).match(/#2/g)).toHaveLength(1);
  });

  it("isn't stuck while someone is on any of it", () => {
    const [bottom, top] = links({});
    const notes = new Map([["acme/web#1", note("fixing review")], ["acme/web#2", note("waiting for #1")]]);
    const view = (extra: Partial<Thread>, more: Parameters<typeof show>[0] = {}) => show({ threads: [thread("a", { links: [bottom], ...extra }), thread("b", { links: [top] })], notes, ...more });
    const row = "#1 not ready: fixing review, #2 not ready: waiting for #1";
    const running = view({ status: "running" });
    expect([lines(running.held), running.stuck, running.progress.map((p) => p.text)]).toEqual([[row], [], ["Working · #1"]]);
    expect(running.held[0].prs.map((p) => p.doing)).toEqual(["is working", undefined]);
    const saved = view({}, { asking: new Set(["a"]) });
    expect([lines(saved.held), saved.stuck, saved.held[0].prs[0].doing]).toEqual([[row], [], "has a question"]);
    const permission = view({ status: "awaiting-approval" }, { approvals: [permit("p", "a", 1)] });
    expect([lines(permission.held), permission.stuck, permission.held[0].prs[0].doing]).toEqual([[row], [], "is waiting for you"]);
    const stopped = view({ status: "awaiting-approval" }, { approvals: [ask("q", "a", 1)] });
    expect([lines(stopped.held), stopped.stuck, stopped.held[0].prs[0].doing]).toEqual([[row], [], "has a question"]);
    expect([view({}).held, lines(view({}).stuck)]).toEqual([[], [row]]);
  });

  it("leaves a coordinated worker's reply to its coordinator", () => {
    const unread = (status: Thread["status"], notes?: DashboardInput["notes"]) => {
      const threads = [thread("a", { links: links({ checks: notes ? "passing" : "pending" }), attentionAt: 5 }), thread("lead", { status })];
      const live = known(threads, { a: ["lead"] });
      live.open.a.attendedBy = [{ id: "lead", activityAt: threads[1].activityAt }] as never;
      const { held, stuck } = show({ threads, live, ...(notes && { notes }) });
      return ([...held, ...stuck] as ReviewGroup[])[0].prs[0].report?.unread;
    };
    // An idle one doesn't see to it.
    expect([unread("running"), unread("idle"), unread("idle", new Map([["acme/web#1", note("untested")]]))]).toEqual([false, true, true]);
  });

  it("carries its thread's unread reply", () => {
    const { held, ready, progress } = show({ threads: [thread("a", { links: links({ checks: "pending" }), attentionAt: 5 })] });
    expect([ready, progress]).toEqual([[], []]);
    expect(held[0].prs.map((p) => p.report?.unread)).toEqual([true, undefined, undefined]);
    // Also once it's stuck on what an agent says is missing.
    const { stuck } = show({ threads: [thread("a", { links: links({}), attentionAt: 5 })], notes: new Map([["acme/web#1", note("untested")], ["acme/web#2", note()], ["acme/web#3", note()]]) });
    expect(stuck).toMatchObject([{ prs: [{ report: { unread: true } }, {}, {}] }]);
  });

  it("moves to Ready as a whole once the bottom one's checks pass", () => {
    const { ready, held } = show({ threads: [thread("a", { links: links({}) })] });
    expect([ids(ready), held]).toEqual([["pr:acme/web#1", "pr:acme/web#2", "pr:acme/web#3"], []]);
  });
});

it("keeps what's left of an open stack open once its bottom PR merged", () => {
  const stack = (id: string, ...prs: number[]) => ({ id, thread: thread("a"), prs: prs.map((n) => ({ id: `pr:acme/web#${n}` })) }) as unknown as ReviewGroup;
  const opened = stack("stack:1", 1, 2, 3);
  expect(stillOpen([stack("stack:9", 9), stack("stack:2", 2, 3)], opened)).toBe("stack:2");
  expect(stillOpen([stack("stack:3", 3)], opened)).toBe("pr:acme/web#3");
  expect(stillOpen([stack("stack:9", 9)], opened)).toBeUndefined();
});

it("knows an idle PR that goes nowhere by itself from one that waits for checks or a lower PR, or is being worked on", () => {
  /** Whether it's listed in Stuck rather than In progress; one of them it must be. */
  const isStuck = (extra: Partial<PrStatus>, status: Thread["status"] = "idle", unmarked = false) => {
    const { stuck, progress } = show({ threads: [thread("a", { status, links: [link("acme/web#1", { pr: pr(extra) })] })], ...(unmarked && { notes: new Map() }) });
    expect(stuck.length + progress.length, JSON.stringify(extra)).toBe(1);
    return stuck.length === 1;
  };
  for (const blocker of [{ checks: "failing" }, { conflicts: true }, { unresolved: 1 }, { review: "changes-requested" }] as const)
    expect([isStuck(blocker), isStuck(blocker, "running")], JSON.stringify(blocker)).toEqual([true, false]);
  expect(isStuck({}, "idle", true)).toBe(true);
  for (const waiting of [{ checks: "pending" }, { conflicts: null }, { running: 1 }] as const) expect(isStuck(waiting)).toBe(false);
  // Nobody here works on what it's on top of, unless that's the page's own second PR.
  expect(isStuck({ below: 2 })).toBe(true);
  const { stuck, progress, held } = show({ threads: [thread("a", { links: [link("acme/web#1", { pr: pr({ below: 2 }) })] }), thread("b", { links: [link("acme/web#2", { pr: pr({ checks: "pending" }) })] })] });
  expect([stuck, progress, lines(held)]).toEqual([[], [], ["#2 checks running, #1 waiting for #2 below it to be ready"]]);
});

it("resolves a linked worker’s decision before deriving unread reports, stale blockers and stack status", () => {
  const ref = "acme/web#7";
  const threads = [thread("lead", { attentionAt: 1, links: [link(ref)] })];
  const elsewhere = new Map([[ref, true]]);
  for (const notes of [new Map(), new Map([[ref, note("Old blocker")]])]) {
    expect(show({ threads, notes, elsewhere })).toMatchObject({ ready: [], progress: [] });
  }
  threads.push(thread("top", { links: [link("acme/web#8", { pr: pr({ below: 7 }) })] }));
  expect(ids(show({ threads, elsewhere }).ready)).toEqual(["pr:acme/web#8"]);
  elsewhere.set(ref, false);
  expect(show({ threads, elsewhere }).ready).toEqual([]);
});

it("keeps a mark on its own worker when another thread links the PR", () => {
  const ref = "acme/web#1";
  const owner = thread("owner", { links: [link(ref)] });
  const other = thread("other", { links: [link(ref)], activityAt: 99 });
  const notes = new Map([[ref, { ...note(), threadId: owner.id }]]);
  const ready = (extra: Partial<Thread>) => show({ threads: [{ ...owner, ...extra }, other], notes }).ready;
  expect(ready({})).toMatchObject([{ thread: { id: owner.id } }]);
  expect(ready({ snoozedUntil: 100 })).toEqual([]);
  expect(ready({ settledAt: 1 })).toEqual([]);
  expect(ready({ links: [] })).toEqual([]);
  expect(show({ threads: [other], notes: new Map([[ref, { ...note(), threadId: null }]]) }).ready).toEqual([]);
});

describe("submitted dashboard actions", () => {
  const links = [link("acme/web#1", { title: "Bottom" }), link("acme/web#2", { title: "Top", pr: pr({ below: 1 }) })];
  const reviews = links.map(l => ({ ref: l.ref, revision: "v" }));
  const action = { threadId: "a", reviews, ship: true, status: "sent" as const };
  const threads = [thread("a", { links: [links[0]] }), thread("b", { links: [links[1]] })];

  it("moves the whole stack immediately, keeps unrelated PRs and never hides approvals", () => {
    const worker = { ...threads[0], links: [links[0], link("acme/web#3")] };
    const view = (status: Thread["status"], approvals: ApprovalRequest[] = []) => show({
      threads: [{ ...worker, status }, threads[1]], approvals, actions: [action, { ...action, status: status === "idle" ? "sending" : "sent" }],
    });
    const sending = view("idle");
    expect(ids(sending.ready)).toEqual(["pr:acme/web#3"]);
    expect(sending.reviews).toHaveLength(1);
    expect(sending.progress.map(p => p.text)).toEqual(["Sending… · Ship request · #1, #2"]);
    const approval = view("awaiting-approval", [permit("p", "a", 1)]);
    expect(ids(approval.waiting)).toEqual(["permission:a"]);
    expect(approval.progress.map(p => p.text)).toEqual(["Waiting for approval · Ship request · #1, #2"]);
    expect(view("running").progress).toHaveLength(1);
    expect(show({ threads, actions: [] }).reviews[0].prs).toHaveLength(2);
  });

  it("keeps a PR the stack gained since on the page, outside the request and without a way to ship it", () => {
    const added = (extra: Partial<PrStatus>) => thread("c", { links: [link("acme/web#3", { pr: pr({ below: 2, ...extra }) })] });
    const view = (extra: Partial<PrStatus>, status: DashboardAction["status"] = "queued", ...more: DashboardAction[]) => show({ threads: [...threads, added(extra)], actions: [{ ...action, status }, ...more] });
    const page = view({});
    expect([page.ready, page.reviews, lines(page.held)]).toEqual([[], [], ["#3 marked ready, but not in your Ship request"]]);
    expect(page.progress.map(p => p.text)).toEqual(["Queued · Ship request · #1, #2"]);
    expect(lines(view({ checks: "pending" }).held)).toEqual(["#3 checks running · not in your Ship request"]);
    expect(lines(view({ checks: "failing" }).stuck)).toEqual(["#3 checks failed · not in your Ship request"]);
    for (const status of ["paused", "unconfirmed", "failed"] as const) {
      const { stuck, held, reviews } = view({}, status);
      expect([lines(stuck), lines(held), reviews], status).toEqual([["Stopped #1, #2".replace("Stopped", status === "failed" ? "Failed" : "Stopped")], ["#3 marked ready, but not in your Ship request"], []]);
    }
    // The thread that has the request isn't on this one, even if it owns it.
    const own = show({ threads: [thread("a", { status: "running", links: [...links, ...added({ checks: "failing" }).links] })], actions: [action] });
    expect(own.held.map((g) => [g.rest, g.prs.map((p) => p.doing)])).toEqual([[true, ["is busy with your request"]]]);
    // Unless it stopped to ask.
    const asks = show({ threads: [thread("a", { links: [...links, ...added({ checks: "pending" }).links] })], actions: [action], asking: new Set(["a"]) });
    expect(asks.held[0].prs[0].doing).toBe("has a question");
    // A request that failed or was stopped has the only row that says so.
    for (const status of ["failed", "stopped"] as const) {
      const t = thread("a", { status: status === "failed" ? "error" : "idle", links: [...links, ...added({ checks: "pending" }).links] });
      const over = show({ threads: [t], live: known([t], {}, status === "stopped" ? ["a"] : []), actions: [{ ...action, status }] });
      expect([ids(over.stuck), lines(over.held), over.progress], status).toEqual([["action:acme/web#1"], ["#3 checks running · not in your Ship request"], []]);
    }
    // Nor can several be shipped as a smaller stack.
    const two = show({ threads: [...threads, thread("c", { links: [...added({}).links, link("acme/web#4", { pr: pr({ below: 3 }) })] })], actions: [action] });
    expect([two.reviews, lines(two.held)]).toEqual([[], ["#3 marked ready, but not in your Ship request, #4 marked ready, but not in your Ship request"]]);
    const titled = show({ threads: [...threads, added({ checks: "pending" })], actions: [action],
      notes: new Map([["acme/web#1", { body: { kind: "ready", notReady: null, stack: { title: "CSV import", at: 1 } } } as ReadyNote], ["acme/web#2", note()],
        // Each PR keeps the title it was marked with.
        ["acme/web#3", { body: { kind: "ready", notReady: null, stack: { title: "Old", at: 0 } } } as ReadyNote]]) });
    expect(titled.held[0].title).toBe("CSV import");
    // A reply about it is a request of its own.
    const reply = view({}, "queued", { threadId: "c", reviews: [{ ref: "acme/web#3", revision: "v" }], ship: false, status: "queued" });
    expect([reply.held, reply.progress.map(p => p.text)]).toEqual([[], ["Queued · #3", "Queued · Ship request · #1, #2"]]);
    // The whole stack is one review again after that.
    expect(show({ threads: [...threads, added({})], actions: [] }).reviews[0].prs).toHaveLength(3);
  });

  it("keeps a PR of an older Ship apart from those in no request when a newer reply takes its bottom one", () => {
    const three = thread("c", { links: [link("acme/web#3", { pr: pr({ below: 2 }) })] });
    const { progress, held } = show({ threads: [...threads, three], actions: [{ ...action, status: "queued" }, { ...action, ship: false, status: "queued", reviews: [reviews[0]] }] });
    expect(progress.map((p) => p.prs).sort()).toEqual(["#1", "#2"]);
    expect(lines(held)).toEqual(["#3 marked ready, but not in your Ship request"]);
  });

  it("says when Ship was asked for and only what's known of it since", () => {
    const at = Date.now() - 12 * 60_000;
    const view = (status: DashboardAction["status"], more: Partial<DashboardAction> = {}, thread = threads[0]) =>
      show({ threads: [thread, threads[1]], actions: [{ ...action, at, status, ...more }] });
    expect(view("queued").progress).toMatchObject([{ text: "Queued · Ship requested 12m ago · #1, #2" }]);
    // The thread has it. Nimis can't tell that it's merging.
    expect(view("sent", {}, { ...threads[0], status: "running" }).progress).toMatchObject([{ text: "Delivered to the agent · Ship requested 12m ago · #1, #2" }]);
    expect(view("sent", { ship: false }).progress).toMatchObject([{ text: "Working · #1, #2" }]);
    expect(view("paused").stuck).toMatchObject([{ actionProblem: "Ship requested 12m ago · Queue paused. Check the messages in the thread before you resume." }]);
    expect(view("unconfirmed").stuck).toMatchObject([{ actionProblem: expect.stringMatching(/^Ship requested 12m ago · Merge unconfirmed/) }]);
    // A correction keeps the time of the request it's about.
    const both = show({ threads, actions: [{ ...action, at, status: "queued" }, { ...action, at: Date.now(), ship: false, status: "queued" }] });
    expect(both.progress).toMatchObject([{ text: "Queued · Ship requested 12m ago · Follow-up queued · #1, #2" }]);
  });

  it("follows the receiving thread through a worker change and partial merge, then disappears", () => {
    const receiver = thread("a", { status: "running" });
    const next = thread("next", { links: [links[0]] });
    const view = (state: string) => show({ threads: [receiver, next, thread("b", { links: [{ ...links[1], state } as ThreadLink] })], actions: [action] });
    expect(view("open").progress).toMatchObject([{ thread: { id: "a" }, prs: "#1, #2" }]);
    next.links[0] = { ...links[0], state: "merged" };
    const partial = view("open");
    expect(partial.ready).toEqual([]);
    expect(partial.progress).toMatchObject([{ thread: { id: "a" }, prTitle: "Top", prs: "#2" }]);
    expect(view("merged").progress.map(p => p.prs)).toEqual([""]);
  });

  it.each(["failed", "paused", "stopped", "unconfirmed", "unknown"] as const)("shows one recoverable Stuck row when %s", status => {
    const a = status === "failed" ? { ...threads[0], status: "error" as const, attentionAt: 1, error: "Overloaded" } : threads[0];
    const page = show({ threads: [a, threads[1]], actions: [{ ...action, status }] });
    expect([page.waiting, page.ready, page.progress]).toEqual([[], [], []]);
    expect(page.stuck).toMatchObject([{ prs: "#1, #2", actionProblem: expect.stringMatching(/thread/) }]);
  });

  it("restores just the unconfirmed Ship in Stuck when the same worker returns", () => {
    const receipt = { ...action, reviews: [reviews[0]], status: "unconfirmed" as const };
    const view = (worker: Thread) => show({ threads: [worker], actions: [receipt] });
    const worker = threads[0];
    expect(view({ ...worker, links: [] }).stuck).toEqual([]);
    expect(view({ ...worker, links: [{ ...links[0], role: "reviewing" }] }).stuck).toEqual([]);
    expect(view({ ...worker, settledAt: 100 }).stuck).toEqual([]);
    const restored = view(worker);
    expect([restored.ready, restored.progress, restored.waiting]).toEqual([[], [], []]);
    expect(restored.stuck).toMatchObject([{ prs: "#1", actionProblem: expect.stringContaining("Merge unconfirmed") }]);
  });

  it("keeps an unconfirmed Ship and an unrelated failure in Stuck during a coordinator turn", () => {
    const lead = thread("lead", { status: "running" });
    const failed = thread("failed", { status: "error" });
    const workers = [lead, threads[0], failed];
    const live = known(workers, { a: ["lead"], failed: ["lead"] });
    const receipt = { ...action, reviews: [reviews[0]], status: "unconfirmed" as const };
    const view = show({ threads: workers, live, actions: [receipt] });
    expect(view.stuck).toMatchObject([{ prs: "#1", actionProblem: expect.stringContaining("Merge unconfirmed") }, { failed: true }]);
    expect(view.progress.map(p => p.thread.id)).toEqual(["lead"]);
    expect(view.ready).toEqual([]);
  });

  it("holds the visible copy of a review whose Ship worker is snoozed", () => {
    const asleep = { ...threads[0], snoozedUntil: 100 };
    const other = thread("next", { links: [links[0]] });
    const view = show({ threads: [asleep, other], notes: new Map([[links[0].ref, { ...note(), threadId: asleep.id }]]),
      actions: [{ ...action, status: "queued" }] });
    expect(view.ready).toEqual([]);
    expect(view.stuck).toMatchObject([{ thread: { id: "a" }, prs: "#1", actionProblem: expect.stringContaining("snoozed") }]);
  });

  it.each(["queued", "paused"] as const)("shows a %s correction alongside the active Ship request", status => {
    const view = show({ threads: [{ ...threads[0], status: "running" }, threads[1]], actions: [action, { ...action, ship: false, status }] });
    expect(view.ready).toEqual([]);
    expect(view.progress).toMatchObject([{ text: expect.stringContaining("Delivered to the agent · Ship request · Follow-up " + status) }]);
  });

  it("keeps both queued instructions visible and refreshes the next Ship preview after an edit", () => {
    const queued = { ...action, status: "queued" as const };
    const view = show({ threads, actions: [queued, { ...queued, ship: false }] });
    expect(view.progress).toMatchObject([{ text: expect.stringContaining("Queued · Ship request · Follow-up queued") }]);
    const edits = { "acme/web#1": "correction", "acme/web#2": "correction" };
    expect(show({ threads, edits }).reviews[0].prs.map(p => p.kind === "pr" && p.afterEdit)).toEqual(["correction", "correction"]);
  });

  it("keeps separate running work when a queued review is paused", () => {
    const view = show({ threads: [{ ...threads[0], status: "running" }, threads[1]], actions: [{ ...action, status: "paused" }] });
    expect(view.stuck).toMatchObject([{ prs: "#1, #2" }]);
    expect(view.progress).toMatchObject([{ working: true, prs: "" }]);
  });

  it("does not revive a merged PR through a second worker with an older open copy", () => {
    const merged = thread("c", { links: [{ ...links[0], state: "merged" }] });
    const view = show({ threads: [threads[0], merged], actions: [{ ...action, status: "unconfirmed" }],
      live: { ...known([threads[0], merged]), merged: { "acme/web#1": 123 } } });
    expect(view.done).toHaveLength(1);
    expect([view.stuck, view.progress, view.ready]).toEqual([[], [], []]);
  });

  it("keeps a stale copy out after the only merged link was removed", () => {
    const view = show({ threads: [threads[0]], actions: [action], stale: [reviews[0].ref] });
    expect([view.stuck, view.progress, view.ready, view.reviews]).toEqual([[], [], [], []]);
  });

  it("keeps a stale conflict out of the badge and dashboard across a role change without hiding approvals", () => {
    const conflict = { ...links[0], conflictGivenUp: true as const, pr: pr({ conflicts: true }) };
    const input = { threads: [{ ...threads[0], attentionAt: 1, links: [conflict] }], approvals: [permit("p", "a", 1)] };
    expect(needsYou(input).map(w => w.kind)).toContain("conflict");
    const stale = [reviews[0].ref];
    for (const role of ["reviewing", "implementing"] as const) {
      const updated = { ...input, threads: [{ ...input.threads[0], links: [{ ...conflict, role }] }], stale };
      expect(ids(needsYou(updated))).toEqual(["permission:a"]);
      expect(ids(show(updated).waiting)).toEqual(["permission:a"]);
    }
  });

  it("keeps a later running turn and its failure visible alongside an unconfirmed merge", () => {
    const view = (status: Thread["status"]) => show({ threads: [{ ...threads[0], status, attentionAt: 1 }, threads[1]],
      actions: [{ ...action, status: "unconfirmed" }] });
    expect(view("running").progress).toMatchObject([{ working: true }]);
    expect(ids(view("error").waiting)).toEqual(["failed:a"]);
    expect(view("error").stuck).toMatchObject([{ actionProblem: expect.stringContaining("unconfirmed") }]);
  });

  it("covers the upper worker's conflict without hiding permission requests", () => {
    const conflict = { ...links[1], conflictGivenUp: true as const, pr: pr({ conflicts: true, below: 1 }) };
    const upper = { ...threads[1], attentionAt: 1, links: [conflict] };
    const approvals = [permit("p", "a", 1)];
    const view = show({ threads: [threads[0], upper], approvals, actions: [action] });
    expect(ids(view.waiting)).toEqual(["permission:a"]);
    expect(view.progress).toHaveLength(1);
    const retry = { ...action, threadId: "b", reviews: [reviews[1]], ship: false, status: "sending" as const };
    for (const status of ["idle", "running"] as const) {
      const page = show({ threads: [threads[0], { ...upper, status }], actions: [retry] });
      expect(page.waiting).toEqual([]);
      expect(page.progress).toMatchObject([{ prs: "#2" }]);
      expect(page.reviews).toEqual([]);
      expect(page.ready).toEqual([]);
    }
  });

  it("keeps an unmarked PR with its submitted report and leaves a separate review intact", () => {
    const links = [link("acme/web#1", { state: "draft" }), link("acme/web#3")];
    for (const status of ["sending", "sent", "paused", "failed"] as const) {
      const a = thread("a", { links, attentionAt: 1, status: status === "sent" ? "running" : status === "failed" ? "error" : "idle" });
      const page = show({ threads: [a], actions: [{ ...action, reviews: [], ship: false, status }], notes: new Map([["acme/web#3", note()]]) });
      expect(ids(page.ready)).toEqual(["pr:acme/web#3"]);
      expect(page.waiting).toEqual([]);
      expect([...page.progress, ...page.stuck]).toMatchObject([{ prs: "#1" }]);
    }
  });

  it("keeps a whole unmarked stack with its submitted report", () => {
    const links = [link("acme/web#1"), link("acme/web#2", { pr: pr({ below: 1 }) })];
    for (const checks of ["passing", "pending"] as const) for (const status of ["sending", "queued", "sent", "paused", "failed", "stopped"] as const) {
      const a = thread("a", { links: [{ ...links[0], pr: pr({ checks }) }, links[1]], attentionAt: 1, status: status === "sent" ? "running" : status === "failed" ? "error" : "idle" });
      const page = show({ threads: [a], actions: [{ ...action, reviews: [], ship: false, status }], notes: new Map() });
      expect([page.ready, page.held, page.waiting], status).toEqual([[], [], []]);
      expect([...page.progress, ...page.stuck], status).toMatchObject([{ prs: "#1, #2" }]);
    }
    // A reply about one thread's report asks nothing about another's PR.
    const page = show({ threads: [thread("a", { links: [links[0]] }), thread("b", { links: [links[1]] })], actions: [{ ...action, reviews: [], ship: false, status: "queued" }], notes: new Map() });
    expect(JSON.stringify(page)).not.toContain("not in your");
  });

  it("keeps an independent turn visible while a suggestion reply waits for the queue", () => {
    const view = (status: Thread["status"]) => show({ threads: [thread("a", { status, attentionAt: 1 })],
      actions: [{ ...action, reviews: [], ship: false, item: "idea", status: "paused" }] });
    expect(view("running").progress).toMatchObject([{ working: true }]);
    expect(view("idle").ready).toMatchObject([{ kind: "report", unread: true }]);
    expect(view("idle").stuck).toMatchObject([{ actionProblem: expect.stringContaining("paused") }]);
  });

  it("replaces a report or result with its queued work, once", () => {
    const a = thread("a", { attentionAt: 1 });
    const view = (item?: string) => show({ threads: [a], actions: [{ ...action, reviews: [], ship: false, status: "queued", item }], itemTitles: new Map([["result", "Export options"]]) });
    expect(view().ready).toEqual([]);
    expect(view().progress).toMatchObject([{ text: "Queued", unread: false }]);
    expect(view("result").progress).toMatchObject([{ prTitle: "Export options" }]);
  });
});

import { describe, expect, it } from "vitest";
import type { DashboardLive } from "@shared/dashboardPage";
import type { ApprovalRequest, PrStatus, Project, TaskCounts, Thread, ThreadLink } from "@shared/types";
import { arrange, byProject, dashboard, type DashboardInput, keepAbove, needsYou, permissionText, prBlocker, projectSummary } from "./model";
import type { ReadyNote } from "./notes";
import { prIdentity } from "@shared/workDecision";

const project = (id: string, extra: Partial<Project> = {}) => ({ id, name: id, path: `/tmp/${id}`, githubRepo: `acme/${id}`, ...extra }) as Project;
const pr = (extra: Partial<PrStatus> = {}) => ({ checks: "passing", review: null, unresolved: 0, conflicts: false, ...extra }) as PrStatus;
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
    expect([ids(ready), progress]).toEqual([["report:as"], []]);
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

  it("waits until the thread has stopped, its background work too", () => {
    const threads = [thread("a", { links: [link("acme/web#1")] })];
    expect(ids(show({ threads }).ready)).toEqual(["pr:acme/web#1"]);
    expect(show({ threads }).progress).toEqual([]);
    const busy = show({ threads, tasks: { a: agent } });
    expect(busy.ready).toEqual([]);
    expect(busy.progress[0].text).toContain("#1 ready once the thread stops");
    expect(show({ threads: [{ ...threads[0], status: "running" }] }).ready).toEqual([]);
    const asking = show({ threads: [{ ...threads[0], status: "awaiting-approval" }], approvals: [permit("p", "a", 1)] });
    expect([asking.ready, ids(asking.waiting)]).toEqual([[], ["permission:a"]]);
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
    // Two workers on one PR must both have stopped.
    expect(show({ threads: [{ ...lead, status: "running" }, passing] }).ready).toEqual([]);
    // It only coordinates, whether or not it hears of this turn.
    const live = known([lead, passing], { worker: ["lead"] });
    live.open.worker.heardBy = [];
    expect(show({ threads: [{ ...lead, status: "running" }, passing], live }).ready.map((r) => r.thread.id)).toEqual(["worker"]);
    // Two that watch each other both work on it.
    const mutual = known([lead, passing], { worker: ["lead"], lead: ["worker"] });
    expect(show({ threads: [{ ...lead, status: "running" }, passing], live: mutual }).ready).toEqual([]);
    expect(show({ threads: [lead, passing], live: mutual }).ready).toHaveLength(1);
  });

  it("counts a snoozed thread that's still working on it, without listing one of its own", () => {
    const snoozed = thread("b", { status: "running", snoozedUntil: 9e15, links: [link("acme/web#1")] });
    const { ready, progress } = show({ threads: [thread("a", { links: [link("acme/web#1")] }), snoozed] });
    expect(ready).toEqual([]);
    expect(progress.map((p) => [p.thread.id, p.text])).toEqual([["a", "Stopped · #1 waiting for Title b, which is snoozed"]]);
    expect(show({ threads: [{ ...snoozed, status: "idle" }] }).ready).toEqual([]);
  });

  it("doesn't wait for a settled or withheld thread on the same PR", () => {
    const own = () => link("acme/web#1");
    for (const other of [{ settledAt: 1, status: "error" }, { privacy: "private", status: "running" }] as Partial<Thread>[]) {
      const { ready, progress } = show({ threads: [thread("a", { links: [own()] }), thread("b", { links: [own()], ...other })] });
      expect([ready.map((r) => r.thread.id), progress], JSON.stringify(other)).toEqual([["a"], []]);
    }
  });

  it("waits for the PR's own thread, though it started a helper on it", () => {
    const own = link("acme/web#1", { pr: pr({ target: { branch: "tidy", base: "main", repo: "acme/web", baseHead: "" } }) });
    const author = thread("author", { status: "running", branch: "tidy", links: [own] });
    const helper = thread("helper", { parentId: "author", links: [own] });
    expect(show({ threads: [author, helper] }).ready).toEqual([]);
    expect(ids(show({ threads: [{ ...author, status: "idle" }, helper] }).ready)).toEqual(["pr:acme/web#1"]);
  });

  it("doesn't wait for a parent that only started the thread doing the work", () => {
    const own = () => link("acme/web#1");
    const { ready } = show({ threads: [thread("parent", { status: "running", links: [own()] }), thread("child", { parentId: "parent", links: [own()] })] });
    expect(ready.map((r) => r.thread.id)).toEqual(["child"]);
  });

  it("keeps a failed thread's PR out, and says so", () => {
    const { ready, progress } = show({ threads: [thread("a", { status: "error", links: [link("acme/web#1")] })] });
    expect(ready).toEqual([]);
    expect(progress[0].text).toBe("Failed · #1 its thread failed");
  });

  it("keeps a PR out when its thread's work was cut off", () => {
    const { ready, progress } = show({ threads: [thread("a", { links: [link("acme/web#1")] })], live: known([thread("a")], {}, ["a"]) });
    expect([ready, progress[0].text]).toEqual([[], "Stopped · #1 its thread was stopped"]);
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

  it("puts PRs that hold up others first, then the oldest", () => {
    const on = (branch: string, base: string) => pr({ target: { branch, base, repo: "acme/web", baseHead: null } } as unknown as Partial<PrStatus>);
    const threads = [
      thread("old", { links: [link("acme/web#1", { createdAt: 1 })] }),
      thread("top", { links: [link("acme/web#3", { createdAt: 2, pr: on("two", "one") })] }),
      thread("base", { links: [link("acme/web#2", { createdAt: 3, pr: on("one", "main") })] }),
    ];
    const { ready } = show({ threads });
    expect(ids(ready)).toEqual(["pr:acme/web#2", "pr:acme/web#1", "pr:acme/web#3"]);
    expect(ready[0]).toMatchObject({ holdsUp: 1 });
    expect(ready[2]).toMatchObject({ basedOn: { ref: "acme/web#2" } });
  });

  it("stacks only PRs in the same repository", () => {
    const on = (repo: string, branch: string, base: string) => pr({ target: { branch, base, repo, baseHead: null } } as unknown as Partial<PrStatus>);
    const { ready } = show({ threads: [thread("a", { links: [link("acme/web#1", { pr: on("acme/web", "one", "main") })] }), thread("b", { links: [link("acme/api#2", { pr: on("acme/api", "two", "one") })] })] });
    expect(ready.map((r) => r.kind === "pr" && [r.holdsUp, r.basedOn])).toEqual([[0, undefined], [0, undefined]]);
  });
});

describe("finished work", () => {
  it("lists unread work with no PR, and keeps the report being read", () => {
    const unread = thread("a", { attentionAt: 5 });
    expect(show({ threads: [unread] }).ready).toMatchObject([{ id: "report:a", unread: true }]);
    const read = thread("a");
    expect(show({ threads: [read], reading: "report:a" }).ready).toMatchObject([{ id: "report:a", unread: false }]);
    expect(show({ threads: [read] }).ready).toEqual([]);
  });

  it("leaves a worker's report to the thread that coordinates it", () => {
    const threads = [thread("lead", { status: "running" }), thread("w", { attentionAt: 5 })];
    const { ready, progress } = show({ threads, live: known(threads, { w: ["lead"] }) });
    expect(ready).toEqual([]);
    expect(progress.find((p) => p.thread.id === "w")?.text).toBe("Finished, coordinated by Title lead");
  });

  it("lists it after all when its coordinator can't report it", () => {
    const w = thread("w", { attentionAt: 5 });
    const live = known([thread("lead"), w], { w: ["lead"] });
    for (const gone of [{ settledAt: 1 }, { snoozedUntil: 9e15 }, { assistantDisabled: true }] as Partial<Thread>[]) {
      expect(ids(show({ threads: [thread("lead", gone), w], live }).ready), JSON.stringify(gone)).toEqual(["report:w"]);
    }
    const both = show({ threads: [thread("a", { attentionAt: 5 }), thread("b", { attentionAt: 6 })], live: known([thread("a"), thread("b")], { a: ["b"], b: ["a"] }) });
    expect(ids(both.ready)).toEqual(["report:a", "report:b"]);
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
    expect([replied.ready, replied.progress]).toEqual([[], []]);
    expect(ids(show({ threads: [assistant], live: known([assistant], {}, ["as"]) }).ready)).toEqual(["report:as"]);
  });

  it("keeps its time and place once it's read", () => {
    const of = (attentionAt: number | null) => show({ threads: [thread("a", { attentionAt, activityAt: 7 })], reading: "report:a" }).ready[0].since;
    expect([of(50), of(null)]).toEqual([7, 7]);
  });

  it("lists nothing until it's known who reports for whom", () => {
    expect(show({ threads: [thread("a", { attentionAt: 5 })], live: null }).ready).toEqual([]);
    const pull = [thread("a", { links: [link("acme/web#1")] })];
    expect(show({ threads: pull, live: null }).ready).toEqual([]);
    // It finished since the last answer, which says how it was then.
    const before = known([thread("a", { status: "running" })]);
    const unknown = [show({ threads: [thread("a", { attentionAt: 5 })], live: before }), show({ threads: [thread("a", { attentionAt: 5 })], live: null })];
    for (const { ready, progress } of unknown) expect([ready, progress.map((p) => [p.text, p.unread])]).toEqual([[], [["Finished", true]]]);
    expect(show({ threads: pull, live: before }).progress[0].text).toBe("Stopped · #1 its thread is being checked");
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
  const green = thread("a", { attentionAt: 5, links: [link("acme/web#1")] });
  const one = (n: ReadyNote) => new Map([["acme/web#1", n]]);

  it("keeps one GitHub shows green in progress until it's marked", () => {
    const none = show({ threads: [green], notes: new Map() });
    expect(none.ready).toEqual([]);
    expect(none.progress).toMatchObject([{ text: "Stopped · #1 not marked ready", unread: true, notes: [] }]);
    // GitHub's own capitals don't matter.
    const done = show({ threads: [{ ...green, links: [link("Acme/Web#1")] }], notes: one(note()) });
    expect(done.ready).toMatchObject([{ id: "pr:acme/web#1", note: note() }]);
    expect(done.progress).toEqual([]);
  });

  it("doesn't list a stacked PR that GitHub calls mergeable into another open one", () => {
    const on = (branch: string, base: string) => ({ target: { branch, base, repo: "acme/web", baseHead: null } }) as unknown as Partial<PrStatus>;
    const base = thread("base", { links: [link("acme/web#1", { pr: pr({ ...on("one", "main"), checks: "failing" }) })] });
    const stacked = thread("top", { links: [link("acme/web#2", { pr: pr({ ...on("two", "one"), conflicts: false }) })] });
    const { ready, progress } = show({ threads: [base, stacked], notes: new Map() });
    expect(ready).toEqual([]);
    expect(progress.map((p) => p.text)).toEqual(["Stopped · #1 checks failed", "Stopped · #2 not marked ready"]);
    // An agent that marks it anyway decides, and its row says what it goes on top of.
    expect(show({ threads: [base, stacked], notes: new Map([["acme/web#2", note()]]) }).ready).toMatchObject([{ id: "pr:acme/web#2", basedOn: { ref: "acme/web#1" } }]);
  });

  it("doesn't promise one is ready once its thread stops unless it's marked", () => {
    const text = (notes: DashboardInput["notes"]) => show({ threads: [{ ...green, status: "running" }], notes }).progress.map((p) => p.text);
    expect(text(new Map())).toEqual(["Working · #1 not marked ready"]);
    expect(text(one(note("a test is missing")))).toEqual(["Working · #1 not ready: a test is missing"]);
    expect(text(one(note()))).toEqual(["Working · #1 ready once the thread stops"]);
  });

  it("keeps an idle assistant's own PR on the page while only the mark is missing", () => {
    const own = (extra: Partial<PrStatus> = {}) => thread("as", { assistant: true, links: [link("acme/web#1", { pr: pr(extra) })] } as unknown as Partial<Thread>);
    const { ready, progress } = show({ threads: [own()], notes: new Map() });
    expect([ready, progress.map((p) => p.text)]).toEqual([[], ["Stopped · #1 not marked ready"]]);
    expect(show({ threads: [own({ checks: "failing" })], notes: new Map() }).progress).toEqual([]);
    expect(show({ threads: [own({ checks: "failing" })], notes: one(note("it's half done")) }).progress).toMatchObject([{ text: "Stopped · #1 checks failed", notes: [note("it's half done")] }]);
    expect(show({ threads: [own()], live: known([own()], {}, ["as"]) }).progress.map((p) => p.text)).toEqual(["Stopped · #1 its thread was stopped"]);
  });

  it("says a thread was cut off, or another still works, rather than that the PR isn't marked", () => {
    const texts = (threads: Thread[], stopped: string[] = []) => show({ threads, notes: new Map(), live: known(threads, {}, stopped) }).progress.map((p) => p.text);
    expect(texts([{ ...green, attentionAt: null }], ["a"])).toEqual(["Stopped · #1 its thread was stopped"]);
    const failed = thread("b", { status: "error", links: green.links });
    expect(texts([{ ...green, activityAt: 9 }, failed])).toContain("Stopped · #1 Title b failed");
    // Nor while another one still works on it, which may be on no other row.
    expect(texts([green, thread("b", { status: "running", snoozedUntil: 9e15, links: green.links })])).toEqual(["Stopped · #1 waiting for Title b, which is snoozed"]);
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

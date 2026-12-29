import { beforeEach, describe, expect, it } from "vitest";
import { describeUsageStop, type PlanUsage, USAGE_REFRESH_NOTES, usageStopFor } from "@shared/types";
import { resetFakeUsage } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { withhold, holdNextTurn, makeBackend, makeProject, waitFor } from "../test/helpers";
import { Backend } from "./backend";
import { nimisMcp } from "./mcp";

const STOPPED = /Nimis stopped Claude Code's threads: Claude Code's weekly limit is at \d+%, and Settings say to stop at \d+%/;

const usage = (windows: [string, number, number | null][], at = Date.now()): PlanUsage => ({
  windows: windows.map(([id, utilization, resetsAt]) => ({ id, utilization, resetsAt, status: "allowed" })),
  at,
});

describe("usageStopFor", () => {
  const now = 1_000_000;
  it("stops at the threshold of any weekly window, and only once it's set", () => {
    const u = usage([
      ["five_hour", 0.99, now + 1000],
      ["seven_day", 0.5, now + 5000],
      ["seven_day_opus", 0.9, now + 9000],
    ]);
    expect(usageStopFor("claude", u, null, now)).toBeNull();
    expect(usageStopFor("claude", null, 90, now)).toBeNull();
    // The 5-hour window doesn't count, however full.
    expect(usageStopFor("claude", u, 95, now)).toBeNull();
    expect(usageStopFor("claude", u, 90, now)).toMatchObject({ percent: 90, window: { id: "seven_day_opus" }, liftsAt: now + 9000 });
    // Lifts when every window past the threshold has reset.
    expect(usageStopFor("claude", u, 50, now)).toMatchObject({ window: { id: "seven_day_opus" }, liftsAt: now + 9000 });
    expect(usageStopFor("claude", u, 50, now + 9000)).toBeNull();
    expect(usageStopFor("claude", u, 50, now + 6000)).toMatchObject({ window: { id: "seven_day_opus" } });
  });

  it("doesn't know when it lifts if a window past the threshold has no reset time, and says only the setting lifts it", () => {
    const stop = usageStopFor("claude", usage([["seven_day", 0.95, null]]), 90, 0)!;
    expect(stop).toMatchObject({ liftsAt: null });
    expect(describeUsageStop(stop)).toMatch(/Its threads can start again when you raise or turn off that setting \(Claude Code didn't say when the limit resets\)\.$/);
    const known = usageStopFor("claude", usage([["seven_day", 0.95, 5000]]), 90, 0)!;
    expect(describeUsageStop(known, "3d 4h", "Studio")).toContain("and Settings on Studio say to stop at");
    expect(describeUsageStop(known, "3d 4h")).toMatch(/Its threads can start again when Claude Code's weekly limit resets in 3d 4h, or when you raise or turn off that setting\.$/);
  });
});

describe("stopping all work at a weekly usage threshold", () => {
  beforeEach(resetFakeUsage); // the fake's weekly limit starts at 15% and rises 1 point a turn, or 30 with "burn"

  it("stops every thread's session when a report crosses it, and refuses new work until it's raised", async () => {
    const t = await makeProject();
    await t.backend.updateSettings({ usageStopPercent: 40 });
    // Held at an approval: working, with no end in sight.
    const held = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const burner = await t.backend.createThread({ projectId: t.project.id, prompt: "burn", workspace: "local", permissionMode: "bypassPermissions" });

    await waitFor(() => t.statusOf(held.id) === "idle" && t.statusOf(burner.id) === "idle", "both threads to stop");
    expect(t.backend.pendingApprovals()).toEqual([]);
    const lastEvent = (id: string) => t.backend.getEvents(id).at(-1)!.event;
    expect(lastEvent(held.id)).toMatchObject({ kind: "error", text: expect.stringMatching(STOPPED) });
    // The held turn never finished: its message is closed, so a restart doesn't resume it.
    expect(lastEvent(held.id)).toMatchObject({ closes: [expect.any(String)] });
    expect(t.results(held.id)).toHaveLength(0);

    // Nothing new starts: not the user's messages or threads, nor an agent's, nor a name.
    expect(() => t.backend.sendMessage(held.id, "go on")).toThrow(STOPPED);
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "new", workspace: "local" })).rejects.toThrow(STOPPED);
    const agent = nimisMcp(t.backend, burner.id);
    const sent = await agent.call("send_message", { threadId: held.id, text: "go on" });
    expect(sent).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/After usage resets, check delivery and retry unsent work.*overrideUsageStop/) }] });
    expect((await agent.call("create_thread", { watch: [], prompt: "new", workspace: "local" })).isError).toBe(true);
    await expect(t.backend.regenerateTitle(held.id)).rejects.toThrow(STOPPED);
    await expect(t.backend.regenerateOpenTitles()).rejects.toThrow(STOPPED);
    expect(t.backend.listThreads()).toHaveLength(2);

    // Raising the threshold lets work start again; the stopped session is resumed.
    await t.backend.updateSettings({ usageStopPercent: 90 });
    t.backend.sendMessage(held.id, "carry on");
    await waitFor(() => t.results(held.id).length === 1 && t.statusOf(held.id) === "idle", "the next turn");
    expect(t.runnerThreads.at(-1)!.sessionId).toBe(t.thread(held.id)!.sessionId);
  });

  for (const path of ["server", "direct"]) it.each(["ordinary", "assistant"] as const)(
    path + " grants exactly one stopped-provider turn per requested %s action", async role => {
      const t = await makeProject();
      await t.backend.updateSettings({ providers: ["claude", "codex"], usageStopPercent: 40 });
      const input = { projectId: t.project.id, workspace: "local" as const, permissionMode: "auto" as const };
      const lead = role === "ordinary"
        ? await t.backend.createThread({ ...input, provider: "codex", prompt: "quiet" })
        : await t.backend.createAssistant({ provider: "codex", permissionMode: "auto" });
      if (role === "assistant") t.backend.sendMessage(lead.id, "quiet");
      await waitFor(() => t.results(lead.id).length === 1, "ready");
      const release = holdNextTurn(t.runners[0]);
      t.backend.sendMessage(lead.id, "quiet request");
      try {
        const burner = await t.backend.createThread({ ...input, prompt: "burn" });
        await waitFor(() => t.statusOf(burner.id) === "idle", "weekly stop");
        const mcp = nimisMcp(t.backend, lead.id);
        const call = (name: "create_thread" | "send_message", args: Record<string, unknown>) => path === "direct"
          ? mcp.call(name, args) : mcp.server().tools.find(tool => tool.name === name)!.run(args);
        const create = { project: t.project.id, provider: "claude", prompt: "one exception", workspace: "local", watch: [] };
        expect(await call("create_thread", create)).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/pass overrideUsageStop\./) }] });
        const once = await call("create_thread", { ...create, overrideUsageStop: true });
        expect(once.content[0]).toMatchObject({ text: expect.stringContaining("overrides the usage stop") });
        const id = JSON.parse((once.content[0] as { text: string }).text).id;
        await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first turn");
        const send = { threadId: id, text: "another", overrideUsageStop: true };
        expect((await call("send_message", { ...send, overrideUsageStop: false })).isError).toBe(true);
        expect((await call("send_message", { ...send, pr: "" })).isError).toBe(true);
        expect(t.results(id)).toHaveLength(1);
        // A fork can't take the override, so its refusal doesn't offer it.
        const fork = await t.backend.createThread({ projectId: t.project.id, prompt: "fork", fork: { threadId: id, seq: 1 } }, lead.id).catch(String);
        expect(fork).toMatch(STOPPED);
        expect(fork).not.toMatch(/overrideUsageStop/);
        t.store.updateThread(id, { permissionMode: "bypassPermissions" });
        expect((await call("send_message", send)).isError).toBe(true);
        t.store.updateThread(id, { permissionMode: "auto" });
        expect((await call("send_message", send)).content[0]).toMatchObject({ text: expect.stringContaining("one-turn") });
        await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "second turn");
        t.store.enqueue({ threadId: id, text: "waiting", attachments: [], id: "pending", createdAt: Date.now() });
        expect(await call("send_message", send)).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Not sent\. The worker's queue has messages\./) }] });
        t.backend.snoozeThread(id, 60);
        expect(await call("send_message", send)).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Not sent\. The worker is snoozed\./) }] });
        expect(t.backend.getQueue(id).items).toHaveLength(1);
        expect(() => t.backend.sendMessage(id, "another")).toThrow(STOPPED);
        expect(t.results(id)).toHaveLength(2);
        expect(t.backend.getSettings().usageStopPercent).toBe(40);
      } finally {
        release();
        await t.backend.shutdown();
      }
    });

  it("stops a private thread's session too", async () => {
    const t = await makeProject();
    await t.backend.updateSettings({ usageStopPercent: 40 });
    const held = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", fromUser: true });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [{ id: approval }] = t.backend.pendingApprovals();
    withhold(t.store, held.id);
    expect(t.backend.approvalThread(approval)).toBe(held.id);
    await t.backend.createThread({ projectId: t.project.id, prompt: "burn", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.statusOf(held.id) === "idle", "the private thread to stop");
    expect(t.backend.approvalThread(approval)).toBeUndefined();
    expect(t.backend.getEvents(held.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(STOPPED) });
    await t.backend.shutdown();
  });

  it("stops at once when the threshold is lowered past usage, pausing queues, and lets them go when it's turned off", async () => {
    const t = await makeProject();
    // Usage reported, at 16%.
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(first.id).length === 1 && t.statusOf(first.id) === "idle", "the first turn");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    t.backend.sendMessage(thread.id, "queued");
    expect(t.queued(thread.id)).toEqual(["queued"]);
    const idleEvents = t.backend.getEvents(first.id).length;
    await t.backend.updateSettings({ usageStopPercent: 10 });
    // Its session stops too, but it wasn't working, so it says nothing.
    expect(t.backend.getEvents(first.id)).toHaveLength(idleEvents);
    expect(t.statusOf(thread.id)).toBe("idle");
    expect(t.backend.getQueue(thread.id).paused).toMatch(/stopped Claude Code's threads/);
    expect(() => t.backend.resumeQueue(thread.id)).toThrow(STOPPED);
    await expect(t.backend.sendQueuedMessage(t.backend.getQueue(thread.id).items[0].id, "now")).rejects.toThrow(STOPPED);

    await t.backend.updateSettings({ usageStopPercent: null });
    t.backend.resumeQueue(thread.id);
    await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the queued message's turn");
  });

  it("doesn't send a new thread's first message when work stops during its setup", async () => {
    const t = await makeProject();
    // Usage reported, at 16%.
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(first.id).length === 1, "the first turn");
    t.backend.updateProject(t.project.id, { setupScript: "sleep 0.5" });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "setting-up", "setup to start");
    await t.backend.updateSettings({ usageStopPercent: 10 });
    await waitFor(() => t.statusOf(thread.id) === "idle", "setup to finish");
    expect(t.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(STOPPED) });
    expect(t.runnerThreads.some((r) => r.id === thread.id)).toBe(false);
  });

  it("doesn't resume threads cut off by a quit, and lets work start again once the limit resets", async () => {
    const first = await makeProject();
    const thread = await first.backend.createThread({ projectId: first.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => first.backend.pendingApprovals().length === 1, "the approval request");
    first.backend.shutdown();
    await new Promise((r) => setTimeout(r, 50));
    // Over the threshold when nimis starts again, until the weekly limit resets in an hour.
    let clock = Date.now();
    const resetsAt = clock + 3_600_000;
    first.store.setSetting("planUsage", usage([["seven_day", 0.95, resetsAt]]));
    first.store.setSetting("usageStopPercent", 90);

    const second = await makeBackend(first.dir, { backend: { now: () => clock } }); // same database
    expect(second.statusOf(thread.id)).toBe("idle");
    await second.backend.resumeInterrupted();
    expect(second.runnersCreated()).toBe(0);
    expect(second.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(STOPPED) });
    expect(() => second.backend.sendMessage(thread.id, "go on")).toThrow(STOPPED);

    clock = resetsAt - 1;
    expect(() => second.backend.sendMessage(thread.id, "go on")).toThrow(STOPPED);
    clock = resetsAt;
    second.backend.sendMessage(thread.id, "go on");
    await waitFor(() => second.results(thread.id).length === 1, "the turn");
    second.backend.shutdown();
  });

  it("stops sessions that are idle but still running background sub-agents, saying why", async () => {
    const t = await makeProject();
    // The turn ends once the foreground sub-agent is done; the background one runs on.
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "agent slow", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the turn");
    expect(t.backend.liveTasks()[thread.id]?.taskIds.length).toBeGreaterThan(0);
    const before = t.backend.getEvents(thread.id).length;

    await t.backend.updateSettings({ usageStopPercent: 10 });
    expect(t.backend.liveTasks()[thread.id]).toBeUndefined();
    expect(t.backend.getEvents(thread.id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringMatching(STOPPED) });
    // Nothing more comes from the background sub-agent.
    await new Promise((r) => setTimeout(r, 300));
    expect(t.backend.getEvents(thread.id)).toHaveLength(before + 1);
    expect(t.statusOf(thread.id)).toBe("idle");
  });

  it("cancels title calls in flight and starts none while work is stopped", async () => {
    // Slow enough to still be naming when work stops.
    const titler = new FakeTitler({ timeScale: 0.5, costUsd: 0 });
    const t = await makeProject({ titler });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello there", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => t.results(thread.id).length === 1, "the turn");
    expect(t.backend.titlingThreads()).toEqual([thread.id]);
    await t.backend.updateSettings({ usageStopPercent: 10 });
    expect(t.backend.titlingThreads()).toEqual([]);
    await new Promise((r) => setTimeout(r, 700));
    expect(t.thread(thread.id)!.titleSource).toBe("prompt");
    expect(titler.requests).toHaveLength(1);
  });

  it("stops renaming every open thread partway once work stops", async () => {
    const titler = new FakeTitler({ timeScale: 0.2, costUsd: 0 });
    const t = await makeProject({ titler });
    await t.backend.updateSettings({ autoTitle: false });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await t.backend.createThread({ projectId: t.project.id, prompt: `thread ${i}`, workspace: "local", permissionMode: "bypassPermissions" })).id);
    await waitFor(() => ids.every((id) => t.results(id).length === 1 && t.statusOf(id) === "idle"), "the turns");
    const renaming = t.backend.regenerateOpenTitles();
    await waitFor(() => titler.requests.length === 3, "the first few names");
    await t.backend.updateSettings({ usageStopPercent: 10 });
    await expect(renaming).rejects.toThrow(/^Renamed 0 threads before Nimis stopped Claude Code's threads/);
    // The two still waiting are skipped.
    expect(titler.requests).toHaveLength(3);
  });

  it("refuses a threshold that isn't a whole percentage", async () => {
    const t = await makeProject();
    for (const bad of [0, 101, 50.5, "90"]) await expect(t.backend.updateSettings({ usageStopPercent: bad as number })).rejects.toThrow(/whole percentage/);
    expect((await t.backend.updateSettings({ usageStopPercent: 95 })).usageStopPercent).toBe(95);
    expect((await t.backend.updateSettings({ usageStopPercent: null })).usageStopPercent).toBeNull();
  });
});

describe("reading usage between turns", () => {
  beforeEach(resetFakeUsage);

  type Answer = number | { utilization: number; resetsAt?: number; id?: string; status?: string }[] | Error | null | Promise<never>;
  /** Every read's weekly window resets a day after the first read (the same period throughout). */
  const RESETS = Date.now() + 86_400_000;

  /**
   * A backend whose usage reads answer with `answers` in turn: a weekly utilization, a list of
   * windows, a throw for an Error, no plan usage for null. On a clock tests move.
   */
  async function reading(answers: Answer[], provider: "claude" | "codex" = "claude") {
    let offset = 0;
    const reads: string[] = [];
    const t = await makeProject({
      backend: {
        now: () => Date.now() + offset,
        usagePollMs: 0,
        usageReader: async (p) => {
          reads.push(p);
          // Only the provider under test has answers; another one turned on has no plan usage.
          if (p !== provider) return null;
          const next = answers.shift();
          if (next === undefined) throw new Error("no more answers");
          if (next instanceof Error) throw next;
          if (next === null) return null;
          if (next instanceof Promise) return next;
          const windows = typeof next === "number" ? [{ utilization: next }] : next;
          return { windows: windows.map((w) => ({ id: w.id ?? "seven_day", utilization: w.utilization, resetsAt: w.resetsAt ?? RESETS, status: w.status ?? "allowed" })), complete: false, ...(p === "codex" && { codex: { readAt: Date.now() + offset } }) };
        },
      },
    });
    await t.backend.updateSettings({ providers: [provider] });
    return { ...t, reads, later: (ms: number) => (offset += ms) };
  }

  it("stops work when usage read without a turn crosses the threshold, as an agent's get_usage asks", async () => {
    const t = await reading([0.95]);
    await t.backend.updateSettings({ usageStopPercent: 90 });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    // The turn's own report is fresh, so nothing is read yet.
    await t.backend.freshUsage();
    expect(t.reads).toEqual([]);
    // Usage spent on another Mac: the next look after the data went stale reads it.
    t.later(3 * 60_000);
    const usage = JSON.parse(String((await nimisMcp(t.backend, thread.id).call("get_usage", {})).content[0].text));
    expect(t.reads).toEqual(["claude"]);
    expect(usage.plans["Claude Code"]).toMatchObject({ limits: expect.arrayContaining([expect.objectContaining({ limit: "Weekly", used: "95%" })]), ageMinutes: 0 });
    expect(t.events).toContainEqual(expect.objectContaining({ type: "usage-updated", provider: "claude" }));
    expect(() => t.backend.sendMessage(thread.id, "go on")).toThrow(STOPPED);
  });

  it("keeps the last good usage when a read fails", async () => {
    const t = await reading([0.3, new Error("offline")]);
    t.backend.getUsage();
    await waitFor(() => t.backend.getUsage().claude?.windows[0].utilization === 0.3, "the first read");
    const good = t.backend.getUsage().claude;
    t.later(10 * 60_000);
    await t.backend.freshUsage();
    expect(t.reads).toHaveLength(2);
    const { notRefreshed, ...kept } = t.backend.getUsage().claude!;
    expect(kept).toEqual(good);
    expect(notRefreshed).toBe("failed");
  });

  it("reads nothing for a provider that is turned off", async () => {
    const t = await reading([0.3]);
    await t.backend.updateSettings({ providers: ["codex"] });
    await t.backend.freshUsage();
    expect(t.reads).toEqual(["codex"]);
  });

  it("keeps a stop through an old, lower copy of usage, and lifts it once a read shows a new period", async () => {
    const t = await reading([0.95, 0.4, [{ utilization: 0.1, resetsAt: RESETS + 7 * 86_400_000 }]]);
    await t.backend.updateSettings({ usageStopPercent: 90 });
    await t.backend.freshUsage();
    const stoppedAt = t.backend.getUsage().claude!.at;
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "new", workspace: "local" })).rejects.toThrow(STOPPED);
    // Usage doesn't fall within a period: a lower read is a stale copy, and doesn't make usage look fresh.
    t.later(3 * 60_000);
    await t.backend.freshUsage();
    expect(t.reads).toHaveLength(2);
    expect(t.backend.getUsage().claude).toMatchObject({ at: stoppedAt, windows: [{ utilization: 0.95 }], notRefreshed: "failed" });
    await expect(t.backend.createThread({ projectId: t.project.id, prompt: "new", workspace: "local" })).rejects.toThrow(STOPPED);
    t.later(3 * 60_000);
    await t.backend.freshUsage();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "new", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
  });

  it("adds no window sessions don't report besides the 5-hour and weekly ones, and keeps a reached limit", async () => {
    const t = await reading([[{ utilization: 0.2 }, { id: "five_hour", utilization: 0.1 }, { id: "seven_day_sonnet", utilization: 1, status: "rejected" }]]);
    await t.backend.updateSettings({ usageStopPercent: 95 });
    await t.backend.freshUsage();
    expect(t.backend.getUsage().claude!.windows.map((w) => w.id).sort()).toEqual(["five_hour", "seven_day"]);
    // A session's report found the weekly limit reached.
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    const reported = t.backend.getUsage().claude!;
    t.store.setSetting("planUsage", { ...reported, windows: [{ id: "seven_day", utilization: 1, resetsAt: RESETS, status: "rejected" }] });
    const restarted = new Backend(t.store, () => {}, undefined, undefined, undefined, { usagePollMs: 0, githubPollIntervalMs: 0, sweepIntervalMs: 0, usageReader: async () => ({ windows: [{ id: "seven_day", utilization: 0.99, resetsAt: RESETS, status: "allowed" }], complete: false }), now: () => Date.now() + 3 * 60_000 });
    const read = await restarted.freshUsage();
    expect(read.claude!.windows).toEqual([expect.objectContaining({ id: "seven_day", status: "rejected" })]);
    await restarted.shutdown();
  });

  it("adds a Codex history point for a read only when usage moved", async () => {
    const t = await reading([0.3, 0.3, 0.4], "codex");
    const points = () => t.backend.getCodexHistory(0).snapshots.length;
    await t.backend.freshUsage();
    expect(points()).toBe(1);
    t.later(3 * 60_000);
    await t.backend.freshUsage();
    expect(t.reads).toHaveLength(2);
    expect(points()).toBe(1);
    t.later(3 * 60_000);
    await t.backend.freshUsage();
    expect(points()).toBe(2);
  });

  it("counts a Codex read with nothing to record as failed, keeping the last good usage", async () => {
    const t = await reading([0.3, [{ utilization: 0.9, resetsAt: Date.now() - 60_000 }]], "codex");
    await t.backend.freshUsage();
    t.later(3 * 60_000);
    const sent = t.events.length;
    expect((await t.backend.freshUsage()).codex).toMatchObject({ notRefreshed: "failed", windows: [{ utilization: 0.3 }] });
    expect(t.events.slice(sent).filter((e) => e.type === "usage-updated")).toHaveLength(1);
  });

  it("says when usage can't be read between turns, and stops saying so once a read works", async () => {
    const t = await reading([0.3, null, new Error("offline"), 0.4]);
    await t.backend.freshUsage();
    expect(t.backend.getUsage().claude?.notRefreshed).toBeUndefined();
    t.later(3 * 60_000);
    expect((await t.backend.freshUsage()).claude).toMatchObject({ notRefreshed: "unavailable", windows: [{ utilization: 0.3 }] });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    // The turn's own report still says reads between turns don't work.
    expect(t.events.filter((e) => e.type === "usage-updated").at(-1)).toMatchObject({ usage: { notRefreshed: "unavailable" } });
    const unavailable = JSON.parse(String((await nimisMcp(t.backend, thread.id).call("get_usage", {})).content[0].text));
    expect(unavailable.plans["Claude Code"].betweenTurns).toBe(USAGE_REFRESH_NOTES.unavailable);
    t.later(10 * 60_000);
    const usage = JSON.parse(String((await nimisMcp(t.backend, thread.id).call("get_usage", {})).content[0].text));
    expect(usage.plans["Claude Code"]).toMatchObject({ betweenTurns: expect.stringMatching(/couldn.t check it between turns/), ageMinutes: 10 });
    expect(t.events).toContainEqual({ type: "usage-updated", provider: "claude", usage: expect.objectContaining({ notRefreshed: "unavailable" }) });
    expect(t.events).toContainEqual({ type: "usage-updated", provider: "claude", usage: expect.objectContaining({ notRefreshed: "failed" }) });
    // Never stored: a restart starts without it.
    expect(t.store.getValue<{ notRefreshed?: string }>("planUsage")?.notRefreshed).toBeUndefined();
    t.later(20 * 60_000);
    const recovering = t.events.length;
    expect((await t.backend.freshUsage()).claude).toMatchObject({ windows: expect.arrayContaining([expect.objectContaining({ id: "seven_day", utilization: 0.4 })]) });
    expect(t.backend.getUsage().claude?.notRefreshed).toBeUndefined();
    // One update for the recovery, and it no longer says reads are failing.
    const updates = t.events.slice(recovering).filter((e) => e.type === "usage-updated");
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ type: "usage-updated", provider: "claude", usage: { windows: expect.any(Array) } });
    expect((updates[0] as { usage: { notRefreshed?: string } }).usage.notRefreshed).toBeUndefined();
  });

  it("says usage isn't read while its provider is turned off, and reads it afresh once it's back on", async () => {
    const t = await reading([0.3, new Error("offline"), 0.5]);
    await t.backend.freshUsage();
    t.later(3 * 60_000);
    expect((await t.backend.freshUsage()).claude?.notRefreshed).toBe("failed");
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    await t.backend.updateSettings({ providers: ["codex"] });
    expect(t.backend.getUsage().claude?.notRefreshed).toBe("off");
    expect(t.events.filter((e) => e.type === "usage-updated" && e.provider === "claude").at(-1)).toMatchObject({ usage: { notRefreshed: "off" } });
    const usage = JSON.parse(String((await nimisMcp(t.backend, (await t.backend.createThread({ projectId: t.project.id, prompt: "hi", workspace: "local", model: "gpt-6-luna" })).id).call("get_usage", {})).content[0].text));
    expect(usage.plans["Claude Code"].betweenTurns).toBe(USAGE_REFRESH_NOTES.off);
    // Back on: the failure is forgotten and it's read straight away, without the backoff.
    const before = t.reads.length;
    const sent = t.events.length;
    await t.backend.updateSettings({ providers: ["claude"] });
    expect(t.reads.length).toBe(before + 1);
    // The update sent as it's turned on no longer says the last read failed.
    const turnedOn = t.events.slice(sent).find((e) => e.type === "usage-updated" && e.provider === "claude");
    expect(turnedOn && "usage" in turnedOn && turnedOn.usage.notRefreshed).toBeUndefined();
    await waitFor(() => t.events.some((e) => e.type === "usage-updated" && e.provider === "claude" && e.usage.windows[0].utilization === 0.5), "the read");
    expect(t.backend.getUsage().claude?.notRefreshed).toBeUndefined();
  });

  it("applies nothing from a read still going when Nimis quits", async () => {
    let answer!: (value: never) => void;
    const t = await reading([new Promise<never>((resolve) => (answer = resolve))]);
    void t.backend.getUsage();
    await waitFor(() => t.reads.length === 1, "the read");
    await t.backend.shutdown();
    answer({ windows: [{ id: "seven_day", utilization: 0.5, resetsAt: null, status: "allowed" }], complete: false } as never);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.backend.getUsage().claude).toBeUndefined();
    expect(t.events.some((e) => e.type === "usage-updated")).toBe(false);
  });

  it("reads usage on its own once started, with no turn and no one asking", async () => {
    const reads: string[] = [];
    await makeProject({ backend: { usageReader: async (p) => (reads.push(p), null) } });
    await waitFor(() => reads.includes("claude"), "a read");
  });

  it("says nothing about turned-off providers without a reader, which never reads anything", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the turn");
    await t.backend.updateSettings({ providers: ["codex"] });
    expect(t.backend.getUsage().claude?.notRefreshed).toBeUndefined();
  });
});

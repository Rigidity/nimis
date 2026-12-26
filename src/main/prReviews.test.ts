import { mkdirSync, rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { FakeRunnerOptions } from "../sandbox/fakeRunner";
import { makeBackend, sh, waitFor } from "../test/helpers";
import type { BackendOptions } from "./backend";
import { NIMIS_NOTE } from "./prActivity";
import { feedSdk } from "../test/sdkEvents";
import { busyWith, ghProject } from "../test/ghProject";

describe("PR checks and reviews", () => {
  it("keeps an open PR's checks and reviews on its link, and drops them once it's merged", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr).toEqual({ head: "c1", checks: "pending", failed: [], running: 2, review: "review-required", unresolved: 0, conflicts: false, below: null });
    const failed = [{ name: "test", url: "https://ci.example/1", summary: "2 tests failed" }];
    t.github.setStatus("acme/app", number, { checks: "failing", failed, running: 0, review: "changes-requested", unresolved: 3 });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr).toEqual({ head: "c1", checks: "failing", failed, running: 0, review: "changes-requested", unresolved: 3, conflicts: false, below: null });
    const last = t.events.findLast((e) => e.type === "thread-updated" && e.thread.id === id);
    expect(last?.type === "thread-updated" && last.thread.links[0].pr?.checks).toBe("failing");
    // The first turn's asynchronous retitle also emits thread-updated.
    await waitFor(() => t.thread(id)?.titledAtTurn === 1, "first turn title");
    // The same answer again changes nothing.
    const updates = t.events.length;
    await t.backend.refreshLinks(id);
    expect(t.events.slice(updates).filter((e) => e.type === "thread-updated")).toEqual([]);
    // Off by default: nothing was sent to the thread.
    expect(t.backend.getSettings().notifyPrActivity).toBe(false);
    expect(t.backend.getEvents(id).filter((e) => e.event.kind === "user")).toHaveLength(1);
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)).toMatchObject({ state: "merged", pr: null });
    t.backend.shutdown();
  });

  async function reviewProject(backend: BackendOptions = {}, fake?: FakeRunnerOptions) {
    const t = await ghProject({ watchBatchMs: 20, ...backend }, fake);
    const id = await t.start("hello", "local", "auto");
    const refs = ["acme/app#5", "acme/app#6", "acme/app#7"];
    for (const [i, ref] of refs.entries()) {
      t.github.put("acme/app", { kind: "github-pr", number: i + 5, title: "Change", state: "open" });
      await t.backend.addLink(id, ref, "reviewing");
    }
    await t.backend.refreshLinks(id);
    const enable = (n: number, on = true) => t.backend.setAutoReview(id, t.link(id, refs[n - 5])!.id, on);
    const push = (n: number, head: string | null) => t.github.setStatus("acme/app", n, { head });
    const notes = (backend = t.backend) => backend.getEvents(id).flatMap(({ event }) =>
      event.kind === "user" && event.text.startsWith(NIMIS_NOTE) ? [event.text] : []);
    return { ...t, id, enable, push, notes, refresh: () => t.backend.refreshLinks(id) };
  }

  it("baselines fresh heads at opt-in even when an older request is still in flight", async () => {
    const t = await reviewProject();
    t.push(5, "old");
    await t.refresh();
    t.github.queries.length = 0;
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    const slow = t.refresh();
    await waitFor(() => t.github.queries.length > 0, "refresh started");
    t.push(5, "before-opt-in");
    const enabled = t.enable(5);
    t.github.hold = null;
    release();
    await Promise.all([slow, enabled]);
    await t.refresh();
    expect(t.notes()).toEqual([]);
    expect(t.link(t.id, "acme/app#5")?.reviewHead).toBe("before-opt-in");
    t.push(5, "pushed");
    await Promise.all([t.refresh(), t.refresh()]);
    await waitFor(() => t.statusOf(t.id) === "idle", "re-review");
    expect(t.notes()).toHaveLength(1);
    expect(t.notes()[0]).toContain("before-opt-in -> pushed");
    t.backend.shutdown();
  });

  it("keeps deferred heads across restart, ignores a reverted push and drops disabled PRs", async () => {
    const t = await reviewProject();
    for (const n of [5, 6, 7]) t.push(n, "a");
    await t.refresh();
    for (const n of [5, 6, 7]) await t.enable(n);
    t.backend.sendMessage(t.id, "slow");
    t.backend.sendMessage(t.id, "queued");
    await t.backend.interruptThread(t.id, { pauseQueue: true });
    await waitFor(() => t.statusOf(t.id) === "idle", "stopped");
    for (const n of [5, 6, 7]) t.push(n, "b");
    await t.refresh();
    await t.enable(7, false);
    expect(t.notes()).toEqual([]);
    t.backend.shutdown();

    const again = await makeBackend(t.dir, { github: t.github });
    t.push(6, "a");
    await again.backend.refreshLinks(t.id);
    expect(t.notes(again.backend)).toEqual([]);
    again.backend.resumeQueue(t.id);
    await waitFor(() => t.notes(again.backend).length === 1 && again.statusOf(t.id) === "idle", "deferred review");
    expect(t.notes(again.backend)[0]).toContain("#5: a -> b");
    expect(t.notes(again.backend)[0]).not.toMatch(/#6|#7/);
    again.backend.shutdown();
  });

  // Each of these holds a re-review by itself.
  const HOLD_REVIEWS = ["yet to answer a message", "running background work", "waiting for approval", "with a paused queue", "waiting to be resumed", "switching sessions"] as const;
  it(`starts no re-review while the thread is ${HOLD_REVIEWS.join(", ")}`, async () => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    t.push(5, "b");
    const busy = busyWith(t.backend, t.id);
    for (const name of HOLD_REVIEWS) {
      const end = busy[name]();
      await t.refresh();
      expect([name, t.notes()]).toEqual([name, []]);
      end();
    }
    await t.refresh();
    await waitFor(() => t.notes().length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes()[0]).toContain("#5: a -> b");
    t.backend.shutdown();
  });

  it("tells a thread about its PR only once it has answered and isn't switching sessions", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", t.pr(id).number, { unresolved: 1 });
    const notes = () => [...t.queued(id), ...t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event.text] : [])]
      .filter(text => text.startsWith(NIMIS_NOTE)).length;
    const busy = busyWith(t.backend, id);
    for (const name of ["yet to answer a message", "switching sessions"] as const) {
      const end = busy[name]();
      await t.backend.refreshLinks(id);
      expect([name, notes()]).toEqual([name, 0]);
      end();
    }
    await t.backend.refreshLinks(id);
    expect(notes()).toBe(1);
    t.backend.shutdown();
  });

  it("doesn't ask GitHub about a thread being deleted", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const asked = t.github.queries.length;
    let release!: () => void;
    const held = new Promise<void>(resolve => (release = resolve));
    const runner = t.runners.at(-1)!;
    const stop = runner.stop.bind(runner);
    vi.spyOn(runner, "stop").mockImplementationOnce(() => held.then(stop));
    const deleted = t.backend.deleteThread(id, false);
    await t.backend.refreshLinks(id);
    expect(t.github.queries.length).toBe(asked);
    release();
    await deleted;
    expect(t.thread(id)).toBeUndefined();
    t.backend.shutdown();
  });

  it("follows the worktree's branch without moving the thread up the list", async () => {
    const t = await ghProject();
    const id = await t.start();
    sh(t.thread(id)!.worktreePath!, "checkout", "-qb", "elsewhere");
    t.store.updateThread(id, { updatedAt: 1 });
    await t.backend.refreshLinks(id);
    expect(t.thread(id)).toMatchObject({ branch: "elsewhere", updatedAt: 1 });
    // Not once Nimis is quitting.
    await t.backend.shutdown();
    sh(t.thread(id)!.worktreePath!, "checkout", "-qb", "later");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)!.branch).toBe("elsewhere");
  });

  it("drops an answer from before the thread woke", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.snoozeThread(id, 60);
    t.github.setStatus("acme/app", number, { conflicts: true });
    let release!: () => void;
    t.github.hold = new Promise(resolve => (release = resolve));
    const asked = t.github.queries.length;
    const check = t.backend.refreshLinks(id);
    await waitFor(() => t.github.queries.length > asked, "the check asking GitHub");
    t.github.setStatus("acme/app", number, { conflicts: false });
    t.backend.unsnoozeThread(id);
    t.github.hold = null;
    release();
    await check;
    expect(t.link(id, ref)?.pr?.conflicts).toBe(false);
    expect(t.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toEqual([]);
    t.backend.shutdown();
  });

  it("tells a thread after a restart what it couldn't be told while snoozed", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true, resolveConflicts: false });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const other = await t.start("openpr");
    await t.backend.refreshLinks(other);
    t.backend.markThreadSeen(other);
    for (const thread of [id, other]) t.backend.snoozeThread(thread, 60);
    t.github.setStatus("acme/app", t.pr(id).number, { unresolved: 1 });
    t.github.setStatus("acme/app", t.pr(other).number, { conflicts: true });
    await t.backend.refreshLinks();
    t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    const notes = () => next.backend.getEvents(id).filter(({ event }) => event.kind === "user" && event.text.startsWith(NIMIS_NOTE)).length;
    expect(notes()).toBe(0);
    for (const thread of [id, other]) next.backend.unsnoozeThread(thread);
    await next.backend.refreshLinks();
    await waitFor(() => notes() === 1, "the note about the comment");
    expect(next.events.flatMap(e => e.type === "thread-attention" && e.reason === "pr-conflict" ? [e.threadId] : [])).toEqual([other]);
    next.backend.shutdown();
  });

  it("tells a thread what a legacy PR report said when its queue is resumed, without another refresh", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    // Already seen, so GitHub has nothing new to say about it.
    t.github.setStatus("acme/app", number, { unresolved: 1 });
    await t.backend.refreshLinks(id);
    await t.backend.updateSettings({ notifyPrActivity: true });
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number,
      { failed: [], changesRequested: false, newThreads: 1, conflicts: false });
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    t.store.setSetting("queuePauses", { reasons: { [id]: "Stop" }, stopping: [] });
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    next.backend.resumeQueue(id);
    const notes = () => next.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.text.startsWith(NIMIS_NOTE) ? [event.text] : []);
    await waitFor(() => notes().length === 1, "the note, once GitHub was asked");
    expect(notes()[0]).toContain(`acme/app#${number}`);
    next.backend.shutdown();
  });

  it("keeps nothing to catch up on or tell for a deleted thread", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const [reopened, snoozed] = [await t.start("openpr"), await t.start("openpr")];
    await t.backend.refreshLinks();
    t.backend.snoozeThread(snoozed, 60);
    t.github.setStatus("acme/app", t.pr(snoozed).number, { unresolved: 1 });
    await t.backend.refreshLinks();
    await t.backend.settleThread(reopened);
    t.github.failWith = new Error("offline");
    t.backend.unsettleThread(reopened);
    await t.backend.refreshLinks(reopened);
    const kept = () => [t.store.getValue<[string, unknown][]>("watchBaselines.v1"), t.store.getValue<[string, unknown][]>("untoldPr")].map(rows => rows?.map(([key]) => key));
    expect(kept()).toEqual([[reopened], [t.thread(snoozed)!.links[0].id]]);
    for (const id of [reopened, snoozed]) await t.backend.deleteThread(id, false);
    expect(kept()).toEqual([[], []]);
    t.backend.shutdown();
  });

  it("records the entire review batch before notifying the session", async () => {
    const t = await reviewProject();
    for (const n of [5, 6]) {
      t.push(n, "a");
      await t.enable(n);
    }
    await t.refresh();
    const heads: string[][] = [];
    const runner = t.runners[0];
    const send = runner.send.bind(runner);
    vi.spyOn(runner, "send").mockImplementation((...args) => {
      heads.push(t.thread(t.id)!.links.flatMap((link) => link.reviewHead ?? []));
      send(...args);
    });
    for (const n of [5, 6]) t.push(n, "b");
    await t.refresh();
    await waitFor(() => t.statusOf(t.id) === "idle", "re-review");
    expect(heads).toEqual([["b", "b"]]);
    t.backend.shutdown();
  });

  it.each(["next message", "restart"] as const)("holds a re-review after a Stop until the thread's next message, then reviews only the latest push (%s)", async when => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    t.backend.sendMessage(t.id, "slow");
    await waitFor(() => t.statusOf(t.id) === "running", "busy");
    await t.backend.interruptThread(t.id);
    await waitFor(() => t.statusOf(t.id) === "idle", "stopped");
    for (const head of ["b", "c"]) {
      t.push(5, head);
      await t.refresh();
      expect([head, t.notes(), t.link(t.id, "acme/app#5")?.reviewHead]).toEqual([head, [], "a"]);
    }
    let { backend } = t;
    if (when === "restart") {
      t.backend.shutdown();
      ({ backend } = await makeBackend(t.dir, { github: t.github }));
      await backend.resumeInterrupted();
      await backend.refreshLinks(t.id);
      expect(t.notes(backend)).toEqual([]);
    }
    t.push(5, "d");
    // Its turn's end looks at GitHub by itself.
    backend.sendMessage(t.id, "carry on");
    await waitFor(() => t.notes(backend).length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes(backend)[0]).toContain("#5: a -> d");
    await backend.refreshLinks(t.id);
    expect(t.notes(backend)).toHaveLength(1);
    backend.shutdown();
  });

  describe("holds a re-review after a Stop that leaves no stopped turn, until the thread's next message", () => {
    /** Pushes to a followed PR while the thread is stopped, in both runs of Nimis, then sends the thread a message. */
    const check = async (t: Awaited<ReturnType<typeof reviewProject>>) => {
      expect([t.statusOf(t.id), t.backend.getEvents(t.id).some(({ event }) => event.kind === "interrupted")]).toEqual(["idle", false]);
      t.push(5, "b");
      await t.refresh();
      expect(t.notes()).toEqual([]);
      await t.backend.shutdown();
      const { backend, results } = await makeBackend(t.dir, { github: t.github });
      await backend.resumeInterrupted();
      t.push(5, "c");
      await backend.refreshLinks(t.id);
      expect([t.statusOf(t.id), t.notes(backend)]).toEqual(["idle", []]);
      const turns = results(t.id).length;
      backend.sendMessage(t.id, "carry on");
      await waitFor(() => results(t.id).length === turns + 2 && t.statusOf(t.id) === "idle", "the message's turn and the re-review");
      expect(t.notes(backend)).toEqual([expect.stringContaining("#5: a -> c")]);
      await backend.shutdown();
    };
    const waitingForReport = async (ownTurnWaitMs: number) => {
      let finish!: () => void;
      const finished = new Promise<void>(resolve => (finish = resolve));
      const t = await reviewProject({ ownTurnWaitMs }, { backgroundRuns: () => finished, reportsBackground: () => false });
      await t.backend.setPermissionMode(t.id, "bypassPermissions");
      t.push(5, "a");
      await t.enable(5);
      await t.send(t.id, "background");
      finish();
      await waitFor(() => t.statusOf(t.id) === "running", "the wait for the report");
      return t;
    };

    it("while it waited for its report on background work", async () => {
      const t = await waitingForReport(60_000);
      await t.backend.interruptThread(t.id);
      await check(t);
    });

    it("even if that report comes later and finishes", async () => {
      const t = await waitingForReport(1000);
      await t.backend.interruptThread(t.id);
      await new Promise(resolve => setTimeout(resolve, 1050)); // Nimis stops one that begins before the wait would have ended.
      const turns = t.results(t.id).length;
      feedSdk(t.backend, t.id, { type: "assistant", uuid: "report", session_id: "s", parent_tool_use_id: null, message: { role: "assistant", content: [{ type: "text", text: "It finished." }] } });
      feedSdk(t.backend, t.id, { type: "result", uuid: "end", session_id: "s", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
      expect(t.results(t.id)).toHaveLength(turns + 1);
      await check(t);
    });

    it("while a background sub-agent waited for approval", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "agents");
      await waitFor(() => t.results(t.id).length === 2 && t.statusOf(t.id) === "awaiting-approval", "the sub-agent's approval");
      await t.backend.interruptThread(t.id);
      await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
      await check(t);
    });

    it("just as its turn finished", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "hello");
      vi.spyOn(t.runners.at(-1)!, "interrupt").mockResolvedValue(); // Too late to stop it.
      await t.backend.interruptThread(t.id);
      await waitFor(() => t.results(t.id).length === 2 && t.statusOf(t.id) === "idle", "the turn's end");
      await check(t);
    });

    it("before Nimis resumed it after a restart", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "slow");
      await waitFor(() => t.statusOf(t.id) === "running", "busy");
      await t.backend.shutdown();
      const { backend } = await makeBackend(t.dir, { github: t.github });
      await backend.interruptThread(t.id);
      await check({ ...t, backend, notes: (b = backend) => t.notes(b), refresh: () => backend.refreshLinks(t.id) });
    });

    it("from the linked desktop that started it", async () => {
      const t = await reviewProject();
      t.push(5, "a");
      await t.enable(5);
      t.backend.sendMessage(t.id, "slow");
      await waitFor(() => t.statusOf(t.id) === "running", "busy");
      await t.backend.stopDesktopWorker(t.id);
      await check(t);
    });
  });

  it("holds turns about PRs again once a rollback to before a Stop is undone, whichever threads were stopped meanwhile", async () => {
    const t = await ghProject();
    const [id, other] = [await t.start("hello", "local"), await t.start("hello", "local")];
    const conflicts = t.backend["conflicts"];
    const first = t.store.lastEventSequence(id);
    await t.send(id, "again");
    conflicts.holdTurns(id);
    const back = t.store.rollBack(id, { to: first, prompt: "again" }, { provider: "claude", model: null, sessionId: "copy", from: "s", note: "" });
    expect(conflicts.mustWait(id)).toBe(false);
    conflicts.holdTurns(other);
    t.store.undoRollback(id, back.seq);
    expect(conflicts.mustWait(id)).toBe(true);
    // Only a deleted thread's hold is forgotten.
    await t.backend.deleteThread(id, false);
    conflicts.holdTurns(other);
    expect(t.store.getValue<[string, number][]>("heldPrTurns")!.map(([held]) => held)).toEqual([other]);
    await t.backend.shutdown();
  });

  it("holds a re-review for a thread whose turn was cut off by a quit and not resumed, until its next message", async () => {
    const t = await reviewProject();
    await t.backend.updateSettings({ resumeOnLaunch: false });
    t.push(5, "a");
    await t.enable(5);
    t.backend.sendMessage(t.id, "slow");
    await waitFor(() => t.statusOf(t.id) === "running", "busy");
    let { backend } = t;
    for (const head of ["b", "c"]) {
      // Once cut off, a second restart doesn't end the wait.
      await backend.shutdown();
      ({ backend } = await makeBackend(t.dir, { github: t.github }));
      await backend.resumeInterrupted();
      t.push(5, head);
      await backend.refreshLinks(t.id);
      expect([head, t.statusOf(t.id), t.notes(backend)]).toEqual([head, "idle", []]);
    }
    backend.sendMessage(t.id, "carry on");
    await waitFor(() => t.notes(backend).length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes(backend)[0]).toContain("#5: a -> c");
    await backend.shutdown();
  });

  it("re-reviews as usual once a turn Nimis resumed after a restart is done", async () => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    t.backend.sendMessage(t.id, "slow");
    await waitFor(() => t.statusOf(t.id) === "running", "busy");
    await t.backend.shutdown();
    const second = await makeBackend(t.dir, { github: t.github });
    const turns = second.results(t.id).length;
    await second.backend.resumeInterrupted();
    await waitFor(() => {
      for (const { id } of second.backend.pendingApprovals()) second.backend.resolveApproval(id, true);
      return second.results(t.id).length > turns && second.statusOf(t.id) === "idle";
    }, "the resumed turn");
    expect(second.eventKinds(t.id)).toContain("resumed");
    await second.backend.shutdown();
    const third = await makeBackend(t.dir, { github: t.github });
    t.push(5, "b");
    await third.backend.refreshLinks(t.id);
    await waitFor(() => t.notes(third.backend).length === 1 && third.statusOf(t.id) === "idle", "the re-review");
    await third.backend.shutdown();
  });

  it.each(["confirmed", "refused"] as const)("holds a re-review until a permission change is %s, then reviews only the latest push", async outcome => {
    const t = await reviewProject();
    t.push(5, "a");
    await t.enable(5);
    let answer!: () => void;
    const answered = new Promise<void>(resolve => (answer = resolve));
    vi.spyOn(t.runners.at(-1)!, "setPermissionMode").mockImplementationOnce(async mode => {
      await answered;
      if (outcome === "refused") throw new Error("not now");
      return mode;
    });
    const change = t.backend.setPermissionMode(t.id, "plan");
    for (const head of ["b", "c"]) {
      t.push(5, head);
      await t.refresh();
      expect([head, t.notes(), t.link(t.id, "acme/app#5")?.reviewHead]).toEqual([head, [], "a"]);
    }
    answer();
    if (outcome === "refused") await expect(change).rejects.toThrow("not now");
    else await change;
    await t.refresh();
    await waitFor(() => t.notes().length === 1 && t.statusOf(t.id) === "idle", "the re-review");
    expect(t.notes()[0]).toContain("#5: a -> c");
    await t.refresh();
    expect(t.notes()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("asks re-reviews to post on the PR, never push, only with postReReviews on", async () => {
    const t = await reviewProject();
    await t.backend.updateSettings({ postReReviews: true });
    await t.enable(5);
    t.push(5, "base");
    await t.refresh();
    t.push(5, "next");
    await t.refresh();
    await waitFor(() => t.notes().length === 1, "posting re-review");
    expect(t.notes()[0]).toMatch(/^From Nimis: Re-review to post .*acme\/app#5: base -> next.*Post new findings on the PR.*Never approve, merge, push/s);
    await waitFor(() => t.statusOf(t.id) === "idle", "re-review");
    // Turned off again, the next re-review only reports.
    await t.backend.updateSettings({ postReReviews: false });
    t.push(5, "last");
    await t.refresh();
    await waitFor(() => t.notes().length === 2, "read-only re-review");
    expect(t.notes()[1]).toMatch(/^From Nimis: Read-only re-review .*acme\/app#5: next -> last/s);
    expect(t.notes()[1]).not.toContain("Post new findings");
    await waitFor(() => t.statusOf(t.id) === "idle", "second re-review");
    // A thread in plan mode can't post, so it only reports even with posting on.
    await t.backend.updateSettings({ postReReviews: true });
    t.store.updateThread(t.id, { permissionMode: "plan" });
    t.push(5, "planned");
    await t.refresh();
    await waitFor(() => t.notes().length === 3, "plan-mode re-review");
    expect(t.notes()[2]).toMatch(/^From Nimis: Read-only re-review .*acme\/app#5: last -> planned/s);
    await waitFor(() => t.statusOf(t.id) === "idle", "third re-review");
    t.backend.shutdown();
  });

  it("baselines opted-in PRs, batches pushes and reports the review to finished watchers", async () => {
    const t = await reviewProject();
    const watcher = await t.start("hello", "local");
    t.backend.watchThread(watcher, t.id, ["finished"]);
    await t.enable(5);
    await t.enable(6);
    for (const n of [5, 6, 7]) t.push(n, "base");
    await t.refresh();
    t.push(5, null);
    t.github.setStatus("acme/app", 6, { unresolved: 3, review: "changes-requested" });
    await t.refresh();
    expect(t.notes()).toEqual([]);
    for (const n of [5, 6, 7]) t.push(n, "next");
    await t.refresh();
    await waitFor(() => t.results(watcher).length === 2, "finished watcher");
    expect(t.notes()).toHaveLength(1);
    expect(t.notes()[0]).toContain("acme/app#5: base -> next");
    expect(t.notes()[0]).toContain("acme/app#6: base -> next");
    expect(t.notes()[0]).not.toContain("#7");
    expect(t.notes()[0]).toContain("Read-only re-review");
    expect(t.notes()[0]).toContain("Verify heads and prior findings");
    expect(t.notes()[0]).toContain("Report here.");
    expect(t.notes()[0]).toContain("under 300 characters");
    expect(t.thread(t.id)?.permissionMode).toBe("auto");
    await t.refresh();
    expect(t.notes()).toHaveLength(1);
    t.backend.shutdown();

    const again = await makeBackend(t.dir, { github: t.github });
    await again.backend.refreshLinks(t.id);
    expect(t.notes(again.backend)).toHaveLength(1);
    t.push(5, "base"); // Force-pushed back to a previous commit.
    await again.backend.refreshLinks(t.id);
    await waitFor(() => again.statusOf(t.id) === "idle", "re-review");
    expect(t.notes(again.backend)[1]).toContain("next -> base");
    again.backend.shutdown();
  });

  it("defers while busy or paused, drops unlinked and role-changed PRs and reviews only the latest push", async () => {
    const t = await reviewProject();
    const { id, backend } = t;
    for (const n of [5, 6, 7]) t.push(n, "a");
    await t.refresh();
    for (const n of [5, 6, 7]) await t.enable(n);
    backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "busy");
    for (const n of [5, 6, 7]) t.push(n, "b");
    await t.refresh();
    expect(t.queued(id)).toEqual([]);
    backend.sendMessage(id, "queued");
    await backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "stopped");
    t.push(5, "c");
    await t.refresh();
    expect(t.notes()).toEqual([]);
    backend.removeLink(id, t.link(id, "acme/app#6")!.id);
    backend.setLinkRole(id, t.link(id, "acme/app#7")!.id, "implementing");
    backend.resumeQueue(id);
    await waitFor(() => t.notes().length === 1 && t.statusOf(id) === "idle", "review after queue");
    expect(t.notes()[0]).toContain("#5: a -> c");
    expect(t.notes()[0]).not.toMatch(/#6|#7/);
    backend.shutdown();
  });

  it("skips pushes while off or settled and never wakes for closed PRs", async () => {
    const t = await reviewProject();
    await t.enable(5);
    t.push(5, "a");
    await t.refresh();
    await t.enable(5, false);
    t.push(5, "b");
    await t.refresh();
    await t.enable(5);
    await t.backend.settleThread(t.id);
    t.push(5, "c");
    await t.refresh();
    t.backend.unsettleThread(t.id);
    await t.refresh();
    expect(t.link(t.id, "acme/app#5")?.reviewHead).toBe("c");
    t.push(5, "d");
    t.github.setState("acme/app", 5, "closed");
    await t.refresh();
    expect(t.notes()).toEqual([]);
    t.github.setState("acme/app", 5, "open");
    await t.refresh();
    await waitFor(() => t.statusOf(t.id) === "idle", "reopened review");
    expect(t.notes()[0]).toContain("c -> d");
    t.github.setState("acme/app", 5, "merged");
    await t.refresh();
    expect(t.link(t.id, "acme/app#5")?.reviewHead).toBeUndefined();
    await expect(t.enable(5)).rejects.toThrow(/merged/);
    expect(t.notes()).toHaveLength(1);
    t.backend.shutdown();
  });

  it("cannot opt in dismissed, cross-thread, or implementing links and never restores opt-in on relink", async () => {
    const t = await reviewProject();
    const link = t.link(t.id, "acme/app#5")!;
    const other = await t.start("hello", "local");
    await expect(t.backend.setAutoReview(other, link.id, true)).rejects.toThrow(/Unknown link/);
    await expect(t.enable(5, "false" as unknown as boolean)).rejects.toThrow(/on or off/);
    await t.enable(5);
    t.backend.removeLink(t.id, link.id);
    await expect(t.backend.setAutoReview(t.id, link.id, true)).rejects.toThrow(/linked PR/);
    await t.backend.addLink(t.id, link.ref, "reviewing");
    expect(t.link(t.id, link.ref)?.reviewHead).toBeUndefined();
    await t.enable(5);
    await t.backend.addLink(t.id, link.ref, "implementing", "agent");
    expect(t.link(t.id, link.ref)?.reviewHead).toBeUndefined();
    await expect(t.enable(5)).rejects.toThrow(/reviewing/);
    t.backend.shutdown();
  });

  it("tells a thread about failed checks and new review comments on the PR it implements, once each, when that's on", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true, autoSettleMerged: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    const notes = () => t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE) ? [e.event.text] : []));
    /** Looks at GitHub, then waits for any turn that started to end. */
    const refresh = async () => {
      await t.backend.refreshLinks(id);
      await waitFor(() => t.statusOf(id) === "idle", "the turn");
    };
    // The first status nimis sees (checks running, after the turn that opened it) is where it starts from.
    await refresh();
    expect(t.link(id, ref)?.pr?.checks).toBe("pending");
    expect(notes()).toEqual([]);
    // One check failed, but another still runs: nothing yet.
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "lint", url: null, summary: null }], running: 1 });
    await refresh();
    expect(notes()).toEqual([]);
    // Once it's done, both failures in one note.
    t.github.setStatus("acme/app", number, { failed: [{ name: "lint", url: null, summary: "see other/lib#45" }, { name: "test", url: "https://ci.example/1", summary: "2 tests failed" }], running: 0 });
    await refresh();
    expect(notes()).toHaveLength(1);
    // What CI said isn't taken as something the thread works on.
    expect(t.link(id, "other/lib#45")).toBeUndefined();
    expect(notes()[0]).toContain(`Checks failed on PR ${ref}:\n  - \`lint\`: see other/lib#45\n  - \`test\`: 2 tests failed (https://ci.example/1)`);
    // Unchanged: nothing more, even after the turn the note started looked at GitHub again.
    await refresh();
    expect(notes()).toHaveLength(1);
    // The same checks failing on a new push is news.
    t.github.setStatus("acme/app", number, { head: "c2" });
    await refresh();
    expect(notes()).toHaveLength(2);
    expect(notes()[1]).toContain("`lint`");
    // Review comments and a request for changes.
    t.github.setStatus("acme/app", number, { review: "changes-requested", unresolved: 2 });
    await refresh();
    expect(notes()).toHaveLength(3);
    expect(notes()[2]).toContain(`New review comments on PR ${ref}: a reviewer requested changes; 2 new unresolved review threads.`);
    // Fewer unresolved comments isn't news.
    t.github.setStatus("acme/app", number, { unresolved: 1 });
    await refresh();
    expect(notes()).toHaveLength(3);
    t.backend.shutdown();
  });

  it("doesn't tell a thread about a PR's failures and comments from before nimis first saw them", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("hello");
    t.github.put("acme/app", {
      kind: "github-pr",
      number: 5,
      title: "Already failing",
      state: "open",
      status: { head: "a", checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0, review: "changes-requested", unresolved: 3 },
    });
    await t.backend.addLink(id, "acme/app#5", "implementing");
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.pr).toMatchObject({ checks: "failing", review: "changes-requested", unresolved: 3 });
    expect(users()).toBe(before);
    // What changes from there is news.
    t.github.setStatus("acme/app", 5, { unresolved: 4 });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });

  it("doesn't tell a thread about a PR nimis only guessed it implements, until someone says it does", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "A colleague's", state: "open", status: { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0 } });
    const id = await t.start("this broke our build, fixes #7", "local");
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#7")).toMatchObject({ role: "implementing", source: "auto", pr: { unresolved: 0 } });
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    t.github.setStatus("acme/app", 7, { unresolved: 2 });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#7")?.pr?.unresolved).toBe(2);
    expect(users()).toBe(before);
    // Marked as implementing by the user: news from then on.
    t.backend.setLinkRole(id, t.link(id, "acme/app#7")!.id, "implementing");
    t.github.setStatus("acme/app", 7, { unresolved: 3 });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });

  it("doesn't let a note jump ahead of a paused queue", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    // Stopped with a message queued: the queue waits for the user.
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    t.github.setStatus("acme/app", number, { review: "changes-requested" });
    await t.backend.refreshLinks(id);
    expect(users()).toBe(before);
    expect(t.statusOf(id)).toBe("idle");
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.getQueue(id).items.length === 0, "the queue");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the note's turn");
    expect(t.backend.getEvents(id).some((e) => e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE))).toBe(true);
    t.backend.shutdown();
  });

  it("doesn't tell a thread about PRs it's reviewing, and doesn't wake a snoozed one", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    t.backend.setLinkRole(id, t.link(id, ref)!.id, "reviewing");
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.checks).toBe("failing");
    expect(users()).toBe(before);
    // Implementing again. The review waits until wake.
    t.backend.setLinkRole(id, t.link(id, ref)!.id, "implementing");
    t.backend.snoozeThread(id, 60);
    t.github.setStatus("acme/app", number, { review: "changes-requested" });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before);
    expect(t.thread(id)!.snoozedUntil).not.toBeNull();
    t.backend.unsnoozeThread(id);
    await waitFor(() => users() === before + 1, "deferred review");
    t.backend.shutdown();
  });

  it("doesn't tell a thread taken back from settled about what happened while it was settled", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true, autoSettleMerged: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    await t.backend.settleThread(id);
    t.github.setStatus("acme/app", number, { review: "changes-requested", unresolved: 3, checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    t.backend.unsettleThread(id);
    await t.backend.refreshLinks(id);
    // Seen now, as where things start from.
    expect(t.link(id, ref)?.pr).toMatchObject({ review: "changes-requested", unresolved: 3 });
    expect(users()).toBe(before);
    // What happens from here on is news again.
    t.github.setStatus("acme/app", number, { unresolved: 4 });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });

  it("shows a PR's new status while its thread can't take a note, and tells it later", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const before = users();
    const cwd = t.thread(id)!.cwd;
    rmSync(cwd, { recursive: true, force: true });
    t.github.setStatus("acme/app", number, { review: "changes-requested" });
    await t.backend.refreshLinks(id);
    // The chip shows it at once; the thread hears about it once it can.
    expect(t.link(id, ref)?.pr?.review).toBe("changes-requested");
    expect(users()).toBe(before);
    t.github.setStatus("acme/app", number, { unresolved: 2 });
    await t.backend.refreshLinks(id);
    expect(users()).toBe(before);
    // Removed and added back meanwhile: it starts afresh, so there's nothing to tell.
    const linkId = t.link(id, ref)!.id;
    t.backend.removeLink(id, linkId);
    await t.backend.addLink(id, ref);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.unresolved).toBe(2);
    t.github.setStatus("acme/app", number, { unresolved: 3 });
    await t.backend.refreshLinks(id);
    mkdirSync(cwd);
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    const notes = t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE) ? [e.event.text] : []));
    // One note, with what happened since the link was added back.
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(": 1 new unresolved review thread.");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    expect(users()).toBe(before + 1);
    t.backend.shutdown();
  });
});

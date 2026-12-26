import { describe, expect, it, vi } from "vitest";
import { buildItems } from "../renderer/src/timelineItems";
import type { RunnerHooks } from "./runner";
import { FakeRunner } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { holdNextTurn, makeBackend, sh, waitFor } from "../test/helpers";
import { Backend } from "./backend";
import { GitHubUnavailable } from "./github";
import { threadLinkFor } from "../renderer/src/linkView";
import { ghProject } from "../test/ghProject";

describe("auto-settle", () => {
  it("settles a thread when a poll sees its PR merged, and records why", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const pr = t.thread(id)!.links[0];
    // gh pr create's link is open from the start.
    expect(pr).toMatchObject({ kind: "github-pr", role: "implementing", state: "open" });
    const { number } = t.pr(id);
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).not.toBeNull();
    expect(t.settledBy(id)).toEqual([[`${pr.ref} merged`]]);
    expect(buildItems(t.backend.getEvents(id)).at(-1)).toMatchObject({ kind: "auto-settled", links: [{ ref: pr.ref, state: "merged" }] });
    // Taking it back doesn't settle it again: nothing new happened to its PR.
    const sessions = t.runnersCreated();
    await t.send(id, "hello again");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toHaveLength(1);
    // Settling stopped the session, like settling by hand does, so the reply started a new one.
    expect(t.runnersCreated()).toBe(sessions + 1);
    t.backend.shutdown();
  });

  it("doesn't settle a thread taken back after its PR was merged while it was settled", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.settleThread(id);
    // Merged while settled, when nimis wasn't checking.
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, ref)?.state).toBe("open");
    t.backend.unsettleThread(id);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps waiting for GitHub to answer after an unsettle, however long that takes", async () => {
    let clock = Date.now();
    const t = await ghProject({ now: () => clock });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.settleThread(id);
    t.github.setState("acme/app", number, "merged");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.github.failWith = new Error("error connecting to api.github.com");
    t.backend.unsettleThread(id);
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.state).toBe("open");
    // GitHub answers once the back-off is over: the merge it reports still happened while settled.
    t.github.failWith = null;
    clock += 5 * 60_000;
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("waits for a thread's background command to end before settling it for a merged PR", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // "slow" keeps the command running well past the check below.
    await t.send(id, "run a slow command in the background");
    expect(t.backend.liveTasks()[id]?.otherTasks).toBe(1);
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks(id);
    // Settling would stop the session, and the command with it.
    expect(t.thread(id)!.settledAt).toBeNull();
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle once the command is reported");
    expect(t.results(id)).toHaveLength(3);
    t.backend.shutdown();
  });

  it.each([false, true])("settles a thread for a PR merged during a turn that a restart cut off, once it's resumed and done (snoozed %s)", async (snoozed) => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    if (snoozed) t.backend.snoozeThread(id, 60);
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    await t.backend.shutdown();

    const next = await makeBackend(t.dir, { github: t.github });
    const settled = () => next.thread(id)!.settledAt !== null;
    // Still to be resumed: it isn't done yet.
    await next.backend.refreshLinks();
    expect(settled()).toBe(false);
    await next.backend.resumeInterrupted();
    if (snoozed) {
      await waitFor(() => next.statusOf(id) === "idle", "the resumed turn");
      expect(settled()).toBe(false);
      next.backend.unsnoozeThread(id);
    }
    await waitFor(settled, "the thread to settle");
    expect(next.eventKinds(id).filter((kind) => kind === "auto-settled")).toHaveLength(1);
    next.backend.shutdown();
  });

  it("doesn't settle a thread as Nimis quits, with a sub-agent's approval still open", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    t.backend["trackTask"](id, { kind: "task", change: "started", taskId: "job", background: true });
    const { hooks } = t.runners.at(-1) as unknown as { hooks: RunnerHooks };
    void hooks.requestApproval("Bash", { command: "ls" }, "toolu_ls", undefined, new AbortController().signal);
    expect(t.statusOf(id)).toBe("awaiting-approval");
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    expect(next.thread(id)!.settledAt).toBeNull();
    expect(next.eventKinds(id)).not.toContain("auto-settled");
    next.backend.shutdown();
  });

  it("settles a thread whose PR was merged after a notice about its conflicts", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    const { ref, number } = t.pr(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks();
    expect(t.backend.getEvents(id).at(-1)!.event).toMatchObject({ kind: "error", text: expect.stringContaining(`Paused conflict resolution for ${ref}`) });
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).not.toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread cut off on an update from GitHub, which isn't resumed", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    await t.backend.shutdown();
    t.store.appendEvent(id, { kind: "user", text: "New issue", uuid: "gone", fromUpdates: true, watchUpdates: [{ github: "GitHub acme/app: new issue #5", warning: true }] } as never);
    t.store.updateThread(id, { status: "running" });
    t.github.setState("acme/app", t.pr(id).number, "merged");
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    expect(next.store.lastTurnGone(id)).toBe(true);
    next.store.appendEvent(id, { kind: "error", text: "Only a notice." });
    await next.backend.refreshLinks();
    expect(next.thread(id)!.links.map((l) => l.state)).toEqual(["merged"]);
    expect(next.thread(id)!.settledAt).toBeNull();
    next.backend.shutdown();
  });

  it("doesn't settle a stopped thread after a restart once its queued message is removed", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.backend.sendMessage(id, "next");
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    // Seen merged after the stop: the queued message is all that keeps it from being checked.
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    next.backend.removeQueuedMessage(next.backend.getQueue(id).items[0].id);
    await next.backend.refreshLinks();
    expect(next.thread(id)!.settledAt).toBeNull();
    next.backend.shutdown();
  });

  it.each([true, false])("asks GitHub again after a restart before settling a thread for a closed PR (reopened %s)", async (reopened) => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // With automatic linking off, only the PR's own number is asked about.
    await t.backend.updateSettings({ autoLink: false });
    await t.backend.refreshLinks();
    holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    const { ref, number } = t.pr(id);
    t.github.setState("acme/app", number, "closed");
    await t.backend.refreshLinks();
    expect(t.link(id, ref)?.state).toBe("closed");
    await t.backend.shutdown();
    if (reopened) t.github.setState("acme/app", number, "open");
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    await waitFor(() => next.statusOf(id) === "idle", "the resumed turn");
    await next.backend.refreshLinks();
    expect(next.thread(id)!.settledAt === null).toBe(reopened);
    next.backend.shutdown();
  });

  it("doesn't settle a thread after a restart for a merge it was no longer waiting on", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks();
    const release = holdNextTurn(t.runners.at(-1)!);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    // Stopped by the user: it needs a look.
    await t.backend.interruptThread(id);
    release();
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.refreshLinks();
    expect(next.thread(id)!.settledAt).toBeNull();
    next.backend.shutdown();
  });

  it("settles a thread taken back from settled for a merge seen after that, as when a reply merges it", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await waitFor(() => t.github.queries.length > 0, "the check after the turn");
    await t.backend.settleThread(id);
    t.github.queries.length = 0;
    // Replying takes it back; the check that starts then finds the PR still open, and the turn merges it.
    t.backend.sendMessage(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle again");
    expect(t.github.queries[0]).toMatchObject({ numbers: [t.pr(id).number], heads: [] });
    expect(t.settledBy(id)).toEqual([[`${t.pr(id).ref} merged`]]);
    t.backend.shutdown();
  });

  it("checks reopened threads before a queued full refresh, even behind a slow answer", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.settleThread(id);
    const other = await t.start("other");
    await t.backend.refreshLinks(other);
    t.github.queries.length = 0;
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    const slow = t.backend.refreshLinks(other);
    await waitFor(() => t.github.queries.length > 0, "the slow check to start");
    void t.backend.refreshLinks();
    t.backend.unsettleThread(id);
    t.github.hold = null;
    release();
    await slow;
    expect(t.github.queries[1]).toMatchObject({ numbers: [t.pr(id).number], heads: [] });
    expect(t.github.queries[2]?.heads).toContain(t.thread(id)!.branch);
    t.backend.shutdown();
  });

  it("doesn't let a slow answer from before a merge undo the merge the thread saw meanwhile", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await waitFor(() => t.github.queries.length > 0, "the check after the turn");
    const { ref } = t.pr(id);
    const states: (string | null)[] = [];
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    // Asked while the PR is open; the answer is held back.
    const slow = t.backend.refreshLinks();
    await waitFor(() => t.github.queries.length > 1, "the slow check to start");
    t.backend.sendMessage(id, "mergepr");
    await waitFor(() => t.link(id, ref)?.state === "merged", "the merge to show");
    const watch = t.events.length;
    release();
    t.github.hold = null;
    await slow;
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    for (const e of t.events.slice(watch)) if (e.type === "thread-updated" && e.thread.id === id) states.push(threadLinkFor(ref, e.thread.links)?.state ?? null);
    expect(states).not.toContain("open");
    expect(t.settledBy(id)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("settles from a merge the thread's own tool output showed, even when GitHub can't be asked", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    t.github.failWith = new GitHubUnavailable("gh isn't installed");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.backend.sendMessage(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(id)).toEqual([[`${ref} merged`]]);
    // `gh pr view` showed it merged mid-turn, but the thread was settled only once the turn was over.
    const events = t.backend.getEvents(id);
    const settledAt = events.findIndex((e) => e.event.kind === "auto-settled");
    const lastResult = events.findLastIndex((e) => e.event.kind === "turn-end");
    expect(lastResult).toBeGreaterThan(-1);
    expect(settledAt).toBeGreaterThan(lastResult);
    expect(t.results(id)).toHaveLength(2);
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("doesn't settle when the turn that saw the merge was stopped or failed", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const stopped = await t.start("fix PR #1", "local");
    const failed = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    // Both turns are still going when the merges are seen: only Stop ends the first, and the second is held.
    t.runners[0]["timeScale"] = 1000;
    const release = holdNextTurn(t.runners[1]);
    t.backend.sendMessage(stopped, "slow");
    t.backend.sendMessage(failed, "fail");
    await waitFor(() => t.statusOf(stopped) === "running" && t.statusOf(failed) === "running", "the turns");
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    await t.backend.refreshLinks();
    release();
    await t.backend.interruptThread(stopped);
    await waitFor(() => t.statusOf(stopped) === "idle" && t.statusOf(failed) === "error", "the turns to end");
    await t.backend.refreshLinks();
    expect(t.thread(stopped)!.settledAt).toBeNull();
    expect(t.thread(failed)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread whose session crashed, or that the user wrote to, after the merge was seen", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const crashed = await t.start("fix PR #1", "local");
    const written = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    t.backend.sendMessage(crashed, "slow crash");
    t.backend.sendMessage(written, "slow");
    await waitFor(() => t.statusOf(crashed) === "running" && t.statusOf(written) === "running", "the turns");
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    await t.backend.refreshLinks();
    // A follow-up while it works says it isn't done.
    t.backend.sendMessage(written, "and one more thing");
    await waitFor(() => t.statusOf(crashed) === "error" && t.results(written).length === 3 && t.statusOf(written) === "idle", "the turns to end");
    await t.backend.refreshLinks();
    expect(t.thread(crashed)!.settledAt).toBeNull();
    expect(t.thread(written)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle when the check after a stopped or failed turn is what sees the merge", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const stopped = await t.start("fix PR #1", "local");
    const failed = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    t.backend.sendMessage(stopped, "slow");
    t.backend.sendMessage(failed, "fail");
    await waitFor(() => t.statusOf(stopped) === "running", "the turn");
    // Merged on GitHub mid-turn, unseen until the check after the turn.
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    await t.backend.interruptThread(stopped);
    await waitFor(() => t.statusOf(stopped) === "idle" && t.statusOf(failed) === "error", "the turns to end");
    await t.backend.refreshLinks();
    expect(t.link(stopped, "acme/app#1")?.state).toBe("merged");
    expect(t.link(failed, "acme/app#2")?.state).toBe("merged");
    expect(t.thread(stopped)!.settledAt).toBeNull();
    expect(t.thread(failed)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("settles a thread that was stopped once a later turn ends well, including a follow-up queued before the stop", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    await t.backend.interruptThread(id);
    await waitFor(() => t.statusOf(id) === "idle", "the turn to stop");
    await t.send(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    // Stopped with a follow-up queued: the Stop pauses the queue, so the PR merged meanwhile doesn't
    // settle the thread until the user lets the follow-up go and its turn ends well.
    const queued = await t.start("openpr");
    const { number } = t.pr(queued);
    t.backend.sendMessage(queued, "slow");
    await waitFor(() => t.statusOf(queued) === "running", "the turn");
    t.backend.sendMessage(queued, "slow, then more");
    expect(t.queued(queued)).toEqual(["slow, then more"]);
    await t.backend.interruptThread(queued, { pauseQueue: true });
    await waitFor(() => t.results(queued).length === 2 && t.statusOf(queued) === "idle", "the stopped turn");
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(queued, t.pr(queued).ref)?.state).toBe("merged");
    await new Promise((r) => setTimeout(r, 50));
    expect(t.thread(queued)!.settledAt).toBeNull();
    t.backend.resumeQueue(queued);
    await waitFor(() => t.thread(queued)!.settledAt !== null, "the thread to settle after its follow-up");
    expect(t.results(queued)).toHaveLength(3);
    t.backend.shutdown();
  });

  it("follows a branch PR that's reopened after being closed, and settles when it's merged", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    t.github.setState("acme/app", number, "closed");
    await t.backend.refreshLinks();
    expect(t.settledBy(id)).toEqual([[`${ref} closed`]]);
    t.backend.unsettleThread(id);
    t.github.setState("acme/app", number, "open");
    await t.backend.refreshLinks();
    expect(t.link(id, ref)?.state).toBe("open");
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks();
    expect(t.settledBy(id)).toEqual([[`${ref} closed`], [`${ref} merged`]]);
    t.backend.shutdown();
  });

  it("counts a PR opened after an unsettle, while GitHub hasn't answered about the older links", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-issue", number: 1, title: "Bug", state: "open" });
    const id = await t.start("fix issue #1");
    await t.backend.refreshLinks();
    await t.backend.settleThread(id);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.github.failWith = new Error("error connecting to api.github.com");
    t.backend.unsettleThread(id);
    await t.send(id, "openpr");
    await t.send(id, "mergepr");
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("runs a check asked for while another is in flight", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("other/lib", { kind: "github-pr", number: 5, title: "Five", state: "open" });
    const one = await t.start("review PR #1", "local");
    const other = await t.start("review other/lib#5", "local");
    await t.backend.refreshLinks();
    t.github.put("other/lib", { kind: "github-pr", number: 5, title: "Five, renamed", state: "open" });
    let release!: () => void;
    t.github.hold = new Promise((r) => (release = r));
    const queries = t.github.queries.length;
    const first = t.backend.refreshLinks(one);
    await waitFor(() => t.github.queries.length > queries, "the first check");
    const second = t.backend.refreshLinks(other);
    release();
    t.github.hold = null;
    await Promise.all([first, second]);
    expect(t.link(other, "other/lib#5")?.title).toBe("Five, renamed");
    t.backend.shutdown();
  });

  it("checks only the thread whose turn ended", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const one = await t.start("review PR #1", "local");
    const other = await t.start("review other/lib#5", "local");
    t.github.queries.length = 0;
    await t.send(other, "hello");
    await waitFor(() => t.github.queries.length > 0, "the check after the turn");
    await t.backend.refreshLinks(other);
    expect(t.github.queries.map((q) => q.repo)).toEqual(["other/lib", "other/lib"]);
    expect(t.link(one, "acme/app#1")?.title).toBe("One");
    t.backend.shutdown();
  });

  it("skips numbers GitHub can't have, so they don't stop the repository's other links being checked", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("hello", "local");
    await t.backend.addLink(id, "acme/app#0");
    await t.backend.addLink(id, "acme/app#99999999999");
    await t.backend.addLink(id, "#1");
    t.github.queries.length = 0;
    await t.backend.refreshLinks(id);
    expect(t.github.queries.map((q) => q.numbers)).toEqual([[1]]);
    expect(t.link(id, "acme/app#1")?.title).toBe("One");
    t.backend.shutdown();
  });

  it("catches up on PRs merged while nimis was closed, as it starts", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    const id = await t.start("fix PR #1", "local");
    const cutOff = await t.start("fix PR #2", "local");
    await t.backend.refreshLinks();
    t.backend.shutdown();
    // nimis quit partway through this one's turn, which needs a look before it's settled.
    t.store.updateThread(cutOff, { status: "running" });
    t.github.setState("acme/app", 1, "merged");
    t.github.setState("acme/app", 2, "merged");
    // A long interval, so only the check at startup can see it.
    const restarted = new Backend(t.store, () => {}, (th, hooks) => new FakeRunner(th, hooks, { timeScale: 0.02 }), new FakeTitler({ timeScale: 0.02, costUsd: 0 }), t.github, {
      sweepIntervalMs: 0,
      githubPollIntervalMs: 60_000,
    });
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(id)).toEqual([["acme/app#1 merged"]]);
    await waitFor(() => t.link(cutOff, "acme/app#2")?.state === "merged", "the other thread's check");
    expect(t.thread(cutOff)!.settledAt).toBeNull();
    restarted.shutdown();
  });

  it("settles when the thread's agent merges or closes its PR, once the turn ends", async () => {
    const t = await ghProject();
    const merged = await t.start("openpr");
    await t.send(merged, "mergepr");
    await waitFor(() => t.thread(merged)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(merged)).toEqual([[`${t.pr(merged).ref} merged`]]);
    // The row comes after the turn that merged it.
    expect(t.eventKinds(merged).slice(-2)).toEqual(["turn-end", "auto-settled"]);
    const closed = await t.start("openpr");
    await t.send(closed, "closepr");
    await waitFor(() => t.thread(closed)!.settledAt !== null, "the thread to settle");
    expect(t.settledBy(closed)[0][0]).toMatch(/ closed$/);
    t.backend.shutdown();
  });

  it("doesn't settle for a PR that was already merged when it was linked", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Old", state: "merged" });
    const id = await t.start("fix PR #7", "local");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#7")).toMatchObject({ kind: "github-pr", role: "implementing", state: "merged" });
    expect(t.thread(id)!.settledAt).toBeNull();
    // Nor for a branch PR found already merged.
    const branchy = await t.start();
    const pr = t.github.openPr(t.thread(branchy)!.branch!, "Done elsewhere");
    t.github.setState("acme/app", pr.number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(branchy, `acme/app#${pr.number}`)?.state).toBe("merged");
    expect(t.thread(branchy)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("waits until every PR is done, and ignores issues", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    t.github.put("acme/app", { kind: "github-pr", number: 2, title: "Two", state: "open" });
    t.github.put("acme/app", { kind: "github-issue", number: 3, title: "Bug", state: "open" });
    const id = await t.start("PRs #1 and #2 fix issue #3", "local");
    await t.backend.refreshLinks();
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    // #1's merge was dropped while #2 was open: removing #2 doesn't settle the thread for it.
    t.backend.removeLink(id, t.link(id, "acme/app#2")!.id);
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    await t.backend.addLink(id, "#2");
    await t.backend.refreshLinks();
    t.github.setState("acme/app", 2, "closed");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).not.toBeNull();
    // The issue is still open; only PRs count.
    expect(t.settledBy(id)).toEqual([["acme/app#1 merged", "acme/app#2 closed"]]);
    t.backend.shutdown();
  });

  it("doesn't settle a thread whose session ended partway through a turn", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // An approval holds the turn open however long the setup below takes; a timed one can end first.
    await t.backend.setPermissionMode(id, "auto");
    t.backend.sendMessage(id, "use a tool");
    await waitFor(() => t.statusOf(id) === "awaiting-approval", "the turn to wait on an approval");
    // A locked worktree is clean, so the delete stops the session, but git refuses to remove it.
    sh(t.clone, "worktree", "lock", t.thread(id)!.worktreePath!);
    await expect(t.backend.deleteThread(id, true)).rejects.toThrow(/thread was kept/);
    expect(t.statusOf(id)).toBe("idle");
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("settles a thread whose PR was merged while it worked as its turn ends, without calling the user over", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    // Held, since checking its PR can outlast a "slow" turn on a busy machine.
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    const before = t.events.length;
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    release();
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    await new Promise((r) => setTimeout(r, 20));
    expect(t.events.slice(before).some((e) => e.type === "thread-attention")).toBe(false);
    expect(t.thread(id)!.attentionAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread while a message waits in its queue, and settles it once that turn ends", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.backend.sendMessage(id, "one more thing");
    const [queued] = t.backend.getQueue(id).items;
    // Held in an editor, so it's still queued when the turn ends and the thread is idle.
    t.backend.updateQueuedMessage(queued.id, { editor: "e", editing: true });
    t.github.setState("acme/app", t.pr(id).number, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    await waitFor(() => t.statusOf(id) === "idle", "the slow turn");
    await t.backend.refreshLinks();
    expect(t.queued(id)).toEqual(["one more thing"]);
    expect(t.thread(id)!.settledAt).toBeNull();
    // Let go, it's sent; the thread settles once its turn ends.
    t.backend.updateQueuedMessage(queued.id, { editor: "e", editing: false });
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle");
    expect(t.backend.getEvents(id).flatMap((e) => (e.event.kind === "user" ? [e.event.text] : [])).at(-1)).toBe("one more thing");
    expect(t.queued(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("waits for a busy thread's turn, or an approval, to end before settling it", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("fix PR #1", "local", "auto");
    await t.backend.refreshLinks();
    // A turn waiting for an approval.
    t.backend.sendMessage(id, "tool");
    await waitFor(() => t.statusOf(id) === "awaiting-approval", "the approval");
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#1")?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, true);
    await waitFor(() => t.thread(id)!.settledAt !== null, "the thread to settle after its turn");
    expect(t.results(id).at(-1)).toMatchObject({ kind: "turn-end", ok: true });
    t.backend.shutdown();
  });


  it("drops a waiting settle when the thread is settled and taken back meanwhile", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("fix PR #1", "local");
    await t.backend.refreshLinks();
    // Only settling ends this turn.
    t.runners[0]["timeScale"] = 1000;
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the turn");
    t.github.setState("acme/app", 1, "merged");
    await t.backend.refreshLinks();
    await t.backend.settleThread(id);
    t.backend.unsettleThread(id);
    await t.send(id, "hello again");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("only updates states with automatic settling off", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ autoSettleMerged: false });
    const id = await t.start("openpr");
    await t.send(id, "mergepr");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.links[0].state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it("doesn't settle a thread when a PR it's only reviewing is merged or closed", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("review PR #1", "local");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#1")).toMatchObject({ role: "reviewing", state: "open" });
    t.github.setState("acme/app", 1, "closed");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#1")?.state).toBe("closed");
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("keeps a thread active when it has another open PR to review", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Other", state: "open" });
    const id = await t.start("openpr");
    await t.send(id, "review PR #7");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#7")).toMatchObject({ role: "reviewing", state: "open" });
    await t.send(id, "mergepr");
    await t.backend.refreshLinks();
    expect(t.link(id, t.pr(id).ref)?.state).toBe("merged");
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  it("follows a thread's own auto-settle choice over the setting", async () => {
    const t = await ghProject();
    // Off for this thread, with the setting on.
    const off = await t.start("openpr");
    t.backend.setAutoSettle(off, false);
    expect(t.thread(off)!.autoSettle).toBe(false);
    await t.send(off, "mergepr");
    await t.backend.refreshLinks();
    expect(t.thread(off)!.links[0].state).toBe("merged");
    expect(t.thread(off)!.settledAt).toBeNull();
    // On for this thread, with the setting off.
    await t.backend.updateSettings({ autoSettleMerged: false });
    const on = await t.start("openpr");
    t.backend.setAutoSettle(on, true);
    await t.send(on, "mergepr");
    await t.backend.refreshLinks();
    await waitFor(() => t.thread(on)!.settledAt !== null, "the thread to settle");
    expect(t.thread(on)!.autoSettle).toBe(true);
    // Matching the setting goes back to following it.
    t.backend.setAutoSettle(on, false);
    expect(t.thread(on)!.autoSettle).toBeNull();
    expect(() => t.backend.setAutoSettle(on, "yes" as unknown as boolean)).toThrow();
    t.backend.shutdown();
  });

  it("doesn't take a reviewing PR's close as the moment to settle, after its implementing PR was merged unsettled", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 7, title: "Other", state: "open" });
    const id = await t.start("openpr");
    await t.send(id, "review PR #7");
    await t.backend.refreshLinks();
    // Its own PR is merged while auto-settle is off for it.
    t.backend.setAutoSettle(id, false);
    await t.send(id, "mergepr");
    await t.backend.refreshLinks();
    expect(t.thread(id)!.settledAt).toBeNull();
    // Back on: the reviewed PR closing isn't a merge of its own work.
    t.backend.setAutoSettle(id, true);
    t.github.setState("acme/app", 7, "closed");
    await t.backend.refreshLinks();
    expect(t.link(id, "acme/app#7")).toMatchObject({ role: "reviewing", state: "closed" });
    expect(t.thread(id)!.settledAt).toBeNull();
    expect(t.settledBy(id)).toEqual([]);
    t.backend.shutdown();
  });

  // How long it backs off, and what it logs, is up to GitHubAsker (see github.test.ts).
  it("backs off a repository GitHub can't be asked about, and everything when gh can't be used", async () => {
    let clock = Date.now();
    const t = await ghProject({ now: () => clock });
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("review PR #1", "local");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    t.github.failWith = new Error("error connecting to api.github.com");
    t.github.queries.length = 0;
    await t.backend.refreshLinks();
    await t.backend.refreshLinks(id);
    expect(t.github.queries).toHaveLength(1);
    clock += 5 * 60_000;
    t.github.failWith = null;
    await t.backend.refreshLinks();
    expect(t.github.queries).toHaveLength(2);
    expect(t.link(id, "acme/app#1")?.title).toBe("One");
    // gh missing or logged out: nothing is asked for a while.
    t.github.failWith = new GitHubUnavailable("gh isn't installed");
    await t.backend.refreshLinks();
    await t.backend.refreshLinks(id);
    expect(t.github.queries).toHaveLength(3);
    warn.mockRestore();
    t.backend.shutdown();
  });

  it("checks on a timer when one is set, and stops when nimis quits", async () => {
    const t = await ghProject({ githubPollIntervalMs: 30 });
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open" });
    const id = await t.start("fix PR #1", "local");
    await waitFor(() => t.link(id, "acme/app#1")?.title === "One", "a check");
    // The check after the first turn filled that in; a merge while the thread sits idle is seen by the timer.
    await new Promise((r) => setTimeout(r, 50));
    t.github.setState("acme/app", 1, "merged");
    await waitFor(() => t.thread(id)!.settledAt !== null, "a timed check to settle the thread");
    t.backend.shutdown();
    const count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 150));
    expect(t.github.queries.length).toBe(count);
  });

  it("checks a thread's links more often while its PR's checks run or its conflicts aren't worked out, and only that thread's", async () => {
    const t = await ghProject({ githubPollIntervalMs: 60_000, githubBusyPollIntervalMs: 20 });
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    t.github.put("other/lib", { kind: "github-issue", number: 2, title: "Elsewhere", state: "open" });
    const id = await t.start("review PR #1", "local");
    const other = await t.start("see other/lib#2", "local");
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.running === 1 && t.link(other, "other/lib#2")?.title === "Elsewhere", "the checks after the turns");
    // Checks running: the timer looks again soon, at that thread's repository only.
    t.github.queries.length = 0;
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.checks === "passing", "a quick timed check");
    expect(t.github.queries.map((q) => q.repo)).not.toContain("other/lib");
    // Settled: back to the usual interval.
    await new Promise((r) => setTimeout(r, 60));
    let count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(t.github.queries.length).toBe(count);
    // The base moved on and GitHub is working out conflicts again (the link keeps the last answer): quick again, once nimis looks.
    t.github.setStatus("acme/app", 1, { conflicts: null });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#1")?.pr?.conflicts).toBe(false);
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.conflicts === true, "a quick timed check");
    await new Promise((r) => setTimeout(r, 60));
    count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(t.github.queries.length).toBe(count);
    t.backend.shutdown();
  });

  it("checks less often, and no PR more often, while little of the GraphQL rate limit is left", async () => {
    const t = await ghProject({ githubPollIntervalMs: 40, githubBusyPollIntervalMs: 10, githubLowQuotaPollIntervalMs: 1500 });
    const status = { head: "a", checks: "pending" as const, failed: [], running: 1, review: null, unresolved: 0, conflicts: false };
    t.github.put("acme/app", { kind: "github-pr", number: 1, title: "One", state: "open", status });
    t.github.rateLimit = { remaining: 500, resetAt: Date.now() + 60_000 };
    const id = await t.start("review PR #1", "local");
    await waitFor(() => t.link(id, "acme/app#1")?.pr?.running === 1, "a check");
    // Its checks run, but the timer waits the long interval, not the quick or usual one.
    await new Promise((r) => setTimeout(r, 30));
    const count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 250));
    expect(t.github.queries.length).toBe(count);
    // Plenty left again: back to quick looks once the timer next looks.
    t.github.rateLimit = { remaining: 4500, resetAt: Date.now() + 60_000 };
    await waitFor(() => t.github.queries.length > count, "the long interval to end", 4000);
    const after = t.github.queries.length;
    await waitFor(() => t.github.queries.length >= after + 3, "quick looks again", 500);
    t.backend.shutdown();
  });
});

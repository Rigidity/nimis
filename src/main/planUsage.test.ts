import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeRunner, type FakeRunnerOptions, resetFakeUsage } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { makeProject, waitFor } from "../test/helpers";
import { Backend } from "./backend";
import { Store } from "./db";
import { type Calibration, withoutReadings } from "./usage";

describe("plan usage", () => {
  beforeEach(resetFakeUsage); // so no window resets partway through a test

  function turnSnapshots(backend: Backend, threadId: string) {
    return backend.getEvents(threadId).flatMap(({ event }, index, events) => {
      if (event.kind !== "turn-end" || event.agent) return [];
      const previous = events[index - 1]?.event;
      return [previous?.kind === "usage" ? previous : null];
    });
  }

  it("records usage at the end of each turn and keeps it across restarts", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");

    const usage = t.backend.getUsage().claude;
    expect(usage?.windows.map((w) => w.id)).toEqual(["five_hour", "seven_day"]);
    expect(t.events).toContainEqual({ type: "usage-updated", provider: "claude", usage });
    // The usage event comes just before the result it belongs to.
    expect(t.eventKinds(thread.id).slice(-2)).toEqual(["usage", "turn-end"]);
    const snapshot = t.backend.getEvents(thread.id).at(-2)?.event;
    // The turn keeps usage as it stood, without the readings the meter tells the pace from.
    expect(usage?.windows[0].readings).toHaveLength(1);
    expect(snapshot).toMatchObject({ usage: withoutReadings(usage!) });

    expect(new Backend(t.store, () => {}).getUsage()).toEqual({ claude: usage });
  });

  /** Runs four turns on one thread, enough for the fake's 5-hour window to be calibrated. Each waits for naming to finish, as its cost counts too. */
  async function calibrated(fake: FakeRunnerOptions = {}) {
    const t = await makeProject({ fake });
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    const settled = (turns: number) =>
      waitFor(() => t.results(thread.id).length === turns && t.statusOf(thread.id) === "idle" && !t.backend.titlingThreads().includes(thread.id), "the turn and its naming");
    await settled(1);
    for (let i = 0; i < 3; i++) {
      t.backend.sendMessage(thread.id, `more ${i}`);
      await settled(i + 2);
    }
    const sharesOf = (backend: Backend) => turnSnapshots(backend, thread.id).map(snapshot => snapshot?.shares ?? {});
    return { ...t, thread, sharesOf };
  }

  it("estimates each turn's share of the limit once it has learned how usage tracks cost", async () => {
    const t = await calibrated();
    const shares = t.sharesOf(t.backend);
    // The fake's 5-hour usage rises 4 points per $0.01 turn: an anchor, two samples, then an estimate.
    expect(shares.slice(0, 2)).toEqual([{}, {}]);
    expect(shares.at(-1)?.five_hour).toBeCloseTo(0.04);
  });

  it("keeps what it learned across a restart", async () => {
    const t = await calibrated();
    const restarted = new Backend(t.store, () => {}, (thread, hooks) => new FakeRunner(thread, hooks, { timeScale: 0.02 }));
    restarted.sendMessage(t.thread.id, "after the restart");
    await waitFor(() => t.results(t.thread.id).length === 5 && t.statusOf(t.thread.id) === "idle", "the turn");
    expect(t.sharesOf(restarted).at(-1)?.five_hour).toBeCloseTo(0.04);
  });

  it("works out a turn's cost from the session's running total when the CLI doesn't report it", async () => {
    const t = await calibrated({ turnCost: false });
    expect(t.sharesOf(t.backend).at(-1)?.five_hour).toBeCloseTo(0.04);
    // A new session's running total starts again, so its first turn's cost is unknown: no estimate.
    t.backend.sendMessage(t.thread.id, "crash");
    await waitFor(() => t.statusOf(t.thread.id) === "error", "the crash");
    t.backend.sendMessage(t.thread.id, "hello again");
    await waitFor(() => t.results(t.thread.id).length === 5 && t.statusOf(t.thread.id) === "idle", "the new session's turn");
    expect(t.sharesOf(t.backend).at(-1)).toEqual({});
  });

  const calibrationOf = (t: { store: Store }) => t.store.getValue<Calibration>("planUsageCalibration")!;

  it("keeps counting when a turn is cut off without a result, by a crash or a quit", async () => {
    const t = await calibrated();
    const before = calibrationOf(t);
    expect(before.five_hour.anchor).not.toBeNull();
    t.backend.sendMessage(t.thread.id, "crash");
    await waitFor(() => t.statusOf(t.thread.id) === "error", "the crash");
    expect(calibrationOf(t).five_hour).toMatchObject({ anchor: before.five_hour.anchor, samples: before.five_hour.samples });
    t.store.updateThread(t.thread.id, { status: "running" }); // as a quit mid-turn leaves it
    new Backend(t.store, () => {});
    expect(calibrationOf(t).five_hour).toMatchObject({ anchor: before.five_hour.anchor, samples: before.five_hour.samples });
  });

  /** A project whose account has reported plan usage, through one finished thread. */
  async function onPlan(options: Parameters<typeof makeProject>[0] = {}) {
    const t = await makeProject(options);
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.statusOf(first.id) === "idle", "the first thread's turn");
    expect(t.backend.getUsage()).not.toBeNull();
    const usageOf = (threadId: string) => turnSnapshots(t.backend, threadId).map(snapshot => snapshot?.usage ?? null);
    return { ...t, first, usageOf };
  }

  it("stamps a turn that moved no limit by a whole point with usage as last reported", async () => {
    const t = await onPlan();
    t.backend.sendMessage(t.first.id, "quiet please");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the quiet turn");
    const shown = withoutReadings(t.backend.getUsage().claude!);
    expect(t.usageOf(t.first.id)).toEqual([shown, shown]);
  });

  it("stamps a limit that has reset since the last report as empty", async () => {
    const t = await onPlan();
    const fiveHour = t.backend.getUsage().claude!.windows.find((w) => w.id === "five_hour")!;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(fiveHour.resetsAt! + 1000);
      t.backend.sendMessage(t.first.id, "quiet please");
      await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the quiet turn");
    } finally {
      vi.useRealTimers();
    }
    expect(t.usageOf(t.first.id).at(-1)?.windows.find((w) => w.id === "five_hour")?.utilization).toBe(0);
  });

  it("doesn't stamp a thread whose session never reported usage, as on an API key", async () => {
    const t = await onPlan();
    const other = await t.backend.createThread({ projectId: t.project.id, prompt: "quiet", workspace: "local" });
    await waitFor(() => t.statusOf(other.id) === "idle", "the other thread's turn");
    expect(t.eventKinds(other.id)).not.toContain("usage");
    expect(t.usageOf(other.id)).toEqual([null]);
    // Nor does it count toward calibration: what an API key session spends isn't plan usage.
    expect(calibrationOf(t).five_hour.cost).toBe(0);
  });

  describe("title calls", () => {
    /** On a plan with a title model whose calls cost $1, once the first thread is named. */
    async function titledOnPlan() {
      const t = await onPlan({ titler: new FakeTitler({ timeScale: 0.02, costUsd: 1 }) });
      const named = async (id: string) => waitFor(() => !t.backend.titlingThreads().includes(id) && t.statusOf(id) === "idle", "naming to finish");
      await named(t.first.id);
      return { ...t, named };
    }

    it("count their cost toward calibration, since they use the same plan", async () => {
      const t = await titledOnPlan();
      const before = calibrationOf(t).five_hour.cost;
      expect(before).toBeGreaterThanOrEqual(1);
      t.backend.sendMessage(t.first.id, "quiet please");
      await t.named(t.first.id);
      expect(calibrationOf(t).five_hour.cost - before).toBeCloseTo(0.01);
    });

    it("leave the count as it was when they fail", async () => {
      const t = await titledOnPlan();
      t.backend.sendMessage(t.first.id, "quiet notitle");
      await waitFor(() => t.results(t.first.id).length === 2, "the quiet turn");
      await t.named(t.first.id);
      const before = calibrationOf(t);
      await expect(t.backend.regenerateTitle(t.first.id)).rejects.toThrow("fake title model failed");
      expect(calibrationOf(t)).toEqual(before);
    });

    describe("for headlines", () => {
      /** On a plan, with the assistant's headlines written by a model whose calls cost $1, and no titles. */
      async function headlinesOnPlan() {
        const titler = new FakeTitler({ timeScale: 0.02, costUsd: 1, headlines: true });
        const t = await onPlan({ titler });
        await t.backend.updateSettings({ autoTitle: false });
        const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
        // Its first turn reports usage, so its headline calls count.
        t.backend.sendMessage(id, "hello");
        await waitFor(() => titler.headlineRequests.length === 1 && t.thread(id)?.headline?.source === "model", "the first headline");
        return { ...t, titler, assistant: id };
      }

      it("count their cost toward calibration too", async () => {
        const t = await headlinesOnPlan();
        const before = calibrationOf(t).five_hour.cost;
        t.backend.sendMessage(t.assistant, "quiet please");
        await waitFor(() => t.titler.headlineRequests.length === 2 && t.thread(t.assistant)?.headline?.text === "Model: You said: quiet please", "the second headline");
        expect(calibrationOf(t).five_hour.cost - before).toBeCloseTo(1.01);
        // One that fails leaves only what its turn cost.
        t.backend.sendMessage(t.assistant, "quiet noheadline");
        await waitFor(() => t.titler.headlineRequests.length === 3 && !t.backend["headlineCalls"].size && t.statusOf(t.assistant) === "idle", "the failed headline");
        expect(calibrationOf(t).five_hour.cost - before).toBeCloseTo(1.02);
      });

      it("count a spoken brief's cost too", async () => {
        const t = await headlinesOnPlan();
        t.backend.sendMessage(t.assistant, "quiet long");
        await waitFor(() => t.titler.headlineRequests.length === 2 && !t.backend["headlineCalls"].size && t.statusOf(t.assistant) === "idle", "the long reply");
        const before = calibrationOf(t).five_hour.cost;
        expect(await t.backend.spokenBrief(t.assistant, t.thread(t.assistant)!.headline!.seq)).not.toBeNull();
        expect(calibrationOf(t).five_hour.cost - before).toBeCloseTo(1);
      });
    });

    it("don't count for a thread whose session never reported usage", async () => {
      const t = await titledOnPlan();
      const before = calibrationOf(t).five_hour.cost;
      const other = await t.backend.createThread({ projectId: t.project.id, prompt: "quiet", workspace: "local" });
      await t.named(other.id);
      expect(t.thread(other.id)?.titleSource).toBe("auto");
      expect(calibrationOf(t).five_hour.cost).toBe(before);
    });
  });

  it("forgets that a session reported once it ends, so a new session has to report again", async () => {
    const t = await onPlan();
    t.backend.sendMessage(t.first.id, "crash");
    await waitFor(() => t.statusOf(t.first.id) === "error", "the crash");
    t.backend.sendMessage(t.first.id, "quiet");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the new session's turn");
    expect(t.usageOf(t.first.id)).toEqual([withoutReadings(t.backend.getUsage().claude!), null]);
  });

  it("takes a sample while another plan session's turn is in flight, and counts that one's cost when it ends", async () => {
    const t = await onPlan();
    // A second plan session, then held at an approval so its next turn stays in flight.
    const waiting = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
    // And named, which is plan usage of its own.
    await waitFor(() => t.statusOf(waiting.id) === "idle" && !t.backend.titlingThreads().length, "its first turn");
    const { samples } = calibrationOf(t).five_hour;
    t.backend.sendMessage(waiting.id, "use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    t.backend.sendMessage(t.first.id, "hello again");
    await waitFor(() => t.results(t.first.id).length === 2 && t.statusOf(t.first.id) === "idle", "the turn");
    expect(calibrationOf(t).five_hour.samples).toHaveLength(samples.length + 1);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false, "no");
    await waitFor(() => t.results(waiting.id).length === 2 && t.statusOf(waiting.id) === "idle", "the waiting turn");
    expect(calibrationOf(t).five_hour.samples).toHaveLength(samples.length + 2);
  });

  describe("usage history", () => {
    it("records each turn's cost and its estimated share of each limit on a plan", async () => {
      const t = await makeProject();
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the turn");
      const [turn] = t.backend.getUsageHistory(0);
      expect(turn).toMatchObject({ threadId: thread.id, projectId: t.project.id, threadExists: true, projectName: t.project.name, shares: {} });
      expect(turn.costUsd).toBeCloseTo(0.01);
      expect(t.backend.getUsageHistory(turn.at + 1)).toEqual([]);
    });

    it("records an API key session's turns with their cost and no shares", async () => {
      const t = await makeProject({ fake: { plan: false, turnCost: false } });
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the first turn");
      t.backend.sendMessage(thread.id, "again");
      await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
      const turns = t.backend.getUsageHistory(0);
      // Each turn's own cost, from the rise in the session's running total.
      expect(turns.map((u) => [u.shares, Math.round(u.costUsd * 100)])).toEqual([
        [null, 1],
        [null, 1],
      ]);
    });

    it("records the same calibrated share in usage history and the turn’s usage event", async () => {
      const t = await calibrated();
      const turns = t.backend.getUsageHistory(0);
      expect(turns).toHaveLength(4);
      expect(turns.at(-1)?.shares?.five_hour).toBeCloseTo(0.04);
      expect(turns.map((u) => u.shares)).toEqual(t.sharesOf(t.backend));
    });

    it("leaves out a turn whose cost isn't known", async () => {
      const t = await makeProject({ fake: { turnCost: false } });
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the first turn");
      t.backend.sendMessage(thread.id, "again");
      await waitFor(() => t.results(thread.id).length === 2 && t.statusOf(thread.id) === "idle", "the second turn");
      t.backend.sendMessage(thread.id, "crash");
      await waitFor(() => t.statusOf(thread.id) === "error", "the crash");
      // A new session's running total starts again, below what the thread had spent: its first turn's cost is unknown.
      t.backend.sendMessage(thread.id, "hello again");
      await waitFor(() => t.results(thread.id).length === 3 && t.statusOf(thread.id) === "idle", "the new session's turn");
      expect(t.backend.getUsageHistory(0)).toHaveLength(2);
    });

    it("keeps a thread's history once it's deleted, under its final title", async () => {
      const t = await makeProject();
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local" });
      await waitFor(() => t.results(thread.id).length === 1 && t.statusOf(thread.id) === "idle", "the turn");
      await t.backend.renameThread(thread.id, "Renamed after the turn");
      const title = t.thread(thread.id)!.title;
      expect(title).toBe("Renamed after the turn");
      await t.backend.deleteThread(thread.id, false);
      expect(t.backend.getUsageHistory(0)).toMatchObject([{ threadId: thread.id, threadTitle: title, threadExists: false }]);
      await t.backend.removeProject(t.project.id);
      expect(t.backend.getUsageHistory(0)).toMatchObject([{ threadId: thread.id, projectName: null }]);
    });
  });
});

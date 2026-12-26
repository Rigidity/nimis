import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parseThreadNews } from "../renderer/src/parseThreadNews";
import { holdNextTurn, makeBackend, waitFor } from "../test/helpers";
import { watchNoteLines } from "@shared/watchNote";
import { nimisMcp } from "./mcp";
import { watchLine } from "./watches";
import { describeInput } from "../renderer/src/turnTrigger";
import { setUp, sleep } from "../test/watching";

describe("delegated PR follow-up", () => {
  const events = ["finished", "failed", "stopped", "needs-input", "pr"];
  const ref = "acme/app#1";
  async function assigned(assistant: boolean | "nested" | "voice" = false, now?: () => number) {
    const t = await setUp(20, now);
    let parent = t.self;
    if (assistant === true || assistant === "voice") {
      parent = (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id;
      t.backend.sendMessage(parent, "hello");
      await waitFor(() => t.idle(parent), "assistant ready");
    }
    if (assistant === "nested" || assistant === "voice") {
      parent = (await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "coordinate" }, parent)).id;
      await waitFor(() => t.idle(parent), "coordinator ready");
    }
    const worker = (await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" }, parent)).id;
    await waitFor(() => t.results(worker).length === 1 && t.idle(worker), "handoff");
    for (const number of [1, 2]) {
      const status = { head: "abc", checks: "pending" as const, running: 1, failed: [], unresolved: 0, review: null, conflicts: false };
      t.github.put("acme/app", { kind: "github-pr", number, title: "Change", state: "open", status });
      await t.backend.addLink(worker, "acme/app#" + number, "implementing");
    }
    const refresh = () => t.backend.refreshLinks(worker);
    await refresh();
    const watch = (options = {}) => t.call("watch_thread", { threadId: worker, events, followPr: ref, ...options }, parent);
    const result = await watch();
    expect(result.error, result.text).toBe(false);
    return { ...t, parent, worker, watch, refresh };
  }

  it("uses the idle coordinator once when a delegated watch omits CI and never exceeds a cancelled worker budget", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    const reminders = (id: string) => t.backend.getEvents(id).filter(e => e.event.kind === "user" && e.event.text.includes("No readiness decision"));
    const pass = async (head: string) => {
      t.github.setStatus("acme/app", 1, { head, checks: "passing", running: 0 });
      await t.refresh();
      now += 60_001;
      await t.refresh();
    };
    await pass("abc");
    await waitFor(() => t.idle(t.parent), "lead idle");
    await t.refresh();
    expect(reminders(t.parent)).toHaveLength(1);
    expect(reminders(t.worker)).toEqual([]);
    t.backend.unwatchThread(t.parent, t.worker);
    await pass("new");
    expect(reminders(t.worker)).toEqual([]);
    expect(reminders(t.parent)).toHaveLength(1);
  });

  it.each([true, false])("private feedback cancels previous automatic follow-up (assistant %s)", async assistant => {
    const t = await assigned(assistant);
    const item = t.backend.listPrAssignments().find(w => w.ownerId === t.parent && w.pr === ref)!;
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.respondDecision({ kind: "changes", text: "Change the label", target: {
      id: item.id, pr: ref, updatedAt: item.updatedAt, worker: t.worker, workerAt: t.thread(t.worker)!.updatedAt, head: "abc",
    } });
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it.each(["parent", "worker"] as const)("requires a fresh baseline before renewing delegation after %s reopens", async endpoint => {
    const t = await assigned();
    const id = t[endpoint];
    await t.backend.settleThread(id);
    let release!: () => void;
    t.github.hold = new Promise(resolve => { release = resolve; });
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    t.backend.unsettleThread(id);
    if (endpoint === "parent") {
      t.backend.sendMessage(id, "resume");
      await waitFor(() => t.results(id).length === 2 && t.idle(id), "parent ready");
    }
    expect((await t.watch()).text).toContain("successful PR refresh");
    expect(t.backend.unwatchThread(t.parent, t.worker)).toBe(true);
    expect((await t.watch()).text).toContain("successful PR refresh");
    release();
    await t.refresh();
    const result = await t.watch();
    expect(result.error, result.text).toBe(false);
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it.each([false, true])("keeps routine reports local, escalates the retry limit (assistant=%s)", async assistant => {
    const t = await assigned(assistant);
    const { worker, parent, github, refresh } = t;
    github.setStatus("acme/app", 2, { conflicts: true, unresolved: 2 });
    await refresh();
    expect(t.userTexts(worker)).toHaveLength(1);
    await waitFor(() => t.notes(parent).length === 1 && t.idle(parent), "other PR conflict");
    await t.watch({ verbosePr: "acme/app#2" });
    for (const [i, change] of [
      { review: "changes-requested" as const }, { checks: "failing" as const, running: 0 }, { unresolved: 1 },
    ].entries()) {
      github.setStatus("acme/app", 1, change);
      await refresh();
      await waitFor(() => t.results(worker).length === i + 2 && t.idle(worker), "automatic turn");
      const update = t.userTexts(worker).at(-1);
      expect(update).toContain("retest and follow repository review guidance");
      expect(update).toContain("continue the user's requested work");
      expect(update).not.toMatch(/respect holds|never merge|push within|infer approval/i);
      if (!i) {
        expect((await t.watch()).error).toBe(false);
        expect(JSON.parse((await t.call("get_thread", { threadId: worker }, parent)).text).prFollowUp)
          .toEqual({ parent, ref, remaining: 2, continueOnPass: false });
      }
      await refresh();
    }
    await sleep(60);
    expect(t.notes(parent)).toHaveLength(1);
    expect(t.userTexts(worker)).toHaveLength(4);
    github.setStatus("acme/app", 1, { unresolved: 2 });
    await refresh();
    await waitFor(() => t.notes(parent).length === 2, "escalation");
    expect(parseThreadNews(t.notes(parent)[1])?.[0].status).toBe("Needs follow-up");
    expect(JSON.parse((await t.call("get_thread", { threadId: worker }, parent)).text).prFollowUp).toBeUndefined();
    t.backend.shutdown();
  });

  it("coalesces busy transitions, resumes on requested passing checks once and scopes verbose watches", async () => {
    const t = await assigned();
    const { worker, parent, github, refresh } = t;
    await t.watch({ continueOnPass: true, verbosePr: ref, events: [...events, "pr-ci"] });
    github.setStatus("acme/app", 2, { running: 0, checks: "passing" });
    github.setStatus("acme/app", 1, { unresolved: 1 });
    await refresh();
    github.setStatus("acme/app", 1, { running: 0, checks: "failing" });
    await refresh();
    expect(t.queued(worker)).toEqual([]);
    github.setStatus("acme/app", 1, { checks: "passing" });
    await refresh();
    await waitFor(() => t.idle(worker), "idle");
    await refresh();
    await waitFor(() => t.results(worker).length === 3 && t.idle(worker), "pass");
    expect(t.userTexts(worker)[2]).toContain("checks passed");
    expect(t.backend.prFollowUp(worker)?.continueOnPass).toBe(false);
    await waitFor(() => t.notes(parent).some(n => n.includes("CI rollup passing")), "verbose");
    // Either the verbose CI report or the passing follow-up can get there first.
    expect(t.store.getValue("readyReminder:" + ref + ":abc")).toBe(worker);
    expect(t.notes(parent).join("")).not.toContain("app#2 at");
    github.setStatus("acme/app", 1, { head: "next" });
    await refresh();
    expect(t.userTexts(worker)).toHaveLength(3);
    t.backend.shutdown();
  });


  it.each(["unwatch", "delete"])("keeps nested assignments when a parent leaves (%s)", async action => {
    const t = await assigned("nested");
    if (action === "unwatch") t.backend.unwatchThread(t.self, t.parent);
    else await t.backend.deleteThread(t.self, false);
    expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(3);
    expect(t.store.claimConflict("acme/app#3", "separate")).toBe(true);
    t.backend.shutdown();
  });

  it.each([true, false])("stops paid follow-up on a direct stop (assistant %s)", async assistant => {
    const t = await assigned(assistant);
    t.backend.sendUserMessage(t.parent, "slow ship this PR");
    expect((await t.watch()).error).toBe(false);
    expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(3);
    t.backend.sendUserMessage(t.parent, "Stop shipping " + ref + " and pause conflict resolution on that PR.");
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    expect((await t.watch()).error).toBe(true);
    // No follow-up may overtake queued user input. Once processed the stop remains scoped.
    expect((await t.watch({ followPr: "acme/app#2" })).error).toBe(true);
    await waitFor(() => t.idle(t.parent) && !t.backend.getQueue(t.parent).items.length, "stop processed");
    t.backend.sendUserMessage(t.parent, "slow check the other PR");
    expect((await t.watch({ followPr: "acme/app#2" })).error).toBe(false);
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("requires all escalation events and preserves the previous watch on rejection", async () => {
    const t = await assigned();
    for (const omitted of events) {
      expect((await t.watch({ events: events.filter(e => e !== omitted) })).error).toBe(true);
      expect(t.backend.watchesOf(t.worker).watchedBy).toEqual([{ threadId: t.parent, events }]);
      expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(3);
    }
    t.backend.shutdown();
  });

  it("waits for a parent approval without spending a turn or queuing the failure", async () => {
    const t = await assigned();
    const controller = new AbortController();
    const request = t.backend["requestApproval"](t.parent, "Read", {}, "approval", undefined, controller.signal);
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    expect(t.queued(t.worker)).toEqual([]);
    expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(3);
    controller.abort();
    await request;
    await t.refresh();
    await waitFor(() => t.results(t.worker).length === 2 && t.idle(t.worker), "failure handled");
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(2);
    t.backend.shutdown();
  });

  it.each(["parent", "worker"] as const)("waits for known mergeability after %s reopens without delaying reviews", async endpoint => {
    const t = await assigned();
    const id = t[endpoint];
    const other = await t.start();
    t.backend.watchThread(other, t.worker, ["pr"]);
    await t.backend.settleThread(id);
    t.github.setStatus("acme/app", 1, { conflicts: null });
    t.backend.unsettleThread(id);
    if (endpoint === "parent") {
      t.backend.sendMessage(id, "resume");
      await waitFor(() => t.results(id).length === 2 && t.idle(id), "parent ready");
    }
    await t.refresh();
    expect((await t.watch({ verbosePr: ref })).error).toBe(false);
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.results(t.worker).length === 2 && t.idle(t.worker), "review while unknown");
    t.github.setStatus("acme/app", 1, { conflicts: true });
    if (endpoint === "parent") {
      // Number lookup answers first. Branch ownership is checked on the next poll.
      const link = t.thread(t.worker)!.links.find(l => l.ref === ref)!;
      t.store.saveLink({ ...t.store.getLink(link.id)!, source: "auto" });
      t.store.updateThread(t.worker, { branch: "topic" });
      t.github.get("acme/app", 1)!.head = "topic";
      await t.backend.refreshLinks(t.worker, true);
      await waitFor(() => t.notes(other).length === 1 && t.idle(other), "active watcher sees conflict");
    }
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.notes(t.parent).join(" ")).not.toContain("now conflicts");
    t.github.setStatus("acme/app", 1, { conflicts: false });
    await t.refresh();
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.refresh();
    // No verified head and base. A followPr route cannot authorize conflict work.
    expect(t.userTexts(t.worker)).toHaveLength(2);
    await waitFor(() => t.notes(t.parent).some(n => n.includes("now conflicts")), "future conflict");
    await waitFor(() => t.notes(other).length === (endpoint === "parent" ? 2 : 1), "other watcher sees future conflict");
    t.backend.shutdown();
  });

  it.each(["before", "during"])("remembers a rerun requested %s a blocked review update", async when => {
    const t = await assigned();
    t.github.setStatus("acme/app", 1, { running: 0, checks: "passing" });
    await t.refresh();
    if (when === "before") expect((await t.watch({ continueOnPass: true })).error).toBe(false);
    const controller = new AbortController();
    const request = t.backend["requestApproval"](t.parent, "Read", {}, "approval", undefined, controller.signal);
    t.github.setStatus("acme/app", 1, { running: 1, checks: "pending", unresolved: 1 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    controller.abort();
    await request;
    if (when === "during") expect((await t.watch({ continueOnPass: true })).error).toBe(false);
    t.github.setStatus("acme/app", 1, { running: 0, checks: "passing", unresolved: 0 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.userTexts(t.worker)[1]).toContain("checks passed");
    expect(t.backend.prFollowUp(t.worker)?.continueOnPass).toBe(false);
    t.backend.shutdown();
  });

  it("continues once after a requested same-head rerun passes again", async () => {
    const t = await assigned();
    const refresh = async (running: number) => {
      t.github.setStatus("acme/app", 1, { running, checks: running ? "pending" : "passing" });
      await t.refresh();
    };
    await refresh(0);
    await refresh(1);
    expect((await t.watch({ continueOnPass: true })).error).toBe(false);
    await refresh(0);
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.userTexts(t.worker)[1]).toContain("checks passed");
    expect(t.userTexts(t.worker)[1]).toContain("No readiness decision");
    await waitFor(() => t.idle(t.worker), "continuation done");
    await refresh(1);
    await refresh(0);
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.backend.prFollowUp(t.worker)?.continueOnPass).toBe(false);
    t.backend.shutdown();
  });

  it.each([false, true])("drops the old pass deadline when continuation is disabled (blocked=%s)", async blocked => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    expect((await t.watch({ continueOnPass: true })).error).toBe(false);
    if (blocked) {
      const controller = new AbortController();
      const request = t.backend["requestApproval"](t.parent, "Read", {}, "approval", undefined, controller.signal);
      t.github.setStatus("acme/app", 1, { running: 0, checks: "passing" });
      await t.refresh();
      expect(t.userTexts(t.worker)).toHaveLength(1);
      controller.abort();
      await request;
    }
    expect((await t.watch({ continueOnPass: false })).error).toBe(false);
    now += 60 * 60_000;
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    t.backend.shutdown();
  });

  it("escalates when the first refresh after sleep reports a late pass", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.watch({ continueOnPass: true });
    now += 60 * 60_000;
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it.each(["nested", "voice"] as const)("withdraws nested assignments on a %s hold", async source => {
    const t = await assigned(source);
    if (source === "voice") await t.backend.askAssistant("pause conflict resolution");
    else await t.backend.sendUserMessage(t.self, "pause conflict resolution");
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("keeps nested follow-up when discussing a hold, but cancels it on a direct command", async () => {
    const t = await assigned("nested");
    t.backend.sendUserMessage(t.self, 'What does "pause conflict resolution" do?');
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.sendUserMessage(t.self, "Stop shipping for future requests only. Keep current work going.");
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.sendUserMessage(t.self, "pause conflict resolution");
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it.each(["message", "edit", "agent edit"])("withdraws nested delegation on a hold via %s", async source => {
    const t = await assigned("nested");
    const sender = await t.start();
    if (source === "message") {
      expect((await t.call("send_message", { threadId: t.self, text: "pause conflict resolution" }, sender)).error).toBe(false);
    } else {
      t.backend.sendMessage(t.self, "slow");
      const queued = t.backend.sendAgentMessage(t.self, "progress", sender)!;
      if (source === "edit") t.backend.updateQueuedMessage(queued.messageId, { editor: "e", text: "pause conflict resolution" });
      else t.backend.changeAgentQueue(sender, { ...queued, threadId: t.self, revision: queued.revision! }, { kind: "edit", text: "pause conflict resolution" });
    }
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it("blocks follow-up throughout a permission change", async () => {
    const t = await assigned();
    let finish!: () => void;
    vi.spyOn(t.runners.at(-1)!, "setPermissionMode").mockImplementationOnce(mode => new Promise<typeof mode>(resolve => { finish = () => resolve(mode); }));
    const changing = t.backend.setPermissionMode(t.worker, "bypassPermissions");
    const result = await t.watch();
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    finish();
    await changing;
    expect(result.error).toBe(true);
    expect(t.userTexts(t.worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it.each(["worker", "parent"] as const)("refuses follow-up while the %s is being stopped", async endpoint => {
    const t = await assigned();
    const id = t[endpoint];
    const runner = t.runners[t.runnerThreads.findIndex(r => r.id === id)];
    // Only Stop ends this turn, and the stop takes until it's released.
    runner["timeScale"] = 1000;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const interrupt = runner.interrupt.bind(runner);
    vi.spyOn(runner, "interrupt").mockImplementationOnce(async (...args) => { await held; return interrupt(...args); });
    // News, since a message would already end the follow-up.
    t.backend["watchDelivery"].deliverWatchNews(id, [watchLine(t.thread(t.self)!, { kind: "finished", lastReply: "slow waiting" })]);
    await waitFor(() => t.statusOf(id) === "running", "turn");
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    if (endpoint === "parent") expect(t.backend.followLeadState(id)).not.toBeNull();
    const stopping = t.backend.interruptThread(id);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    if (endpoint === "worker") expect(await t.watch()).toMatchObject({ error: true, text: expect.stringContaining("Worker unavailable. Reason: stopping") });
    // What a paired desktop hears of the lead.
    else expect(t.backend.followLeadState(id)).toBeNull();
    release();
    await stopping;
    t.backend.shutdown();
  });

  it.each(["worker", "parent"] as const)("neither assigns nor starts follow-up while the %s switches sessions", async endpoint => {
    const t = await assigned();
    t.backend["options"].findAgent = () => "/fake/agent";
    await t.backend.updateSettings({ providers: ["claude", "codex"] });
    const id = t[endpoint];
    const runner = t.runners[t.runnerThreads.findIndex(r => r.id === id)];
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const stop = runner.stop.bind(runner);
    vi.spyOn(runner, "stop").mockImplementationOnce(async () => { await held; await stop(); });
    const switching = t.backend.switchProvider(id, { provider: "codex", model: "gpt-6-luna" });
    expect(await t.watch()).toMatchObject({ error: true, text: expect.stringContaining("Session switch in progress on " + id) });
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(1);
    expect(t.queued(t.worker)).toEqual([]);
    expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(3);
    release();
    await switching;
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.userTexts(t.worker)[1]).toContain("new review feedback");
    t.backend.shutdown();
  });

  describe.each([true, false])("pending follow-up (assistant %s)", assistant => {
    it("waits for the worker and preserves a custom paid budget", async () => {
      const t = await assigned(assistant);
      await t.watch({ followPr: undefined });
      t.backend.sendMessage(t.worker, "slow report");
      const release = holdNextTurn(t.runners.at(-2)!);
      t.backend.sendMessage(t.parent, "follow the PR");
      const watched = await t.watch({ maxTurns: 6 });
      expect(watched.error, watched.text).toBe(false);
      expect(t.idle(t.worker)).toBe(true);
      await t.watch();
      expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(6);
      release();
      t.backend.shutdown();
    });

    if (!assistant) it.each(["unwatch", "turn end"])("drops paid follow-up during a paired path check on %s", async action => {
      const t = await assigned(assistant);
      t.backend.unwatchThread(t.parent, t.worker);
      const release = holdNextTurn(t.runners.at(-2)!);
      t.backend.sendMessage(t.parent, "follow the PR");
      vi.spyOn(t.backend.desktops, "pairedWatching").mockReturnValue([{ threadId: "remote", device: "other", events: ["finished"] }]);
      let resume!: () => void;
      const read = new Promise<boolean>(resolve => { resume = () => resolve(false); });
      const check = vi.spyOn(t.backend.desktops, "watchCircle").mockReturnValue(read);
      const pending = t.watch();
      await waitFor(() => check.mock.calls.length > 0, "reading watch paths");
      if (action === "unwatch") t.backend.unwatchThread(t.parent, t.worker);
      release();
      if (action === "turn end") await waitFor(() => t.idle(t.parent), "turn ended");
      resume();
      expect((await pending).error).toBe(true);
      expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
      t.backend.shutdown();
    });

    it.each(["unwatch", "replace"])("cannot restore pending paid follow-up after %s", async action => {
      const t = await assigned(assistant);
      await t.watch({ followPr: undefined });
      const releaseParent = holdNextTurn(t.runners.at(-2)!);
      const releaseWorker = holdNextTurn(t.runners.at(-1)!);
      t.backend.sendMessage(t.worker, "still working");
      t.backend.sendMessage(t.parent, "follow the PR");
      const pending = t.watch();
      await waitFor(() => t.backend["watching"]["pendingFollows"].has(t.worker), "waiting for idle");
      if (action === "unwatch") expect(t.backend.unwatchThread(t.parent, t.worker)).toBe(true);
      else expect((await t.watch({ followPr: undefined })).error).toBe(false);
      releaseWorker();
      expect(await pending).toMatchObject({ error: true, text: expect.stringContaining("cancelled or replaced") });
      expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
      releaseParent();
      t.backend.shutdown();
    });

    it.each(["direct", "server"])("drops a pending %s follow request when the watcher turn ends", async path => {
      const t = await assigned(assistant);
      await t.watch({ followPr: undefined });
      const release = holdNextTurn(t.runners.at(-1)!);
      t.backend.sendMessage(t.worker, "still working");
      t.backend.sendMessage(t.parent, "follow the PR");
      const input = { threadId: t.worker, events, followPr: ref };
      const mcp = nimisMcp(t.backend, t.parent);
      const result = path === "direct" ? mcp.call("watch_thread", input)
        : mcp.server().tools.find(tool => tool.name === "watch_thread")!.run(input);
      await waitFor(() => t.idle(t.parent), "watcher finished");
      release();
      expect((await result).isError).toBe(true);
      expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
      t.backend.shutdown();
    });
  });

  it.each([true, false])("spends a custom budget across restart and stops at zero (assistant %s)", async assistant => {
    const t = await assigned(assistant);
    const { worker, github } = t;
    await t.watch({ followPr: undefined });
    expect((await t.watch({ maxTurns: 5 })).error).toBe(false);
    github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "first fix");
    expect(t.backend.prFollowUp(worker)?.remaining).toBe(4);
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { github });
    try {
      expect(u.backend.prFollowUp(worker)?.remaining).toBe(4);
      for (let i = 2; i <= 5; i++) {
        github.setStatus("acme/app", 1, { unresolved: i });
        await u.backend.refreshLinks(worker);
        await waitFor(() => u.results(worker).length === i + 1 && u.statusOf(worker) === "idle", "fix " + i);
        expect(u.backend.prFollowUp(worker)?.remaining).toBe(5 - i);
      }
      github.setStatus("acme/app", 1, { unresolved: 6 });
      await u.backend.refreshLinks(worker);
      expect(u.backend.prFollowUp(worker)).toBeUndefined();
      expect(u.results(worker)).toHaveLength(6);
    } finally {
      u.backend.shutdown();
    }
  });

  it("keeps following after an ordinary turn that comes after a routine one, also across a restart", async () => {
    const t = await assigned();
    const { worker, github } = t;
    github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "routine turn");
    const other = await t.start();
    t.backend["watchDelivery"].deliverWatchNews(worker, [watchLine(t.thread(other)!, { kind: "finished", lastReply: "reviewed" })]);
    await waitFor(() => t.results(worker).length === 3 && t.idle(worker), "ordinary turn");
    await waitFor(() => t.notes(t.parent).length === 1 && t.idle(t.parent), "its report");
    expect(t.backend.prFollowUp(worker)?.remaining).toBe(2);
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { github });
    expect(u.backend.prFollowUp(worker)?.remaining).toBe(2);
    u.backend.shutdown();
  });

  it("can be assigned during a turn whose own queue the user paused, but not to a worker they paused", async () => {
    const t = await assigned();
    t.backend.pauseForUser(t.parent);
    expect(await t.watch()).toMatchObject({ error: false });
    t.backend.pauseForUser(t.worker);
    expect(await t.watch()).toMatchObject({ error: true, text: expect.stringMatching(/paused on/) });
    t.backend.shutdown();
  });

  it("rejects delegation by another watcher without affecting the original route", async () => {
    const t = await assigned();
    const other = await t.start();
    const result = await t.call("watch_thread", { threadId: t.worker, events, followPr: ref }, other);
    expect(result.error).toBe(true);
    expect(t.backend.prFollowUp(t.worker)?.parent).toBe(t.parent);
    t.backend.shutdown();
  });

  it("lets another thread take over follow-up on the user's request, and runs it", async () => {
    const t = await assigned();
    const other = await t.start();
    const result = await t.call("watch_thread", { threadId: t.worker, events, followPr: ref, userRequested: true }, other);
    expect(result.error, result.text).toBe(false);
    expect(result.text).toMatch(/you now own this worker's PR follow-up/);
    expect(t.backend.prFollowUp(t.worker)).toMatchObject({ parent: other, remaining: 3 });
    // It manages its route afterwards without asserting the request again.
    const again = await t.call("watch_thread", { threadId: t.worker, events, followPr: ref, continueOnPass: true }, other);
    expect(again.error, again.text).toBe(false);
    expect(again.text).not.toMatch(/you now own/);
    expect(t.backend.prFollowUp(t.worker)).toMatchObject({ parent: other, remaining: 3, continueOnPass: true });
    // The original parent's own watch, without followPr, leaves the requested route alone.
    expect((await t.watch({ followPr: undefined })).error).toBe(false);
    expect(t.backend.prFollowUp(t.worker)?.parent).toBe(other);
    // Nor can it take the follow-up back unless the user asked it to.
    expect(await t.watch()).toMatchObject({ error: true, text: expect.stringMatching(/because the user asked it to/) });
    expect(t.backend.prFollowUp(t.worker)?.parent).toBe(other);
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.userTexts(t.worker).length === 2, "follow-up turn");
    expect(t.userTexts(t.worker).at(-1)).toContain("new review feedback");
    expect(t.backend.prFollowUp(t.worker)).toMatchObject({ parent: other, remaining: 2 });
    await waitFor(() => t.idle(t.worker), "follow-up done");
    // Its parent takes it back only on the user's request, and says so.
    expect((await t.call("watch_thread", { threadId: t.worker, events, followPr: ref, userRequested: true }, t.parent)).text).toMatch(/you now own this worker's PR follow-up/);
    expect((await t.call("watch_thread", { threadId: t.worker, events, followPr: ref, userRequested: true }, other)).error).toBe(false);
    // Unwatching ends it.
    expect(t.backend.unwatchThread(other, t.worker)).toBe(true);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it("rejects stale delegation after the worker receives a hold", async () => {
    const t = await assigned();
    // At the test pace the lead's "slow" turn lasts about 160ms, which a busy machine can spend before
    // the worker is idle; at full pace (about 8 seconds) it is still running for the stale check.
    t.runners[t.runnerThreads.findIndex(r => r.id === t.parent)]["timeScale"] = 1;
    t.backend.sendMessage(t.parent, "slow");
    await t.backend.sendUserMessage(t.worker, "pause conflict resolution");
    await waitFor(() => t.idle(t.worker), "worker idle");
    expect(t.statusOf(t.parent)).toBe("running");
    expect((await t.watch()).error).toBe(true);
    t.backend.shutdown();
  });

  it("retains an undelivered failure through a pending rerun without repeating delivered failures", async () => {
    const t = await assigned();
    const change = async (running: number) => {
      t.github.setStatus("acme/app", 1, { running, checks: running ? "pending" : "failing" });
      await t.refresh();
    };
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await change(0);
    await change(1);
    await waitFor(() => t.idle(t.worker), "idle");
    await change(0);
    expect(t.userTexts(t.worker).at(-1)).toContain("failed checks");
    const note = t.backend.getEvents(t.worker).findLast(({ event }) => event.kind === "user")!.event as { text: string; fromNimis?: true };
    expect(describeInput(note)).toMatchObject({ kind: "notice", heading: "PR follow-up", rows: [expect.stringMatching(/^https:\/\/github\.com\/acme\/app\/pull\/1 · failed checks$/)], warning: true });
    await waitFor(() => t.idle(t.worker), "failure handled");
    await change(1);
    await change(0);
    expect(t.userTexts(t.worker)).toHaveLength(3);
    t.backend.shutdown();
  });

  it.each([false, true])("prevents a superseded parent from restoring follow-up (steer=%s)", async steer => {
    const t = await assigned();
    t.backend.sendMessage(t.parent, "slow");
    await t.backend.sendUserMessage(t.parent, "pause conflict resolution");
    if (steer) await t.backend.sendQueuedMessage(t.backend.getQueue(t.parent).items[0].id, "steer");
    expect((await t.watch()).error).toBe(true);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it("uses the final branch observation and stays asleep on unrequested passing CI", async () => {
    const t = await assigned();
    t.store.updateThread(t.worker, { branch: "topic" });
    t.github.get("acme/app", 1)!.head = "topic";
    t.github.setStatus("acme/app", 2, { running: 0, checks: "passing" });
    t.github.setStatus("acme/app", 1, { running: 0, checks: "passing", head: "new" });
    const query = t.github.query.bind(t.github);
    vi.spyOn(t.github, "query").mockImplementation(async (...args) => {
      const result = await query(...args);
      if (result.items[1]?.pr) result.items[1].pr = { ...result.items[1].pr, head: "old", checks: "failing", conflicts: null };
      return result;
    });
    await t.refresh();
    expect(t.thread(t.worker)!.links[0].pr?.head).toBe("new");
    expect(t.backend["linkStatus"]["inFlux"].has(t.worker)).toBe(false);
    expect(t.backend.prFollowUp(t.worker)?.remaining).toBe(3);
    expect(t.userTexts(t.worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("alerts the user when an unwatched child encounters a conflict", async () => {
    const t = await assigned();
    t.backend.unwatchThread(t.parent, t.worker);
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.refresh();
    expect(t.events).toContainEqual(expect.objectContaining({ type: "thread-attention", threadId: t.worker, reason: "pr-conflict" }));
    t.backend.shutdown();
  });

  it.each(["create", "send"])("reports a synchronous %s failure and releases the worker", async phase => {
    const t = await assigned();
    const started = Date.now();
    const fail = () => { throw new Error("runner broke"); };
    if (phase === "create") {
      await t.runners.at(-1)!.stop();
      vi.spyOn(t.backend as unknown as { createRunner(): never }, "createRunner").mockImplementationOnce(fail);
    } else vi.spyOn(t.runners.at(-1)!, "send").mockImplementationOnce(fail);
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.notes(t.parent).some(n => n.includes("runner broke")), "failure report");
    expect(t.statusOf(t.worker)).toBe("error");
    expect(t.thread(t.worker)?.activityAt).toBeGreaterThanOrEqual(started);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it.each(["slow work", "run a tool"])("keeps the coordinator active during a watched assignment (%s)", async prompt => {
    const t = await setUp();
    // Not watched for approvals, so the fake coordinator leaves its approval waiting.
    const worker = await t.child(prompt, "auto", ["finished", "failed", "stopped"]);
    await waitFor(() => t.statusOf(worker) === (prompt === "slow work" ? "running" : "awaiting-approval"), "child");
    await expect(t.backend.settleWhenTurnEnds(t.self)).rejects.toThrow(/Pending work/);
    expect(t.thread(t.self)?.settledAt).toBeNull();
    t.backend.shutdown();
  });

  it.each(["blocker", "commentary", "failure"])("recovers a pending automatic %s once across two restarts", async scenario => {
    const t = await assigned();
    if (scenario === "commentary") {
      const append = t.store.appendEvent.bind(t.store);
      vi.spyOn(t.store, "appendEvent").mockImplementation((id, event) =>
        append(id, id === t.worker && event.kind === "reply" ? { ...event, phase: "commentary" } : event));
    } else if (scenario === "failure") {
      vi.spyOn(t.runners.at(-1)!, "send").mockImplementationOnce(() => { throw new Error("runner broke"); });
    } else t.runners.at(-1)!.followUpReply = "Blocked on approval";
    // Simulate exit between saving the result and checking attention.
    t.backend["attentionChecks"].add(t.worker);
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => scenario === "failure" ? t.statusOf(t.worker) === "error" : t.results(t.worker).length === 2 && t.idle(t.worker), "result");
    t.backend.snoozeThread(t.parent, 60);
    expect(t.notes(t.parent)).toEqual([]);
    expect(t.backend["watchDelivery"]["heldNews"]).toHaveLength(0);
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { github: t.github });
    expect(u.backend.prFollowUp(t.worker)).toBeUndefined();
    expect(u.backend["watchDelivery"]["heldNews"]).toHaveLength(1);
    u.backend.shutdown();
    const v = await makeBackend(t.dir, { github: t.github });
    v.backend.unsnoozeThread(t.parent);
    const reports = () => v.backend.getEvents(t.parent).flatMap(({ event }) =>
      event.kind === "user" && watchNoteLines(event.text) ? [event.text] : []);
    await waitFor(() => reports().length > 0, "owner report");
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).not.toContain("PR_FOLLOWING");
    if (scenario !== "commentary") expect(reports()[0]).toContain(scenario === "failure" ? "runner broke" : "Blocked on approval");
    v.backend.shutdown();
  });

  it("preserves held watch reports when an agent tries to archive the watcher", async () => {
    const t = await assigned();
    await t.watch({ followPr: undefined });
    t.backend.snoozeThread(t.parent, 60);
    t.backend.sendMessage(t.worker, "hello");
    await waitFor(() => !!t.store.getValue<unknown[]>("snoozedNews")?.length, "held news");
    await expect(t.backend.settleThread(t.parent, t.worker)).rejects.toThrow(/Pending work/);
    t.backend.unsnoozeThread(t.parent);
    await waitFor(() => t.notes(t.parent).length > 0, "released report");
    t.backend.shutdown();
  });

  it("settles a snoozed watcher with held reports and its worker's PR follow-up when the user asks", async () => {
    const t = await assigned();
    t.backend.snoozeThread(t.parent, 60);
    t.backend.sendMessage(t.worker, "hello");
    await waitFor(() => !!t.store.getValue<unknown[]>("snoozedNews")?.length && t.idle(t.worker), "held news");
    const rewatch = await t.watch();
    expect(rewatch.error, rewatch.text).toBe(false);
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    const caller = await t.start();
    t.backend.sendUserMessage(caller, "slow");
    await waitFor(() => t.statusOf(caller) === "running", "the user's turn");
    const asked = (threadId: string, userRequested?: boolean) => t.call("settle_thread", { threadId, userRequested }, caller);
    expect((await asked(t.parent)).text).toMatch(/Pending work/);
    const held = t.store.getValue<unknown[]>("snoozedNews")!.length;
    const report = await asked(t.parent, true);
    expect(report.error, report.text).toBe(false);
    expect(report.text.split("\n")).toEqual([
      "Settled.",
      "Cleared:",
      `- ${held} undelivered watch update${held === 1 ? "" : "s"} dropped.`,
      `- ${t.thread(t.worker)!.title} (${t.worker})'s follow-up on PR ${ref} for it was cancelled.`,
    ]);
    expect(t.thread(t.parent)?.settledAt).not.toBeNull();
    expect(t.store.getValue<unknown[]>("snoozedNews") ?? []).toEqual([]);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it("settles a PR follow-up worker when the user asks, cancelling its follow-up and leaving its PRs open", async () => {
    const t = await assigned();
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    const caller = await t.start();
    t.backend.sendUserMessage(caller, "slow");
    await waitFor(() => t.statusOf(caller) === "running", "the user's turn");
    expect((await t.call("settle_thread", { threadId: t.worker }, caller)).text).toMatch(/Pending work/);
    const report = await t.call("settle_thread", { threadId: t.worker, userRequested: true }, caller);
    expect(report.error, report.text).toBe(false);
    expect(report.text.split("\n")).toEqual([
      "Settled.",
      "Cleared:",
      `- Its follow-up on PR ${ref} was cancelled.`,
      "Left as is:",
      "- PR acme/app#1 is still open.",
      "- PR acme/app#2 is still open.",
    ]);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    expect(t.thread(t.worker)?.links.map(l => l.state)).toEqual(["open", "open"]);
    t.backend.shutdown();
  });

  it.each([true, false])("goes on following a PR after the user answers its question (idle %s)", async (idle) => {
    const t = await assigned();
    const body = { kind: "question" as const, question: "Which list?", context: "", options: [], recommended: null, why: null, held: "x", carryingOn: null, decided: null };
    const item = t.store.dashboard.add({ body, ...t.backend.dashboard.about(t.thread(t.worker)!) }, Date.now());
    const release = idle ? null : holdNextTurn(t.runners[t.runnerThreads.findIndex((r) => r.id === t.worker)]);
    if (!idle) {
      t.github.setStatus("acme/app", 1, { unresolved: 1 });
      await t.refresh();
      await waitFor(() => t.statusOf(t.worker) === "running", "its turn on the review");
    }
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.dashboard.answer({ id: item.id, revision: 1, choice: null, note: "The short one" });
    release?.();
    await waitFor(() => t.idle(t.worker) && t.store.dashboard.get(item.id)!.answer!.delivery === "sent" && !t.store.listQueue(t.worker).length, "the answer");
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.shutdown();
  });

  it.each([true, false])("goes on following a PR with a question on the dashboard, but tells its coordinator of a new one (new %s)", async (fresh) => {
    const t = await assigned();
    const body = { kind: "question", question: "Which list?", context: "", options: [], recommended: null, why: null, held: "x", carryingOn: null, decided: null } as const;
    const ask = () => t.store.dashboard.add({ body: { ...body, options: [] }, ...t.backend.dashboard.about(t.thread(t.worker)!) }, Date.now());
    if (!fresh) {
      ask();
      await new Promise((resolve) => setTimeout(resolve, 2));
    } else {
      const append = t.store.appendEvent.bind(t.store);
      vi.spyOn(t.store, "appendEvent").mockImplementation((id, event) => {
        if (id === t.worker && event.kind === "reply") ask();
        return append(id, event);
      });
    }
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.results(t.worker).length === 2 && t.idle(t.worker), "the routine turn");
    if (fresh) await waitFor(() => t.notes(t.parent).some((note) => note.includes("It waits for the user's answer on the dashboard")), "the news");
    expect(!!t.backend.prFollowUp(t.worker)).toBe(!fresh);
    if (!fresh) expect(t.notes(t.parent)).toEqual([]);
    t.backend.shutdown();
  });

  it("escalates a routine marker delivered as commentary without a final answer", async () => {
    const t = await assigned();
    const append = t.store.appendEvent.bind(t.store);
    vi.spyOn(t.store, "appendEvent").mockImplementation((id, event) =>
      append(id, id === t.worker && event.kind === "reply" ? { ...event, phase: "commentary" } : event));
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.results(t.worker).length === 2 && t.idle(t.worker), "commentary only");
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    await waitFor(() => t.notes(t.parent).length === 1, "missing final answer");
    expect(t.notes(t.parent)[0]).not.toContain("PR_FOLLOWING");
    t.backend.shutdown();
  });

  it("tells an awake owner of a blocker after a restart, but only once GitHub has answered about its PRs", async () => {
    const t = await assigned();
    t.runners.at(-1)!.followUpReply = "Blocked on approval";
    // Simulate exit between saving the result and checking attention.
    t.backend["attentionChecks"].add(t.worker);
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.results(t.worker).length === 2 && t.idle(t.worker), "result");
    t.backend.shutdown();
    const asked = t.github.queries.length;
    let answer!: () => void;
    t.github.hold = new Promise(resolve => { answer = resolve; });
    const u = await makeBackend(t.dir, { github: t.github });
    const told = () => u.backend.getEvents(t.parent).some(({ event }) => event.kind === "user" && event.text.includes("Blocked on approval"));
    await waitFor(() => t.github.queries.length > asked, "startup's check");
    expect(told()).toBe(false);
    expect(u.queued(t.parent)).toEqual([]);
    answer();
    await waitFor(told, "owner report");
    u.backend.shutdown();
  });

  it.each([false, true])("keeps the automatic handoff before a reviewer report (background=%s)", async background => {
    const t = await assigned();
    const reviewer = await t.start();
    t.backend.watchThread(t.worker, reviewer, ["finished"]);
    for (const runner of t.runners) runner.followUpReply = "Blocked on approval";
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    if (background) {
      t.backend["trackTask"](t.worker, { kind: "task", change: "started", taskId: "test", background: true });
      await waitFor(() => t.results(t.worker).length === 2 && t.idle(t.worker), "foreground finished");
    }
    t.backend["watchDelivery"].deliverWatchNews(t.worker, [watchLine(t.thread(reviewer)!, { kind: "finished", lastReply: "reviewed" })]);
    expect(t.queued(t.worker)).toHaveLength(1);
    if (background) t.backend["trackTask"](t.worker, { kind: "task", change: "ended", taskId: "test", status: "stopped" });
    await waitFor(() => t.results(t.worker).length === 3 && t.idle(t.worker), "review update processed");
    await waitFor(() => t.notes(t.parent).length > 0, "parent report");
    expect(t.notes(t.parent).join(" ")).toContain("Blocked on approval");
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it("keeps blockers visible and ends delegation even if the reply mentions the marker", async () => {
    const t = await assigned();
    t.runners.at(-1)!.followUpReply = "Blocked on approval. Cannot report PR_FOLLOWING";
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.refresh();
    await waitFor(() => t.notes(t.parent).length === 1, "blocker");
    expect(t.notes(t.parent)[0]).toContain("Blocked on approval");
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.github.setStatus("acme/app", 1, { unresolved: 2 });
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    t.backend.shutdown();
  });

  it.each(["open", "closed"] as const)("verifies a settled worker closure when the watcher wakes to %s", async state => {
    const t = await assigned();
    await t.backend.updateSettings({ autoLink: false, autoSettleMerged: true });
    t.backend.snoozeThread(t.parent, 60);
    for (const n of [1, 2]) t.github.setState("acme/app", n, "closed");
    await t.refresh();
    expect(t.thread(t.worker)?.settledAt).not.toBeNull();
    for (const n of [1, 2]) t.github.setState("acme/app", n, state);
    const unavailable = vi.spyOn(t.github, "query").mockResolvedValue({ items: {}, heads: {} });
    t.backend.unsnoozeThread(t.parent);
    await t.refresh();
    await sleep(50);
    expect(t.notes(t.parent)).toEqual([]);
    unavailable.mockRestore();
    await t.refresh();
    await sleep(50);
    expect(t.notes(t.parent)).toHaveLength(state === "closed" ? 1 : 0);
    t.backend.shutdown();
  });

  it("rechecks closed PRs after offline wake before settling or telling the parent", async () => {
    const t = await assigned();
    await t.backend.updateSettings({ autoLink: false, autoSettleMerged: true });
    t.backend.snoozeThread(t.worker, 60);
    for (const n of [1, 2]) t.github.setState("acme/app", n, "closed");
    await t.refresh();
    t.github.setState("acme/app", 1, "open");
    t.github.setState("acme/app", 2, "open");
    const unavailable = vi.spyOn(t.github, "query").mockResolvedValue({ items: {}, heads: {} });
    t.backend.unsnoozeThread(t.worker);
    await t.refresh();
    expect(t.thread(t.worker)?.settledAt).toBeNull();
    unavailable.mockRestore();
    await t.refresh();
    await sleep(50);
    expect(t.thread(t.worker)?.links.map(l => l.state)).toEqual(["open", "open"]);
    expect(t.thread(t.worker)?.settledAt).toBeNull();
    expect(t.notes(t.parent)).toEqual([]);
    t.backend.shutdown();
  });

  it.each([false, true])("defers auto-settlement and parent news until wake (restart=%s)", async restart => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.backend.updateSettings({ autoSettleMerged: true });
    t.backend.snoozeThread(t.worker, 60);
    for (const number of [1, 2]) t.github.setState("acme/app", number, "merged");
    await t.refresh();
    expect(t.thread(t.worker)?.settledAt).toBeNull();
    expect(t.notes(t.parent)).toEqual([]);
    if (restart) t.backend.shutdown();
    const u = restart ? await makeBackend(t.dir, { github: t.github, backend: { now: () => now, snoozeTimer: false } }) : t;
    if (restart) {
      await u.backend.resumeInterrupted();
      now += 60 * 60_000;
      u.backend.wakeSnoozed();
    } else u.backend.unsnoozeThread(t.worker);
    await waitFor(() => !!u.thread(t.worker)?.settledAt, "settlement");
    await waitFor(() => u.backend.getEvents(t.parent).some(({ event }) => event.kind === "user" && event.text.includes("merged")), "merge report");
    u.backend.shutdown();
  });

  it("settles a snoozed thread when its time is up though its session was closed for being idle", async () => {
    let passed = 0;
    const clock = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => clock() + passed);
    onTestFinished(() => void vi.restoreAllMocks());
    const started = Date.now();
    const t = await assigned(false, () => started + passed);
    await t.backend.updateSettings({ autoSettleMerged: true });
    // The fake agent has no process of its own.
    vi.spyOn(t.backend["processes"], "mayRunShell").mockResolvedValue(false);
    const timers = vi.spyOn(globalThis, "setTimeout");
    t.backend.snoozeThread(t.worker, 60);
    const alarm = t.backend["snoozing"]["timer"];
    const wake = timers.mock.calls[timers.mock.results.findIndex((r) => r.value === alarm)];
    timers.mockRestore();
    expect(wake[1]).toBe(60 * 60_000);
    for (const number of [1, 2]) t.github.setState("acme/app", number, "merged");
    await t.refresh();
    const open = () => t.backend["runners"].has(t.worker);
    passed = 29 * 60_000;
    await t.backend["idleSessions"].check();
    expect(open()).toBe(true);
    passed = 31 * 60_000;
    await t.backend["idleSessions"].check();
    expect(open()).toBe(false);
    expect(t.thread(t.worker)).toMatchObject({ settledAt: null, snoozedUntil: started + 60 * 60_000 });
    expect(t.notes(t.parent)).toEqual([]);
    // The same alarm is still set.
    expect(t.backend["snoozing"]["timer"]).toBe(alarm);
    passed = 60 * 60_000;
    (wake[0] as () => void)();
    expect(t.thread(t.worker)!.snoozedUntil).toBeNull();
    await waitFor(() => !!t.thread(t.worker)?.settledAt, "settlement");
    await waitFor(() => t.backend.getEvents(t.parent).some(({ event }) => event.kind === "user" && event.text.includes("merged")), "merge report");
    t.backend.shutdown();
  });

  it("excludes snooze time from delegated follow-up deadlines", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    t.backend.snoozeThread(t.worker, 60);
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.refresh();
    now += 30 * 60_000;
    t.backend.unsnoozeThread(t.worker);
    await t.refresh();
    await t.refresh();
    expect(t.userTexts(t.worker)).toHaveLength(2);
    expect(t.notes(t.parent)).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["parent", "worker"] as const)("excludes time the %s is snoozed from the deadline across a restart", async endpoint => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.watch({ continueOnPass: true });
    now += 10 * 60_000;
    t.backend.snoozeThread(t[endpoint], 120);
    t.backend.shutdown();
    now += 60 * 60_000;
    const u = await makeBackend(t.dir, { github: t.github, backend: { now: () => now } });
    u.backend.unsnoozeThread(t[endpoint]);
    now += 20 * 60_000 - 1;
    await u.backend.refreshLinks(t.worker);
    expect(u.backend.prFollowUp(t.worker)).toBeDefined();
    now++;
    await u.backend.refreshLinks(t.worker);
    expect(u.backend.prFollowUp(t.worker)).toBeUndefined();
    u.backend.shutdown();
  });

  it("counts only awake minutes toward the remaining pass deadline across overlapping snoozes", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.watch({ continueOnPass: true });
    now += 29 * 60_000;
    t.backend.snoozeThread(t.parent, 60);
    now += 10 * 60_000;
    t.backend.snoozeThread(t.worker, 60);
    now += 10 * 60_000;
    t.backend.unsnoozeThread(t.parent);
    await t.refresh();
    now += 10 * 60_000;
    t.backend.unsnoozeThread(t.worker);
    await t.refresh();
    now += 59_999;
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    now++;
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    await waitFor(() => t.notes(t.parent).length === 1, "escalation");
    t.backend.shutdown();
  });

  it("preserves a stalled report through blocked delivery and restart", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.watch({ continueOnPass: true });
    vi.spyOn(t.backend as unknown as { checkUsageStop(): void }, "checkUsageStop").mockImplementation(() => { throw new Error("usage stopped"); });
    now += 31 * 60_000;
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    expect(t.notes(t.parent)).toHaveLength(0);
    expect(t.backend["watchDelivery"]["heldNews"]).toHaveLength(1);
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { github: t.github });
    await u.backend.refreshLinks(t.worker);
    await waitFor(() => u.backend.getEvents(t.parent).some(({ event }) =>
      event.kind === "user" && event.text.includes("needs follow-up")), "recovered escalation");
    u.backend.shutdown();
  });

  it("keeps a busy coordinator eligible for child reports when its own PR merges", async () => {
    const t = await assigned();
    await t.backend.updateSettings({ autoSettleMerged: true });
    t.github.put("acme/app", { kind: "github-pr", number: 3, title: "Other task", state: "open" });
    await t.backend.addLink(t.parent, "acme/app#3", "implementing");
    await t.backend.refreshLinks(t.parent);
    t.backend["trackTask"](t.parent, { kind: "task", change: "started", taskId: "job", background: true });
    t.github.setState("acme/app", 3, "merged");
    await t.backend.refreshLinks(t.parent);
    expect(t.backend["eligibleWatcher"](t.parent)).toBeDefined();
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.shutdown();
  });

  it("reports lost branch ownership from a numbered refresh without spending a follow-up", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    const link = t.thread(t.worker)!.links.find(l => l.ref === ref)!;
    t.store.saveLink({ ...t.store.getLink(link.id)!, source: "auto" });
    await t.backend.updateSettings({ autoLink: false });
    t.github.setStatus("acme/app", 1, { unresolved: 1 });
    await t.backend.refreshLinks(t.worker, true);
    now += 31 * 60_000;
    await t.backend.refreshLinks(t.worker, true);
    await waitFor(() => t.notes(t.parent).some(line => line.includes("needs follow-up")), "stalled route");
    expect(t.results(t.worker)).toHaveLength(1);
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.backend.shutdown();
  });

  it("keeps a follow-up through an outage, and acts on what GitHub says afterwards", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    for (let minute = 0; minute <= 36; minute++) {
      t.github.failWith = minute < 16 ? new Error("error connecting to api.github.com") : null;
      await t.backend.refreshLinks();
      now += 60_000;
    }
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.refresh();
    await waitFor(() => t.results(t.worker).length === 2, "the follow-up's turn");
    expect(t.notes(t.parent).some(line => line.includes("needs follow-up"))).toBe(false);
    t.backend.shutdown();
  });

  it.each(["error connecting to api.github.com", "gh isn't available"])("doesn't count an outage towards a wait that had begun (%s)", async outage => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    const controller = new AbortController();
    const request = t.backend["requestApproval"](t.parent, "Read", {}, "approval", undefined, controller.signal);
    t.github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.refresh();
    expect(t.backend["followUps"]["prRoutes"].get(t.worker)?.blockedSince).toBeDefined();
    const unavailable = outage.startsWith("gh") ? vi.spyOn(t.backend["githubAsker"], "unavailable", "get").mockReturnValue(true) : undefined;
    if (!unavailable) t.github.failWith = new Error(outage);
    for (let i = 0; i < 4; i++) {
      now += 15 * 60_000;
      await t.backend.refreshLinks();
    }
    controller.abort();
    await request;
    unavailable?.mockRestore();
    t.github.failWith = null;
    // Past the back-off.
    now += 60 * 60_000;
    await t.backend.refreshLinks();
    await waitFor(() => t.results(t.worker).length === 2, "the follow-up's turn");
    expect(t.notes(t.parent).some(line => line.includes("needs follow-up"))).toBe(false);
    t.backend.shutdown();
  });

  it("counts a wait on while only another thread's PRs can't be checked", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.watch({ continueOnPass: true });
    now += 10 * 60_000;
    const unavailable = vi.spyOn(t.backend["githubAsker"], "unavailable", "get").mockReturnValue(true);
    await t.backend.refreshLinks(t.parent);
    unavailable.mockRestore();
    now += 20 * 60_000;
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    await waitFor(() => t.notes(t.parent).length === 1, "escalation");
    t.backend.shutdown();
  });

  it("escalates a stalled wait once and ignores a late pass", async () => {
    let now = Date.now();
    const t = await assigned(false, () => now);
    await t.watch({ continueOnPass: true });
    await t.refresh();
    now += 30 * 60_000 - 1;
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    now++;
    await t.refresh();
    expect(t.backend.prFollowUp(t.worker)).toBeUndefined();
    t.github.setStatus("acme/app", 1, { checks: "passing", running: 0 });
    await t.refresh();
    await waitFor(() => t.notes(t.parent).length === 1, "stalled");
    expect(t.userTexts(t.worker)).toHaveLength(1);
    t.backend.shutdown();
  });

  it.each([false, true])("restores the follow-up budget without replaying a delivered change (cancel=%s)", async cancel => {
    const t = await assigned();
    const { worker, github, parent } = t;
    await t.watch({ verbosePr: ref });
    github.setStatus("acme/app", 1, { checks: "failing", running: 0 });
    await t.refresh();
    await waitFor(() => t.results(worker).length === 2 && t.idle(worker), "first fix");
    // Follow-up waits for a parent whose turn the restart cut off.
    await waitFor(() => t.notes(parent).length === 1 && t.idle(parent), "the parent's report");
    expect(t.backend.prFollowUp(worker)?.remaining).toBe(2);
    if (cancel) t.backend.unwatchThread(parent, worker);
    t.backend.shutdown();
    const u = await makeBackend(t.dir, { github });
    await u.backend.refreshLinks(worker);
    expect(u.results(worker)).toHaveLength(2);
    expect(u.backend.prFollowUp(worker)?.remaining).toBe(cancel ? undefined : 2);
    if (!cancel) expect(u.backend.watchesOf(worker).watchedBy[0].verbosePr).toBe(ref);
    github.setStatus("acme/app", 1, { unresolved: 1 });
    await u.backend.refreshLinks(worker);
    if (!cancel) await waitFor(() => u.results(worker).length === 3, "new feedback");
    expect(u.results(worker)).toHaveLength(cancel ? 2 : 3);
    expect(u.backend.prFollowUp(worker)?.remaining).toBe(cancel ? undefined : 1);
    u.backend.shutdown();
  });

  it("keeps an owner active while its child has a PR assignment", async () => {
    const t = await assigned();
    expect((await t.call("settle_thread", { threadId: t.parent }, t.parent)).error).toBe(true);
    expect(t.backend.prFollowUp(t.worker)).toBeDefined();
    t.backend.shutdown();
  });

  it("reports the conflict limit once after a watcher wakes with followPr", async () => {
    const t = await assigned();
    t.backend.snoozeThread(t.parent, 60);
    for (let i = 0; i < 3; i++) {
      expect(t.store.claimConflict(ref, t.worker)).toBe(true);
      t.store.finishConflict(t.worker, true);
    }
    t.github.setStatus("acme/app", 1, { conflicts: true });
    await t.refresh();
    t.backend.unsnoozeThread(t.parent);
    await t.refresh();
    await waitFor(() => t.notes(t.parent).some(n => n.includes("needs follow-up")), "conflict escalation");
    expect(t.notes(t.parent).join("").match(/needs follow-up/g)).toHaveLength(1);
    t.backend.shutdown();
  });

  it("leaves open PR work for the user to settle", async () => {
    const t = await assigned();
    expect((await t.call("settle_thread", { threadId: t.worker })).error).toBe(true);
    expect(t.thread(t.worker)?.settledAt).toBeNull();
    await t.backend.settleThread(t.worker);
    expect(t.thread(t.worker)?.settledAt).not.toBeNull();
    t.backend.shutdown();
  });

  it.each(["unwatch", "replace", "role", "relink", "unlink", "hold", "stop", "settle", "permission"])("doesn't wake after %s", async action => {
    const t = await assigned();
    const { backend, worker, parent, github } = t;
    await backend.updateSettings({ notifyPrActivity: true });
    const active = t;
    if (action === "replace") {
      expect((await t.call("watch_thread", { threadId: worker, events })).error).toBe(false);
      expect(backend.watchesOf(worker).watchedBy).toEqual([{ threadId: parent, events }]);
    }
    if (action === "unwatch") backend.unwatchThread(parent, worker);
    if (action === "role") {
      const link = t.thread(worker)!.links.find(l => l.ref === ref)!;
      backend.setLinkRole(worker, link.id, "reviewing");
      expect(backend.prFollowUp(worker)).toBeUndefined();
      expect((await t.watch()).error).toBe(true);
      backend.setLinkRole(worker, link.id, "implementing");
    }
    if (action === "relink") {
      expect((await t.call("link", { threadId: worker, target: ref, role: "reviewing" })).error).toBe(false);
      expect(backend.prFollowUp(worker)).toBeUndefined();
      expect((await t.call("link", { threadId: worker, target: ref, role: "implementing" })).error).toBe(false);
    }
    if (action === "unlink") {
      backend.removeLink(worker, t.thread(worker)!.links.find(l => l.ref === ref)!.id);
      expect(backend.prFollowUp(worker)).toBeUndefined();
      await backend.addLink(worker, ref, "implementing");
    }
    if (action === "hold") await backend.sendUserMessage(parent, "pause conflict resolution");
    if (action === "stop") await backend.interruptThread(worker);
    if (action === "settle") await backend.settleThread(worker);
    if (action === "permission") await backend.setPermissionMode(parent, "plan");
    github.setStatus("acme/app", 1, { unresolved: 1 });
    await active.backend.refreshLinks(worker);
    expect(active.backend.prFollowUp(worker)).toBeUndefined();
    expect(active.results(worker)).toHaveLength(1);
    expect(active.backend.getEvents(worker).filter(e => e.event.kind === "user")).toHaveLength(1);
    expect(active.queued(worker)).toEqual([]);
    expect(active.statusOf(worker)).toBe("idle");
    active.backend.shutdown();
  });
});

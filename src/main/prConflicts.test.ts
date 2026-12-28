import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { followUpVersion } from "@shared/dashboardPage";
import { describeInput } from "../renderer/src/turnTrigger";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { FakeRunner, type FakeRunnerOptions, resetFakeUsage } from "../sandbox/fakeRunner";
import { crash, holdNextTurn, makeBackend, makeProject, sh, waitFor } from "../test/helpers";
import { parseGitHubRef } from "./links";
import { NIMIS_NOTE } from "./prActivity";
import { RESUME_NUDGE } from "./resume";
import type { RunnerHooks } from "./runner";
import { CONTINUE_NOTE, YIELD_NOTE } from "./turnYields";
import { FakeProcesses, processRow } from "../test/fakeProcesses";
import { busyWith, ghProject } from "../test/ghProject";

describe("PR conflicts", () => {
  it("calls the user over to a new conflict on an idle thread whose queue is paused", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.events.some((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict")).toBe(true);
    expect(t.backend.getQueue(id).items).toHaveLength(1);
    t.backend.shutdown();
  });

  it.each([true, false])("doesn't alert a linked Mac for a PR conflict that was over before it looked (unread %s)", async unread => {
    const owner = await ghProject();
    const receiver = await makeProject();
    for (const t of [owner, receiver]) t.store.setSetting("remoteAccess", { enabled: true });
    const a = owner.backend.desktops, b = receiver.backend.desktops;
    a.transport = (_, ...args) => b.receive(...args);
    b.transport = (_, ...args) => a.receive(...args);
    const { invite } = await a.ui({ op: "invite", local: "https://one.demo.ts.net", remote: "https://two.demo.ts.net" });
    await b.ui({ op: "pair", invite: invite! });
    await a.ui({ op: "approve", fingerprint: a.state().pending!.fingerprint });
    await owner.backend.updateSettings({ resolveConflicts: false });
    const id = await owner.start("openpr");
    const { number } = owner.pr(id);
    await owner.backend.refreshLinks(id);
    if (!unread) owner.backend.markThreadSeen(id);
    owner.github.setStatus("acme/app", number, { conflicts: true });
    await owner.backend.refreshLinks(id);
    expect(owner.thread(id)!.attentionAt).toBeTruthy();
    owner.github.setStatus("acme/app", number, { conflicts: false });
    await owner.backend.refreshLinks(id);
    await b.poll();
    expect(receiver.events.filter(e => e.type === "paired-attention")).toHaveLength(unread ? 1 : 0);
    await Promise.all([owner.backend.shutdown(), receiver.backend.shutdown()]);
  });

  it.each([true, false])("retains an unread result through a PR conflict (resolved %s)", async resolved => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const result = t.thread(id)!.attentionAt;
    expect(result).not.toBeNull();
    for (const conflicts of resolved ? [true, false] : [true]) {
      t.github.setStatus("acme/app", number, { conflicts });
      await t.backend.refreshLinks(id);
      expect(t.thread(id)!.attentionAt).toBe(result);
    }
    expect(t.backend.attention.paired(t.thread(id)!, String(result), t.backend.getSettings())).toBe(true);
    await t.backend.shutdown();
  });

  it("offers linked Macs a PR conflict only while it lasts, and again when it's back", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.markThreadSeen(id);
    const change = async (conflicts: boolean) => {
      t.github.setStatus("acme/app", number, { conflicts });
      await t.backend.refreshLinks(id);
    };
    const paired = () => t.backend.attention.paired(t.thread(id)!, String(t.thread(id)!.attentionAt), t.backend.getSettings());
    await change(true);
    expect(t.thread(id)!.attentionAt).not.toBeNull();
    expect(t.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toHaveLength(1);
    expect(paired()).toBe(true);
    await change(false);
    expect(paired()).toBe(false);
    // A recurrence before opening the thread is a new alert.
    const previous = t.thread(id)!.attentionAt;
    await change(true);
    expect(t.thread(id)!.attentionAt).not.toBe(previous);
    expect(paired()).toBe(true);
    await t.backend.shutdown();
  });

  it("calls the user over when a PR the thread implements starts to conflict, once, without telling the thread unless that's on", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    t.backend.markThreadSeen(id);
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    const users = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user").length;
    const sent = users();
    // GitHub working it out in between isn't a change.
    t.github.setStatus("acme/app", number, { conflicts: null });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.conflicts).toBe(false);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.conflicts).toBe(true);
    expect(calls()).toBe(1);
    expect(t.thread(id)!.attentionAt).not.toBeNull();
    expect(users()).toBe(sent);
    // Still conflicting, or unknown again: no more.
    t.backend.markThreadSeen(id);
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", number, { conflicts: null });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    expect(t.thread(id)!.attentionAt).toBeNull();
    // Resolved, then conflicting again, is news again.
    t.github.setStatus("acme/app", number, { conflicts: false });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(2);
    t.backend.shutdown();
  });

  it("doesn't call the user over to a conflict on a PR the thread only reviews, or while it's snoozed", async () => {
    const t = await ghProject();
    t.github.put("acme/app", { kind: "github-pr", number: 5, title: "Someone's", state: "open", status: { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: false } });
    const id = await t.start("review PR #5", "local");
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.role).toBe("reviewing");
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", 5, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.pr?.conflicts).toBe(true);
    expect(t.thread(id)!.attentionAt).toBeNull();
    const own = await t.start("openpr");
    const { number } = t.pr(own);
    await t.backend.refreshLinks(own);
    t.backend.markThreadSeen(own);
    t.backend.snoozeThread(own, 60);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(own);
    expect(t.events.some((e) => e.type === "thread-attention" && e.reason === "pr-conflict")).toBe(false);
    t.backend.unsnoozeThread(own);
    await waitFor(() => t.events.some(e => e.type === "thread-attention" && e.reason === "pr-conflict"), "live conflict alert");
    await t.backend.refreshLinks(own);
    expect(t.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toHaveLength(1);
    t.backend.shutdown();
  });

  it("calls the user over to a conflict that arrives while a note about failed checks is held back", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    // Stopped with a message queued: notes wait for the user.
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    t.backend.markThreadSeen(id);
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    t.github.setStatus("acme/app", number, { checks: "failing", failed: [{ name: "test", url: null, summary: null }], running: 0 });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(0);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    const notes = () => t.backend.getEvents(id).filter((e) => e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE)).length;
    expect(notes()).toBe(0);
    // Held back still, but not news again.
    await t.backend.refreshLinks(id);
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    // Once the queue goes, the thread hears about both, and the user isn't called over again for it.
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.getQueue(id).items.length === 0, "the queue");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the note's turn");
    expect(notes()).toBe(1);
    expect(calls()).toBe(1);
    t.backend.shutdown();
  });

  it("calls the user over to a conflict on a PR first seen with its conflicts unknown, while a note is held back", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("hello");
    t.github.put("acme/app", { kind: "github-pr", number: 5, title: "Mine", state: "open", status: { head: "a", checks: null, failed: [], running: 0, review: null, unresolved: 0, conflicts: null } });
    await t.backend.addLink(id, "acme/app#5", "implementing");
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#5")?.pr?.conflicts).toBeNull();
    // Stopped with a message queued: notes wait for the user.
    t.backend.sendMessage(id, "slow");
    await waitFor(() => t.statusOf(id) === "running", "the slow turn");
    t.backend.sendMessage(id, "queued");
    await t.backend.interruptThread(id, { pauseQueue: true });
    await waitFor(() => t.statusOf(id) === "idle", "the stop");
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    // A note held back, measured from a status whose conflicts weren't known.
    t.github.setStatus("acme/app", 5, { checks: "failing", failed: [{ name: "test", url: null, summary: null }] });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", 5, { conflicts: false });
    await t.backend.refreshLinks(id);
    t.github.setStatus("acme/app", 5, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    t.backend.resumeQueue(id);
    await waitFor(() => t.statusOf(id) === "idle" && t.backend.getQueue(id).items.length === 0, "the queue");
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "idle", "the note's turn");
    const note = t.backend.getEvents(id).findLast((e) => e.event.kind === "user" && e.event.text.startsWith(NIMIS_NOTE));
    expect(note?.event.kind === "user" && note.event.text).not.toContain("now conflicts with its base branch");
    t.backend.shutdown();
  });

  it("doesn't count a merged PR found by its branch as in flux", async () => {
    const t = await ghProject({ githubPollIntervalMs: 60_000, githubBusyPollIntervalMs: 20 });
    await t.backend.updateSettings({ autoSettleMerged: false });
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    t.github.setStatus("acme/app", number, { running: 0, conflicts: null });
    t.github.setState("acme/app", number, "merged");
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)).toMatchObject({ state: "merged", pr: null });
    await new Promise((r) => setTimeout(r, 60));
    const count = t.github.queries.length;
    await new Promise((r) => setTimeout(r, 120));
    expect(t.github.queries.length).toBe(count);
    t.backend.shutdown();
  });

  it("leaves a conflict seen while the thread works, or while its background work runs, to the call when that ends", async () => {
    const t = await ghProject({}, { backgroundRuns: () => new Promise<void>(() => {}) });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const calls = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    const finished = () => t.events.filter((e) => e.type === "thread-attention" && e.threadId === id && e.reason === "finished").length;
    // Working on a turn.
    const release = holdNextTurn(t.runners[0]);
    t.backend.sendMessage(id, "work");
    await waitFor(() => t.statusOf(id) === "running", "the running turn");
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, "acme/app#" + number)?.pr?.conflicts).toBe(true);
    expect(calls()).toBe(0);
    const before = finished();
    release();
    await waitFor(() => t.statusOf(id) === "idle", "the turn");
    await waitFor(() => finished() > before, "the turn's own call");
    // Idle, but its background command still runs.
    t.github.setStatus("acme/app", number, { conflicts: false });
    await t.backend.refreshLinks(id);
    t.backend.sendMessage(id, "background");
    await waitFor(() => t.statusOf(id) === "idle" && Object.keys(t.backend.liveTasks()).includes(id), "the turn to end with its command running");
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(calls()).toBe(0);
    t.backend.shutdown();
  });

  it("emits shared conflict preferences to settled implementers", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    await t.backend.settleThread(id);
    const link = t.thread(id)!.links[0];
    await t.backend.setConflictResolution(id, link.id, false);
    const last = t.events.findLast(e => e.type === "thread-updated" && e.thread.id === id);
    expect(last?.type === "thread-updated" && last.thread.links[0].conflictResolution?.paused).toBe(true);
    expect(t.store.conflictOwners(link.ref)).toEqual([]);
    t.backend.shutdown();
  });

  it.each(["stopped", "ambiguous", "lowercase"])("guards legacy PR queue work on upgrade (%s)", async mode => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { unresolved: 1 });
    t.backend.snoozeThread(id, 60);
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number, {
      failed: mode === "ambiguous" ? [{ name: "run `npm test`", url: null, summary: null }] : [],
      changesRequested: false, newThreads: 1, conflicts: false,
    }).replace("From Nimis:", mode === "lowercase" ? "From nimis:" : "From Nimis:");
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    if (mode === "stopped") t.store.setSetting("queuePauses", { reasons: { [id]: "Stop" }, stopping: [] });
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    await next.backend.refreshLinks(id);
    expect(next.runnersCreated()).toBe(0);
    if (mode === "stopped") {
      next.backend.unsnoozeThread(id);
      await next.backend.refreshLinks(id);
      expect(next.backend.getQueue(id).paused).toBeTruthy();
      expect(next.runnersCreated()).toBe(0);
      next.backend.resumeQueue(id);
      await next.backend.refreshLinks(id);
      await waitFor(() => next.runnersCreated() === 1, "explicitly resumed");
    }
    next.backend.shutdown();
  });

  it("starts a queued message with where it came from, unless the user edited it", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.backend.shutdown();
    const origin = { scheduled: { id: "s", name: "Nightly" }, fromNimis: true as const };
    for (const key of ["kept", "edited"]) t.store.enqueue({ id: key, threadId: id, text: "From Nimis: " + key, attachments: [], createdAt: 1, origin });
    t.store.updateQueuedMessage("edited", "From Nimis: my words", [], true);
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    next.backend.resumeQueue(id);
    await waitFor(() => !!next.store.userMessage(id, "edited"), "both dispatched");
    const started = (key: string) => next.backend.getEvents(id).find(({ event }) => event.kind === "user" && event.uuid === key)!.event;
    expect(started("kept")).toMatchObject({ scheduled: origin.scheduled, fromNimis: true });
    expect(started("edited")).not.toHaveProperty("scheduled");
    expect(started("edited")).not.toHaveProperty("fromNimis");
    next.backend.shutdown();
  });

  it("keeps a note Nimis queued for a busy thread marked as its own, across a restart", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local", permissionMode: "auto" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const text = "From Nimis: Desktop work on the paired desktop finished.\nIts report follows.";
    t.backend["sendNimisNote"](thread.id, text);
    expect(t.store.listQueue(thread.id).map(m => m.origin)).toEqual([{ fromNimis: true }]);
    t.backend.shutdown();
    const next = await makeBackend(t.dir);
    await next.backend.resumeInterrupted();
    // The resumed turn asks again; once it's answered, the queue moves on.
    await waitFor(() => next.backend.pendingApprovals().length === 1, "the resumed approval request");
    next.backend.resolveApproval(next.backend.pendingApprovals()[0].id, true);
    await waitFor(() => next.backend.getEvents(thread.id).some(({ event }) => event.kind === "user" && event.text === text), "the note dispatched");
    const note = next.backend.getEvents(thread.id).find(({ event }) => event.kind === "user" && event.text === text)!.event;
    expect(note).toMatchObject({ fromNimis: true });
    expect(describeInput(note as { text: string })).toEqual({ kind: "notice", heading: "Note from Nimis", rows: ["Desktop work on the paired desktop finished."] });
    next.backend.shutdown();
  });

  it("routes pasted PR reports as direct edits on restart without granting authority", async () => {
    const t = await ghProject();
    const id = await t.start("hello", "local");
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", 1,
      { failed: [], changesRequested: false, newThreads: 1, conflicts: false });
    for (const [key, message] of [["whole", text], ["partial", "From Nimis: PR acme/app#1 help"]]) {
      t.store.enqueue({ id: key, threadId: id, text: message, attachments: [], createdAt: 1 });
      t.store.updateQueuedMessage(key, message, [], true);
    }
    const next = await makeBackend(t.dir, { github: t.github });
    expect(next.store.listQueue(id).map(m => m.id)).toEqual(["whole", "partial"]);
    await next.backend.resumeInterrupted();
    await waitFor(() => !!next.store.userMessage(id, "partial"), "both dispatched");
    for (const key of ["whole", "partial"]) expect(next.store.userMessage(id, key)).toMatchObject({ directEdit: true, fromUser: false });
    next.backend.shutdown();
  });

  it.each(["before", "during"])("calls the user over for a conflict in a legacy PR report resumed %s a GitHub check", async when => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    t.backend.markThreadSeen(id);
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number,
      { failed: [], changesRequested: false, newThreads: 0, conflicts: true });
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    t.store.setSetting("queuePauses", { reasons: { [id]: "Stop" }, stopping: [] });
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    const calls = () => next.events.filter(e => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
    let check: Promise<void> | undefined;
    if (when === "during") {
      let release!: () => void;
      t.github.hold = new Promise(resolve => (release = resolve));
      const asked = t.github.queries.length;
      check = next.backend.refreshLinks(id);
      await waitFor(() => t.github.queries.length > asked, "the check asking GitHub");
      next.backend.resumeQueue(id);
      t.github.hold = null;
      release();
    } else next.backend.resumeQueue(id);
    await check;
    await next.backend.refreshLinks(id);
    expect(next.backend.getQueue(id).items).toEqual([]);
    expect(calls()).toBe(1);
    expect(next.thread(id)?.attentionAt).not.toBeNull();
    expect(next.store.getValue("heldConflictAlerts")).toEqual([]);
    // Said once: the conflict itself isn't new.
    next.backend.markThreadSeen(id);
    await next.backend.refreshLinks(id);
    expect(calls()).toBe(1);
    next.backend.shutdown();
  });

  it("recovers legacy PR notes separately from direct queue work on upgrade", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ notifyPrActivity: true });
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { number } = t.pr(id);
    t.backend.snoozeThread(id, 60);
    t.backend.shutdown();
    const text = (await import("./prActivity")).prActivityMessage("acme/app", number,
      { failed: [], changesRequested: false, newThreads: 1, conflicts: false });
    t.store.enqueue({ id: "old", threadId: id, text, attachments: [], createdAt: 1 });
    t.store.enqueue({ id: "direct", threadId: id, text: "continue", attachments: [], fromUser: true, createdAt: 2 });
    const next = await makeBackend(t.dir, { github: t.github });
    expect(next.store.listQueue(id).map(m => m.id)).toEqual(["direct"]);
    await next.backend.resumeInterrupted();
    await waitFor(() => next.statusOf(id) === "idle", "direct work");
    next.backend.unsnoozeThread(id);
    await next.backend.refreshLinks(id);
    expect(next.backend.getEvents(id).some(({ event }) => event.kind === "user" && event.text === text)).toBe(false);
    next.backend.shutdown();
  });

  it.each([false, true])("preserves delegated permission, parent snooze and saved Holds across restart (secondary=%s)", async secondary => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const parent = (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id;
    t.backend.sendMessage(parent, "hello");
    await waitFor(() => t.statusOf(parent) === "idle", "parent");
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions" }, parent);
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
    await t.send(id, "conflictpr");
    await t.backend.refreshLinks(id);
    await t.backend.setPermissionMode(parent, "plan");
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.results(id)).toHaveLength(2);
    t.backend.snoozeThread(parent, 60);
    await t.backend.setPermissionMode(parent, "bypassPermissions");
    await t.backend.refreshLinks(id);
    expect(t.thread(id)?.links[0].conflictResolution?.attempts ?? 0).toBe(0);
    const other = secondary ? await t.backend.createAssistant({ profile: { name: "Planner", instructions: "" } }) : undefined;
    const home = other?.assistantId;
    const saved = t.backend.changeAssistantMemory(t.backend.getAssistantMemory(home).version, {
      action: "save", id: null, note: { category: "Holds", text: "Pause work", why: "", when: "", expiresOn: "2000-01-01", projectId: t.project.id, threadId: id },
    }, home);
    if (other) {
      expect(home).toBeTruthy();
      expect(t.backend.getAssistantMemory().entries).toEqual([]);
      await t.send(other.id, "hello");
      await t.backend.startNewSession(other.id);
      await waitFor(() => t.results(other.id).length === 3 && t.statusOf(other.id) === "idle", "handoff");
    }
    await t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.resumeInterrupted();
    next.backend.unsnoozeThread(parent);
    await next.backend.refreshLinks(id);
    expect(next.thread(id)?.links[0].conflictResolution?.attempts ?? 0).toBe(0);
    next.store.setWatch(parent, id, ["pr"], Date.now());
    expect(next.backend.unwatchThread(parent, id)).toBe(true);
    const remove = { action: "delete" as const, id: saved.entries[0].id };
    if (secondary) expect(() => next.backend.changeAssistantMemory(saved.version, remove, home)).toThrow(/changed/);
    next.backend.changeAssistantMemory(secondary ? next.backend.getAssistantMemory(home).version : saved.version, remove, home);
    await next.backend.refreshLinks(id);
    const link = next.thread(id)!.links[0];
    expect(link.conflictResolution).toMatchObject({ attempts: 0, paused: true });
    await next.backend.setConflictResolution(id, link.id, true);
    await next.backend.refreshLinks(id);
    await waitFor(() => next.thread(id)?.links[0].conflictResolution?.attempts === 1, "permitted");
    next.backend.shutdown();
  });

  it("alerts plan threads on new conflicts with known targets", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    await t.send(id, "conflictpr");
    const { number } = t.pr(id);
    t.github.setStatus("acme/app", number, { conflicts: false });
    await t.backend.refreshLinks(id);
    await t.backend.setPermissionMode(id, "plan");
    await t.backend.updateSettings({ resolveConflicts: true });
    t.backend.markThreadSeen(id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.thread(id)?.attentionAt).not.toBeNull();
    t.backend.shutdown();
  });

  it("defers exhaustion until an awake observation", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    await t.send(id, "conflictpr");
    await t.backend.refreshLinks(id);
    const { ref } = t.pr(id);
    t.backend.markThreadSeen(id);
    t.backend.snoozeThread(id, 60);
    for (let i = 0; i < 3; i++) {
      expect(t.store.claimConflict(ref, id)).toBe(true);
      t.store.finishConflict(id, true);
    }
    const reports = () => t.backend.getEvents(id).filter(({ event }) => event.kind === "error" && event.text.includes("three attempts"));
    await t.backend.refreshLinks(id);
    expect(reports()).toHaveLength(0);
    // Not until GitHub has said how the last attempt went.
    expect(t.thread(id)!.links[0]).not.toHaveProperty("conflictGivenUp");
    t.backend.unsnoozeThread(id);
    await t.backend.refreshLinks(id);
    expect(reports()).toHaveLength(1);
    expect(t.thread(id)!.links[0]).toMatchObject({ conflictGivenUp: true });
    expect(t.thread(id)?.attentionAt).not.toBeNull();
    const input = { target: { version: followUpVersion(t.thread(id)!) }, text: "Retry" };
    expect(t.backend.dashboardReply(id, input)).toBe("sent");
    expect(() => t.backend.dashboardReply(id, input)).toThrow(/changed/);
    await waitFor(() => t.statusOf(id) === "idle", "manual follow-up");
    const sent = t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.text.endsWith("Retry") ? [event.text] : []);
    expect(sent).toEqual([expect.stringContaining(`${ref} still conflicts after three attempts to resolve it.`)]);
    expect(t.thread(id)!.links[0].conflictResolution?.attempts).toBe(3);
    t.backend.shutdown();
  });

  it("recovers interrupted conflict work without replay and honors the remaining budget after restart", async () => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    const id = await t.start("openpr");
    await t.send(id, "conflictpr");
    const { ref } = t.pr(id);
    await t.backend.updateSettings({ resolveConflicts: true });
    t.backend.shutdown();
    const next = await makeBackend(t.dir, { github: t.github });
    await next.backend.refreshLinks(id);
    await waitFor(() => next.thread(id)?.links[0].conflictResolution?.blocked === true, "existing conflict");
    next.backend.shutdown();
    next.store.pauseConflict(ref, false);
    expect(next.store.claimConflict(ref, id)).toBe(true);
    next.store.updateThread(id, { status: "running" });
    const recovered = await makeBackend(t.dir, { github: t.github });
    // Nothing shows a turn to pick up, so its attempt is given up.
    await recovered.backend.resumeInterrupted();
    await recovered.backend.refreshLinks(id);
    expect(recovered.runnersCreated()).toBe(0);
    const link = recovered.thread(id)!.links[0];
    expect(link.conflictResolution).toMatchObject({ attempts: 2, blocked: true });
    await recovered.backend.setConflictResolution(id, link.id, true);
    await waitFor(() => recovered.thread(id)?.links[0].conflictResolution?.attempts === 3, "explicit restart");
    recovered.backend.shutdown();
  });

  it("spends no conflict attempts through a snooze and checks the live conflict on wake", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { ref } = t.pr(id);
    await t.backend.updateSettings({ resolveConflicts: false });
    await t.send(id, "conflictpr");
    t.backend.snoozeThread(id, 60);
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.pr?.conflicts).toBe(true);
    expect(t.link(id, ref)?.conflictResolution?.attempts ?? 0).toBe(0);
    t.backend.unsnoozeThread(id);
    await waitFor(() => t.link(id, ref)?.conflictResolution?.attempts === 1, "wake conflict");
    t.backend.shutdown();
  });

  it("refuses plan mode, ambiguous ownership, dropped work, and dirty checkouts", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    await t.backend.setPermissionMode(id, "plan");
    await t.send(id, "conflictpr");
    const refresh = () => t.backend.refreshLinks(id);
    const state = () => t.link(id, ref)?.conflictResolution;
    const resume = () => t.backend.setConflictResolution(id, t.link(id, ref)!.id, true);
    await refresh();
    expect(state()).toBeUndefined();
    const other = await t.start();
    const duplicate = await t.backend.addLink(other, ref, "implementing");
    await t.backend.setPermissionMode(id, "auto");
    await refresh();
    expect(state()).toMatchObject({ paused: true, attempts: 0 });
    t.backend.removeLink(other, duplicate.id);
    const checkout = t.thread(id)!.cwd;
    const subdir = join(checkout, "subdir");
    mkdirSync(subdir);
    t.store.updateThread(id, { cwd: subdir });
    writeFileSync(join(checkout, "unsaved"), "mine");
    await resume();
    expect(state()).toMatchObject({ paused: true, attempts: 0 });
    rmSync(join(checkout, "unsaved"));
    await resume();
    expect(state()?.attempts).toBe(1);
    t.backend.shutdown();
  });

  it("keeps a newer hold on re-link and waits for a shared checkout to be idle", async () => {
    const t = await ghProject();
    const id = await t.start("openpr", "local");
    const { ref, number } = t.pr(id);
    const link = () => t.link(id, ref)!;
    await t.backend.setConflictResolution(id, link().id, true);
    t.backend.removeLink(id, link().id);
    await t.send(id, "pause conflict resolution");
    await t.backend.addLink(id, ref, "implementing");
    expect(link().conflictResolution?.paused).toBe(true);
    const other = await t.start("hello", "local", "auto");
    const head = sh(t.clone, "rev-parse", "HEAD");
    t.github.setStatus("acme/app", number, { head, conflicts: true, target: {
      branch: sh(t.clone, "branch", "--show-current"), repo: "acme/app", base: "release", baseHead: "base",
    } });
    const alias = join(t.dir, "checkout-alias");
    symlinkSync(t.clone, alias);
    t.store.updateThread(other, { cwd: alias });
    t.backend.sendMessage(other, "tool");
    await waitFor(() => t.statusOf(other) === "awaiting-approval", "checkout busy");
    await t.backend.setConflictResolution(id, link().id, true);
    expect(link().conflictResolution?.attempts).toBe(0);
    t.backend.resolveApproval(t.backend.pendingApprovals()[0].id, false);
    await waitFor(() => t.statusOf(other) === "idle", "checkout available");
    await t.backend.refreshLinks(id);
    expect(link().conflictResolution?.attempts).toBe(1);
    t.backend.shutdown();
  });

  it("releases the conflict claim when the session exits without a result", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    await t.backend.updateSettings({ resolveConflicts: false });
    await t.send(id, "conflictpr");
    await t.backend.updateSettings({ resolveConflicts: true });
    const runner = t.runners.at(-1)!;
    vi.spyOn(runner, "send").mockImplementationOnce(() => { void runner.stop(); });
    await t.backend.refreshLinks(id);
    await waitFor(() => !!t.link(id, ref)?.conflictResolution?.blocked, "aborted conflict");
    expect(t.store.resetConflict(ref)).toBe(true);
    t.backend.shutdown();
  });

  it("never lets a dismissed clean snapshot clear another implementer's budget", async () => {
    const t = await ghProject();
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { ref, number } = t.pr(id);
    t.backend.removeLink(id, t.link(id, ref)!.id);
    t.github.setStatus("acme/app", number, { conflicts: true });
    expect(t.store.claimConflict(ref, "other")).toBe(true);
    t.store.finishConflict("other", false);
    await t.backend.refreshLinks(id);
    expect(t.store.claimConflict(ref, "other")).toBe(false);
    t.backend.shutdown();
  });

  it.each(["assistant", "ordinary"])("keeps a saved Hold on a deleted worker when a standalone worker takes over (%s)", async role => {
    const t = await ghProject();
    await t.backend.updateSettings({ resolveConflicts: false });
    await t.backend.createAssistant({});
    const id = await t.start("openpr");
    await t.backend.refreshLinks(id);
    const { ref } = t.pr(id);
    const previous = await t.start("hello", "local");
    const coordinator = role === "assistant" ? t.store.getAssistantThread()!.id : await t.start("coordinator", "local");
    t.backend.watchThread(coordinator, previous, ["finished"]);
    t.backend.watchThread(coordinator, id, ["finished"]);
    const saved = t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
      action: "save", id: null, note: { category: "Holds", text: "Pause release", why: "", when: "",
        projectId: t.project.id, threadId: previous },
    });
    await t.backend.deleteThread(previous, false);
    await t.send(id, "conflictpr");
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.conflictResolution?.attempts ?? 0).toBe(0);
    t.backend.changeAssistantMemory(saved.version, { action: "delete", id: saved.entries[0].id });
    await t.backend.refreshLinks(id);
    expect(t.link(id, ref)?.conflictResolution?.attempts).toBe(1);
    t.backend.shutdown();
  });


  it.each(["eligible", "hold", "paused", "interrupted", "settled worker", "permission", "provider"])(
    "checks conflict repair without waking a settled parent (%s)", async scenario => {
      const t = await ghProject({ watchBatchMs: 10 });
      await t.backend.updateSettings({ resolveConflicts: false, providers: ["claude", "codex"] });
      const parent = await t.start("coordinate", "local");
      const { id } = await t.backend.createThread({
        projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions",
        provider: "codex",
      }, parent);
      await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
      await t.backend.refreshLinks(id);
      t.backend.watchThread(parent, id, ["pr", "finished"]);
      await t.backend.settleThread(parent);
      const before = t.backend.getEvents(parent);
      const settledAt = t.thread(parent)!.settledAt;
      expect(settledAt).not.toBeNull();
      await t.send(id, "conflictpr");
      await t.backend.refreshLinks(id);
      const { ref } = t.pr(id);
      const link = () => t.link(id, ref)!;
      switch (scenario) {
        case "hold":
          await t.backend.createAssistant({});
          t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
            action: "save", id: null, note: { category: "Holds", text: "Pause work", why: "", when: "",
              projectId: t.project.id, threadId: id },
          });
          break;
        case "paused": await t.backend.setConflictResolution(id, link().id, false); break;
        case "interrupted": before.push(t.store.appendEvent(parent, { kind: "interrupted" })); break;
        case "settled worker": await t.backend.settleThread(id); break;
        case "permission": t.store.updateThread(parent, { permissionMode: "auto" }); break;
        case "provider":
          await t.backend.updateSettings({ providers: ["codex"] });
          expect(t.thread(id)?.provider).toBe("codex");
          expect(t.thread(parent)?.provider).toBe("claude");
          break;
      }
      await t.backend.updateSettings({ resolveConflicts: true });
      await t.backend.refreshLinks(id);
      if (scenario === "eligible") {
        await waitFor(() => link().conflictResolution?.blocked === true, "worker finished repair turn");
        expect(t.results(id)).toHaveLength(3);
      }
      expect(link().conflictResolution?.attempts ?? 0).toBe(scenario === "eligible" ? 1 : 0);
      await new Promise(resolve => setTimeout(resolve, 30)); // let any watch batch flush
      expect(t.backend.getEvents(parent)).toEqual(before);
      expect(t.thread(parent)).toMatchObject({ settledAt, status: "idle" });
      await t.backend.shutdown();
    },
  );

  describe("a conflict automatic resolution can't start on", () => {
    const setUp = async (child: boolean, { watch = child, assistant = false, fake = undefined as FakeRunnerOptions | undefined } = {}) => {
      const t = await ghProject({ watchBatchMs: 10 }, fake);
      const parent = assistant ? (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id : child ? await t.start("coordinate", "local") : undefined;
      if (assistant) await t.send(parent!, "hello"); // Only a running session can start a worker.
      const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions" }, parent);
      await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
      await t.backend.refreshLinks(id);
      if (parent && watch) t.backend.watchThread(parent, id, ["pr"]);
      const refresh = () => t.backend.refreshLinks(id);
      /** GitHub reports the PR the worker's checkout is on as conflicting (or not). */
      const conflict = (ref: string, conflicts = true) => t.github.setStatus("acme/app", parseGitHubRef(ref)!.number, { conflicts,
        head: sh(t.thread(id)!.worktreePath!, "rev-parse", "HEAD"), target: { repo: "acme/app", branch: t.thread(id)!.branch!, base: "main", baseHead: "base" } });
      const told = () => parent ? t.backend.getEvents(parent).filter(e => e.event.kind === "user" && /conflict/.test(e.event.text)).length : 0;
      const alerts = () => t.events.filter(e => e.type === "thread-attention" && e.threadId === id && e.reason === "pr-conflict").length;
      const attempts = (ref: string) => t.link(id, ref)?.conflictResolution?.attempts ?? 0;
      const fail = async (thread: string) => {
        t.backend.sendMessage(thread, "fail");
        await waitFor(() => t.statusOf(thread) === "error", "the failed turn");
        t.backend.markThreadSeen(thread);
      };
      /** Starts a check of the PR, which just started to conflict, and waits until it has GitHub's answer and is reading the checkout with Git. */
      const reading = async () => {
        const { ref } = t.pr(id);
        conflict(ref);
        const check = refresh();
        await waitFor(() => t.link(id, ref)?.pr?.conflicts === true, "GitHub's answer");
        return { check };
      };
      return { ...t, id, parent, refresh, conflict, told, alerts, attempts, fail, reading, ref: t.pr(id).ref };
    };

    it.each(["merged", "open"] as const)("still starts when the worker has another PR (%s)", async state => {
      const t = await setUp(true);
      t.github.put("acme/app", { kind: "github-pr", number: 77, title: "Other", state });
      await t.backend.addLink(t.id, "acme/app#77", "implementing");
      await t.refresh();
      t.conflict(t.ref);
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      expect(t.told()).toBe(0);
      await t.backend.shutdown();
    });

    it("still starts after the assistant was cut off on an update from GitHub, which isn't resumed", async () => {
      const t = await setUp(true, { assistant: true, watch: false });
      t.store.appendEvent(t.parent!, { kind: "user", text: "New issue", uuid: "gone", fromUpdates: true } as never);
      t.store.appendEvent(t.parent!, { kind: "error", text: "Nimis quit during this turn.", cutOff: true, gone: true });
      t.conflict(t.ref);
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      expect(t.alerts()).toBe(0);
      await t.backend.shutdown();
    });

    it("tells the coordinator and the user about one on a PR the worker isn't on", async () => {
      const t = await setUp(true);
      t.github.put("acme/app", { kind: "github-pr", number: 77, title: "Lower", state: "open", status: { head: "other", checks: "passing", running: 0, failed: [], unresolved: 0, review: null, conflicts: false } });
      await t.backend.addLink(t.id, "acme/app#77", "implementing");
      await t.refresh();
      t.github.setStatus("acme/app", 77, { conflicts: true, target: { repo: "acme/app", branch: "lower", base: "main", baseHead: "base" } });
      for (let i = 0; i < 3; i++) await t.refresh();
      await waitFor(() => t.told() === 1, "the coordinator's news");
      expect(t.alerts()).toBe(1);
      expect(t.attempts("acme/app#77")).toBe(0);
      expect(t.link(t.id, "acme/app#77")?.conflictResolution?.paused).toBe(true);
      expect(t.backend.getEvents(t.id).filter(({ event }) => event.kind === "error" && event.text.startsWith("Paused conflict resolution for acme/app#77."))).toHaveLength(1);
      await t.backend.shutdown();
    });

    it("is reported for a PR linked by itself that isn't on the thread's branch", async () => {
      const t = await setUp(true);
      t.github.put("acme/app", { kind: "github-pr", number: 77, title: "Lower", state: "open", status: { head: "other", checks: "passing", running: 0, failed: [], unresolved: 0, review: null, conflicts: false } });
      const link = await t.backend.addLink(t.id, "acme/app#77", "implementing");
      t.store.saveLink({ ...t.store.getLink(link.id)!, source: "auto" });
      await t.refresh();
      await t.fail(t.id);
      t.github.setStatus("acme/app", 77, { conflicts: true, target: { repo: "acme/app", branch: "lower", base: "main", baseHead: "base" } });
      await t.refresh();
      await waitFor(() => t.told() === 1, "the coordinator's news");
      expect(t.alerts()).toBe(1);
      await t.backend.shutdown();
    });

    it("isn't reported again once told as usual, until the link or thread starts afresh", async () => {
      const t = await setUp(true);
      await t.backend.updateSettings({ resolveConflicts: false });
      t.backend.sendMessage(t.id, "fail");
      await waitFor(() => t.statusOf(t.id) === "error", "the failed turn");
      t.conflict(t.ref);
      await t.refresh();
      await waitFor(() => t.told() === 1, "the usual news");
      await t.backend.updateSettings({ resolveConflicts: true });
      for (let i = 0; i < 2; i++) await t.refresh();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(t.told()).toBe(1);
      const { id: link } = t.link(t.id, t.ref)!;
      expect(t.store.getValue("toldConflicts")).toEqual([link]);
      t.backend.removeLink(t.id, link);
      expect(t.store.getValue("toldConflicts")).toEqual([]);
      await t.backend.shutdown();
    });

    it("keeps held news that the follow-up was cancelled", async () => {
      const t = await setUp(true);
      const item = (key: string) => ({ event: "pr" as const, source: t.ref, key, line: key, urgent: true });
      t.backend["watchDelivery"]["hold"](t.parent!, t.id, item("stalled"));
      t.backend["watchDelivery"]["hold"](t.parent!, t.id, item("conflicts"));
      expect(t.backend["watchDelivery"]["heldNews"].map(row => row.key)).toEqual(["stalled"]);
      t.backend["watchDelivery"]["hold"](t.parent!, t.id, item("merged"));
      expect(t.backend["watchDelivery"]["heldNews"].map(row => row.key)).toEqual(["merged"]);
      await t.backend.shutdown();
    });

    it.each(["failed worker", "worker that fails later", "failed coordinator", "standalone"] as const)("is reported once, and again only for a new conflict (%s)", async scenario => {
      const t = await setUp(scenario !== "standalone");
      if (scenario === "worker that fails later") {
        // The conflict appears while the worker is busy, which passes by itself.
        t.backend.sendMessage(t.id, "slow fail");
        await waitFor(() => t.statusOf(t.id) === "running", "a running turn");
        t.conflict(t.ref);
        await t.refresh();
        expect([t.told(), t.alerts()]).toEqual([0, 0]);
        await waitFor(() => t.statusOf(t.id) === "error", "the failed turn");
      } else {
        await t.fail(scenario === "failed coordinator" ? t.parent! : t.id);
        t.conflict(t.ref);
      }
      const reports = t.parent ? 1 : 0;
      await t.refresh();
      await waitFor(() => t.told() === reports && (!t.parent || t.statusOf(t.parent) === "idle"), "the coordinator's turn on the news");
      for (let i = 0; i < 2; i++) await t.refresh();
      expect([t.told(), t.alerts()]).toEqual([reports, 1]);
      // The news got a failed coordinator going again, so resolution can start.
      expect(t.attempts(t.ref)).toBe(scenario === "failed coordinator" ? 1 : 0);

      // Remembered across a restart.
      expect(t.store.getValue("toldConflicts")).toHaveLength(1);
      await waitFor(() => t.statusOf(t.id) !== "running", "the worker's turn");
      t.conflict(t.ref, false);
      await t.refresh();
      expect(t.store.getValue("toldConflicts")).toEqual([]);
      if (scenario !== "failed coordinator") {
        t.conflict(t.ref);
        await t.refresh();
        await waitFor(() => t.told() === 2 * reports, "news of the new conflict");
        expect(t.alerts()).toBe(2);
      }
      await t.backend.shutdown();
    });

    it.each(["worker", "coordinator"] as const)("waits while the %s is stopped, waiting or changing", async who => {
      // Unwatched, since news of the conflict would start a turn too.
      const t = await setUp(true, { watch: false });
      t.conflict(t.ref);
      for (const [name, start] of Object.entries(busyWith(t.backend, who === "worker" ? t.id : t.parent!))) {
        const end = start();
        await t.refresh();
        expect([name, t.attempts(t.ref), t.statusOf(t.id)]).toEqual([name, 0, "idle"]);
        end();
      }
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits if the thread is stopped, waiting or changing by the time its checkout was read", async () => {
      const t = await setUp(false);
      for (const [name, start] of Object.entries(busyWith(t.backend, t.id))) {
        const { check } = await t.reading();
        const end = start();
        await check;
        expect([name, t.attempts(t.ref), t.statusOf(t.id)]).toEqual([name, 0, "idle"]);
        end();
        t.conflict(t.ref, false);
        await t.refresh();
      }
      await (await t.reading()).check;
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("starts nothing if Nimis quits while the checkout is read", async () => {
      const t = await setUp(false);
      const { check } = await t.reading();
      const closed = t.backend.shutdown();
      await Promise.all([check, closed]);
      expect(t.attempts(t.ref)).toBe(0);
      expect(t.runnersCreated()).toBe(1);
    });

    it("spends no attempt while plan usage has stopped work", async () => {
      const t = await setUp(false);
      await t.backend.updateSettings({ usageStopPercent: 1 });
      t.conflict(t.ref);
      await t.refresh();
      expect([t.attempts(t.ref), t.statusOf(t.id)]).toEqual([0, "idle"]);
      await t.backend.updateSettings({ usageStopPercent: null });
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits until a permission change is confirmed", async () => {
      const t = await setUp(false);
      t.conflict(t.ref);
      let confirm!: () => void;
      const confirmed = new Promise<void>(resolve => (confirm = resolve));
      vi.spyOn(t.runners.at(-1)!, "setPermissionMode").mockImplementationOnce(async mode => { await confirmed; return mode; });
      const change = t.backend.setPermissionMode(t.id, "auto");
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(0);
      confirm();
      await change;
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits while the coordinator is a disabled assistant", async () => {
      const t = await setUp(true, { watch: false, assistant: true });
      await t.backend.manageAssistant(t.parent!, "disable");
      t.conflict(t.ref);
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(0);
      await t.backend.manageAssistant(t.parent!, "enable");
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it.each(["permissions", "conflict setting", "snooze"] as const)("is looked at afresh if its %s changed while its checkout was read", async what => {
      const t = await setUp(false);
      await t.reading();
      // The next look begins once this one is over. Its answer is held, so it can't start a turn yet.
      let release!: () => void;
      t.github.hold = new Promise(resolve => (release = resolve));
      const asked = t.github.queries.length;
      switch (what) {
        case "permissions": await t.backend.setPermissionMode(t.id, "auto"); break;
        case "conflict setting":
          await t.backend.updateSettings({ resolveConflicts: false });
          await t.backend.updateSettings({ resolveConflicts: true });
          break;
        case "snooze":
          t.backend.snoozeThread(t.id, 60);
          t.backend.unsnoozeThread(t.id);
          break;
      }
      const next = t.refresh();
      await waitFor(() => t.github.queries.length > asked, "the next look");
      expect(t.attempts(t.ref)).toBe(0);
      t.github.hold = null;
      release();
      await next;
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it.each(["stopping", "deleting"] as const)("holds once the user is %s its coordinator", async how => {
      // Deleting one holds the workers it started. Stopping it also holds the PRs it follows on others' workers.
      const t = await setUp(how === "deleting", { watch: false });
      const coordinator = t.parent ?? await t.start("coordinate", "local");
      if (how === "stopping") {
        t.backend.watchThread(coordinator, t.id, ["finished"]);
        await t.backend.interruptThread(coordinator);
      } else await t.backend.deleteThread(coordinator, false);
      t.conflict(t.ref);
      await t.refresh();
      expect(t.link(t.id, t.ref)?.conflictResolution).toMatchObject({ paused: true, attempts: 0 });
      if (how === "deleting") {
        // Not a stop, so more work doesn't lift it.
        await say(t, t.id, "Fix the tests");
        await t.refresh();
        expect(t.link(t.id, t.ref)?.conflictResolution).toEqual({ paused: true, attempts: 0, blocked: false });
      }
      await t.backend.setConflictResolution(t.id, t.link(t.id, t.ref)!.id, true);
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it.each([false, true])("resumes on a PR a stopped thread only follows with work for the thread implementing it (refused first=%s)", async refused => {
      const t = await setUp(false);
      const follower = await t.start("coordinate", "local");
      const state = () => t.link(t.id, t.ref)?.conflictResolution;
      t.backend.watchThread(follower, t.id, ["finished"]);
      await t.backend.interruptThread(follower);
      await later();
      await say(t, follower, "Carry on");
      expect(state()).toMatchObject({ paused: true, stopped: true });
      if (refused) await say(t, t.id, "Fix the docs, but please don't push");
      await say(t, t.id, "Run the linter");
      expect(state()).toEqual(refused ? { paused: true, attempts: 0, blocked: false } : undefined);
      await t.backend.shutdown();
    });

    it("keeps one PR paused that the user names to the stopped thread that started its thread", async () => {
      const t = await setUp(true, { watch: false });
      await t.backend.interruptThread(t.parent!);
      await say(t, t.parent!, `Pause conflict resolution on ${t.ref}`);
      await say(t, t.parent!, "Fix the docs");
      expect(t.link(t.id, t.ref)?.conflictResolution).toEqual({ paused: true, attempts: 0, blocked: false });
      await t.backend.shutdown();
    });

    it("only holds back a thread told not to push if it's stopped", async () => {
      const t = await setUp(false);
      await say(t, t.id, "Fix the docs, but please don't push");
      expect(t.link(t.id, t.ref)?.conflictResolution?.paused).not.toBe(true);
      await t.backend.shutdown();
    });

    /** Sends what the user typed and waits for its turn. */
    const say = async (t: Pick<Awaited<ReturnType<typeof setUp>>, "backend" | "results" | "statusOf">, id: string, text: string) => {
      const turns = t.results(id).length;
      t.backend.sendUserMessage(id, text);
      await waitFor(() => t.results(id).length > turns && t.statusOf(id) === "idle", "the turn on " + text);
    };

    /** Until the clock has moved on, so that what comes next is later. */
    const later = () => new Promise(resolve => setTimeout(resolve, 5));

    it.each([false, true])("waits after a Stop for the user's next work, not for anything else sent (restart=%s)", async restart => {
      const before = await setUp(true);
      const { id, ref } = before;
      await before.backend.interruptThread(id);
      before.conflict(ref);
      await before.refresh();
      expect(before.link(id, ref)?.conflictResolution).toEqual({ paused: true, stopped: true, attempts: 0, blocked: false });
      if (restart) await before.backend.shutdown();
      const t = restart ? await makeBackend(before.dir, { github: before.github }) : before;
      if (restart) await t.backend.resumeInterrupted();
      const state = () => t.thread(id)!.links.find(l => l.ref === ref)!.conflictResolution;
      for (const text of ["hold", "stop, please"]) await say(t, id, text);
      const others = [
        () => t.backend.sendMessage(id, "Fix the tests", before.parent),
        // Which mustn't make it last past the user's next message either.
        () => t.backend.sendMessage(id, "Fix the docs, but don't push", before.parent),
        // Neither a thread nor the user sent these: a schedule, say.
        () => t.backend.sendMessage(id, "Run the nightly checks"),
        () => t.backend["sendAnswers"](id, "answer", "Fix the tests", []),
        () => t.backend["deliverMessage"](id, "CI passed", { note: true, unsnooze: false }),
        () => t.backend["deliverMessage"](id, "A thread finished", { watch: [], unsnooze: false }),
      ];
      for (const send of others) {
        const turns = t.results(id).length;
        send();
        await waitFor(() => t.results(id).length > turns && t.statusOf(id) === "idle", "the turn");
        await t.backend.refreshLinks(id);
        expect(state()).toMatchObject({ paused: true, stopped: true, attempts: 0 });
      }
      await say(t, id, "Now fix the tests");
      expect(state()?.stopped).toBeUndefined();
      await t.backend.refreshLinks(id);
      expect(state()).toMatchObject({ paused: false, attempts: 1 });
      await t.backend.shutdown();
    });

    it.each(["by hand", "for one PR", "by a standing instruction", "by one in other words after a Stop", "by hand after a Stop", "before reasons were kept"])("stays paused %s through a Stop and more work", async how => {
      const t = await setUp(false);
      if (how === "for one PR") await t.backend.interruptThread(t.id);
      const linkId = t.link(t.id, t.ref)!.id;
      if (how === "by hand after a Stop") await t.backend.interruptThread(t.id);
      if (how.startsWith("by hand")) await t.backend.setConflictResolution(t.id, linkId, false);
      if (how === "for one PR") await say(t, t.id, `Pause conflict resolution on ${t.ref}`);
      if (how === "by a standing instruction") await say(t, t.id, "Don't push");
      if (how === "by one in other words after a Stop") {
        await t.backend.interruptThread(t.id);
        await say(t, t.id, "Fix the docs, but please don't push");
        await say(t, t.id, "Run the linter");
      }
      if (how === "before reasons were kept") t.store["db"].prepare("INSERT INTO conflict_resolution(pr, paused) VALUES (pr_key(?), 1)").run(t.ref);
      await t.backend.interruptThread(t.id);
      await say(t, t.id, "Now fix the tests");
      t.conflict(t.ref);
      await t.refresh();
      expect(t.link(t.id, t.ref)?.conflictResolution).toEqual({ paused: true, attempts: 0, blocked: false });
      await t.backend.setConflictResolution(t.id, linkId, true);
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("resumes on threads a stopped one started with the user's message to either, but not on one stopped by itself", async () => {
      const t = await setUp(true);
      const state = () => t.link(t.id, t.ref)?.conflictResolution;
      const stopped = { paused: true, stopped: true, attempts: 0 };
      await t.backend.interruptThread(t.parent!);
      t.conflict(t.ref);
      await say(t, t.parent!, "hold");
      await t.refresh();
      expect(state()).toMatchObject(stopped);
      await say(t, t.id, "Now fix the tests");
      expect(state()?.paused).not.toBe(true);

      await t.backend.interruptThread(t.id);
      await t.backend.interruptThread(t.parent!);
      await later();
      await say(t, t.parent!, "Carry on");
      await t.refresh();
      expect(state()).toMatchObject(stopped);
      await say(t, t.id, "Now fix the build");
      expect(state()?.paused).not.toBe(true);

      await t.backend.interruptThread(t.parent!);
      expect(state()).toMatchObject(stopped);
      await later();
      const seen = t.events.length;
      t.backend.sendUserMessage(t.parent!, "Carry on");
      expect(state()?.paused).not.toBe(true);
      expect(t.events.slice(seen).some(e => e.type === "thread-updated" && e.thread.id === t.id && e.thread.links[0].conflictResolution?.paused !== true)).toBe(true);
      await waitFor(() => t.statusOf(t.parent!) === "idle", "the coordinator");
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("stays paused on threads a stopped one started once the user rules pushing out there", async () => {
      const t = await setUp(true);
      await t.backend.interruptThread(t.parent!);
      await say(t, t.parent!, "Fix the docs, but please don't push");
      await later();
      await say(t, t.parent!, "Carry on");
      const kept = { paused: true, attempts: 0, blocked: false };
      expect(t.link(t.id, t.ref)?.conflictResolution).toEqual(kept);
      // And on PRs they take on later.
      await t.backend.addLink(t.id, "https://github.com/acme/app/pull/99", "implementing");
      expect(t.link(t.id, "acme/app#99")?.conflictResolution).toEqual(kept);
      await t.backend.shutdown();
    });

    it.each(["later", "before its coordinator's next message"])("still waits for a message to a thread cut off %s, after lifting a stop", async when => {
      const t = await setUp(true);
      const cutOff = () => t.backend["cutOff"](t.id, "Cut off");
      if (when === "later") {
        await t.backend.interruptThread(t.id);
        await later();
        await say(t, t.id, "Now fix the tests");
        cutOff();
      } else {
        await t.backend.interruptThread(t.parent!);
        cutOff();
        await later();
        await say(t, t.parent!, "Carry on");
      }
      expect(t.link(t.id, t.ref)?.conflictResolution?.paused).not.toBe(true);
      t.conflict(t.ref);
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(0);
      await say(t, t.id, "Now fix the build");
      await t.refresh();
      expect(t.attempts(t.ref)).toBe(1);
      await t.backend.shutdown();
    });

    it("waits on a stopped thread that's open again after another resumed its PR", async () => {
      const t = await setUp(false);
      const other = await t.start("hello", "local");
      await t.backend.addLink(other, t.ref, "implementing");
      await t.backend.interruptThread(t.id);
      await later();
      await say(t, other, "Fix the tests");
      expect(t.link(t.id, t.ref)?.conflictResolution?.paused).toBe(true);
      await t.backend.settleThread(t.id);
      await say(t, other, "Fix the build");
      expect(t.link(t.id, t.ref)?.conflictResolution?.paused).not.toBe(true);
      await t.backend.settleThread(other);
      t.backend.unsettleThread(t.id);
      t.conflict(t.ref);
      await t.refresh();
      expect(t.link(t.id, t.ref)?.conflictResolution).toMatchObject({ paused: true, stopped: true, attempts: 0 });
      await t.backend.shutdown();
    });

    it("waits through queued messages that aren't the user's new work", async () => {
      const t = await setUp(true);
      const state = () => t.link(t.id, t.ref)?.conflictResolution;
      const busy = async (queue: () => void) => {
        t.backend.sendMessage(t.id, "slow", t.parent);
        await waitFor(() => t.statusOf(t.id) === "running", "the slow turn");
        queue();
        const items = t.store.listQueue(t.id);
        await t.backend.sendQueuedMessage(items[0].id, "now");
        await waitFor(() => !t.store.listQueue(t.id).length && t.statusOf(t.id) === "idle", "the queue");
        return items.length;
      };
      await t.backend.interruptThread(t.id);
      await later();
      expect(await busy(() => {
        t.backend.sendMessage(t.id, "Fix the tests", t.parent);
        t.backend.sendMessage(t.id, "Run the nightly checks");
        t.backend["deliverMessage"](t.id, "CI passed", { note: true, unsnooze: false });
        t.backend.sendUserMessage(t.id, "ok, hold on a sec");
      })).toBe(4);
      expect(state()).toMatchObject({ paused: true, stopped: true });
      await busy(() => t.backend.sendUserMessage(t.id, "Fix the tests"));
      expect(state()?.paused).not.toBe(true);
      await t.backend.shutdown();
    });

    it.each(["an agent's stop", "a linked desktop's stop", "being started on hold", "being started with a refusal"])("resumes with the user's work after %s, unless that ruled it out", async how => {
      const t = await setUp(true);
      let id = t.id;
      if (how === "an agent's stop") {
        // The coordinator stops itself, and with it the PR it follows on the thread it started.
        t.backend.watchThread(t.parent!, id, ["pr"]);
        await t.backend.interruptThread(t.parent!, { fromThread: t.parent });
      } else if (how === "a linked desktop's stop") await t.backend.stopDesktopWorker(id);
      else {
        id = await t.start(how === "being started on hold" ? "hold" : "do not push", "local");
        await t.backend.addLink(id, t.ref, "implementing");
      }
      const state = () => t.link(id, t.ref)?.conflictResolution;
      const stays = how === "being started with a refusal";
      expect(state()).toEqual({ paused: true, ...(!stays && { stopped: true }), attempts: 0, blocked: false });
      await later();
      await say(t, id, "Fix the tests");
      expect(!!state()?.paused).toBe(stays);
      await t.backend.shutdown();
    });

    it("goes by when queued messages were sent, not when their turns start", async () => {
      const t = await setUp(false);
      const state = () => t.link(t.id, t.ref)?.conflictResolution;
      const drained = () => waitFor(() => !t.backend.getQueue(t.id).items.length && t.statusOf(t.id) === "idle", "the queue");
      t.backend.sendUserMessage(t.id, "slow");
      await waitFor(() => t.statusOf(t.id) === "running", "the slow turn");
      t.backend.sendUserMessage(t.id, "Then fix the tests");
      await later();
      await t.backend.interruptThread(t.id);
      await drained();
      expect(state()).toMatchObject({ paused: true, stopped: true });
      const release = holdNextTurn(t.runners.at(-1)!);
      t.backend.sendUserMessage(t.id, "Fix the tests");
      expect(state()?.paused).not.toBe(true);
      await later();
      for (const text of ["stop", "Fix the build instead"]) {
        t.backend.sendUserMessage(t.id, text);
        await later();
      }
      expect(state()?.paused).toBe(true);
      release();
      await drained();
      expect(state()?.paused).not.toBe(true);
      await t.backend.shutdown();
    });

    it("waits, and is reported once, after its coordinator was stopped while waiting for a report, until that thread's next message", async () => {
      let finish!: () => void;
      const finished = new Promise<void>(resolve => (finish = resolve));
      const t = await setUp(true, { watch: false, fake: { backgroundRuns: () => finished, reportsBackground: () => false } });
      await t.backend.setPermissionMode(t.parent!, "bypassPermissions");
      await t.send(t.parent!, "background");
      finish();
      await waitFor(() => t.statusOf(t.parent!) === "running", "the wait for the report");
      await t.backend.interruptThread(t.parent!);
      t.conflict(t.ref);
      // The Stop paused this too; the user allows it again.
      await t.backend.setConflictResolution(t.id, t.link(t.id, t.ref)!.id, true);
      for (let i = 0; i < 2; i++) await t.refresh();
      expect([t.attempts(t.ref), t.alerts()]).toEqual([0, 1]);
      await t.backend.shutdown();
      const next = await makeBackend(t.dir, { github: t.github });
      await next.backend.resumeInterrupted();
      await next.backend.refreshLinks(t.id);
      const attempts = () => next.thread(t.id)!.links.find(link => link.ref === t.ref)?.conflictResolution?.attempts ?? 0;
      expect([attempts(), next.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")]).toEqual([0, []]);
      const turns = next.results(t.parent!).length;
      next.backend.sendMessage(t.parent!, "carry on");
      await waitFor(() => next.results(t.parent!).length > turns && next.statusOf(t.parent!) === "idle", "the message's turn");
      await next.backend.refreshLinks(t.id);
      expect(attempts()).toBe(1);
      await next.backend.shutdown();
    });

    it("leaves the thread failed if its session can't start", async () => {
      const t = await setUp(false);
      await t.backend.shutdown();
      t.conflict(t.ref);
      const next = await makeBackend(t.dir, { github: t.github, runner: () => { throw new Error("no agent here"); } });
      await next.backend.resumeInterrupted();
      await next.backend.refreshLinks(t.id);
      expect(next.thread(t.id)).toMatchObject({ status: "error", error: "no agent here" });
      expect(next.thread(t.id)!.links[0].conflictResolution).toMatchObject({ attempts: 1, blocked: true });
      await next.backend.shutdown();
    });

    it("can only be turned on or off from the thread with the link", async () => {
      const t = await setUp(false);
      const other = await t.start("hello", "local");
      const link = t.link(t.id, t.ref)!;
      await expect(t.backend.setConflictResolution(other, link.id, false)).rejects.toThrow(/Unknown link/);
      expect(t.link(t.id, t.ref)?.conflictResolution).toBeUndefined();
      await t.backend.shutdown();
    });

    it("isn't reported again after a restart", async () => {
      const t = await setUp(false);
      await t.fail(t.id);
      t.conflict(t.ref);
      await t.refresh();
      expect(t.alerts()).toBe(1);
      t.backend.markThreadSeen(t.id);
      await t.backend.shutdown();
      const next = await makeBackend(t.dir, { github: t.github });
      await next.backend.resumeInterrupted();
      await next.backend.refreshLinks(t.id);
      expect(next.statusOf(t.id)).toBe("error");
      expect(next.events.filter(e => e.type === "thread-attention" && e.reason === "pr-conflict")).toEqual([]);
      await next.backend.shutdown();
    });
  });

  /** A conflict put off for `first`, whose turn hasn't reached the agent yet, with "second" behind that. */
  const putOffConflict = async (first = "ship it", reply = "I ended my turn. The rebase is half done.") => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const runner = t.runners.at(-1)!;
    const end = holdNextTurn(runner);
    const path = t.thread(id)!.cwd;
    t.github.setStatus("acme/app", number, { conflicts: true, head: sh(path, "rev-parse", "HEAD"), target: { repo: "acme/app", branch: sh(path, "branch", "--show-current"), base: "main", baseHead: "base" } });
    await t.backend.refreshLinks(id);
    await waitFor(() => t.statusOf(id) === "running" && t.link(id, ref)!.conflictResolution?.attempts === 1, "the attempt");
    for (const text of [first, "second"]) t.backend.sendMessage(id, text);
    expect((runner as unknown as { hooks: RunnerHooks }).hooks.note!()).toBe(YIELD_NOTE);
    runner.conflictReply = reply;
    const next = holdNextTurn(runner);
    end();
    await waitFor(() => t.backend.getQueue(id).items.length === 1, "the message");
    return { ...t, id, ref, runner, next };
  };

  it("keeps an attempt that's put off when the turn in between is cut short to send a message now", async () => {
    const t = await putOffConflict("slow");
    const sent = vi.spyOn(t.runner, "send");
    t.next();
    await new Promise((r) => setTimeout(r, 20));
    sent.mockClear();
    await t.backend.sendQueuedMessage(t.backend.getQueue(t.id).items[0].id, "now");
    await waitFor(() => sent.mock.calls.length === 1, "the message sent now");
    expect(sent.mock.calls[0][0]).toMatchObject({ text: "second", preferences: expect.stringContaining(CONTINUE_NOTE) });
    await waitFor(() => t.statusOf(t.id) === "idle", "the end");
    expect(t.link(t.id, t.ref)!.conflictResolution).toMatchObject({ attempts: 1, blocked: true });
    await t.backend.shutdown();
  });

  it("leaves a conflict that's put off to the user once they stop the idle thread", async () => {
    const t = await putOffConflict();
    t.backend.pauseForUser(t.id);
    t.next();
    await waitFor(() => t.statusOf(t.id) === "idle", "the message");
    expect(t.backend["conflicts"].attempting(t.id)).toBe(true);
    await t.backend.interruptThread(t.id);
    expect(t.link(t.id, t.ref)!.conflictResolution).toMatchObject({ attempts: 1, blocked: true });
    await t.backend.shutdown();
  });

  it.each([true, false])("gives up a conflict that was put off when the message's turn is cut off, and holds only what's queued (a message waits: %s)", async (waits) => {
    const t = await putOffConflict("slow");
    if (!waits) t.backend.removeQueuedMessage(t.backend.getQueue(t.id).items[0].id);
    t.next();
    await waitFor(() => t.statusOf(t.id) === "running", "the message");
    // As a usage stop does.
    vi.spyOn(t.backend as unknown as { stopped(): unknown }, "stopped").mockReturnValue(true);
    const text = t.backend["conflictCutOff"](t.id, "Cut off.");
    expect(text).toBe("Cut off. The merge conflict it had put off was given up, so check the worktree for an unfinished rebase or merge first.");
    t.backend["endTurnWithError"](t.id, "Cut off.");
    t.backend["update"](t.id, { status: "error", error: text });
    expect(t.link(t.id, t.ref)!.conflictResolution).toMatchObject({ attempts: 1, blocked: true });
    expect(t.backend["yields"].putOff(t.id)).toBeUndefined();
    if (waits) expect(t.backend.getQueue(t.id)).toMatchObject({ items: [{ text: "second" }], paused: expect.any(String) });
    else expect(t.backend.getQueue(t.id)).toMatchObject({ items: [], paused: null });
    await t.backend.shutdown();
  });

  it("puts off another agent's work beside the conflict, not in place of it", async () => {
    const t = await putOffConflict();
    expect((t.runner as unknown as { hooks: RunnerHooks }).hooks.note!()).toBeUndefined();
    t.backend.sendMessage(t.id, "third");
    expect((t.runner as unknown as { hooks: RunnerHooks }).hooks.note!()).toBe(YIELD_NOTE);
    expect(t.backend["turnWork"](t.id)).toEqual({ other: true, conflict: true });
    t.next();
    await t.backend.shutdown();
  });

  it("lets a turn that was asked to end still ask for another attempt", async () => {
    const t = await putOffConflict("ship it", "CONFLICT_RETRY");
    expect(t.link(t.id, t.ref)!.conflictResolution).toMatchObject({ attempts: 1, blocked: false });
    expect(t.backend["conflicts"].attempting(t.id)).toBe(false);
    t.next();
    await t.backend.shutdown();
  });

  it.each([true, false])("resumes a message's turn after a restart, not the conflict put off for it (paused: %s)", async (paused) => {
    const before = await putOffConflict();
    const { id } = before;
    if (paused) before.backend["conflicts"].pauseConflict(before.ref);
    // As if the agent had read the message, so that it's told of the restart rather than sent it again.
    const received = new Set(before.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" ? [event.uuid!] : []));
    await before.backend.shutdown();
    const t = await makeBackend(before.dir, { github: before.github, backend: { readTranscript: async () => ({ received, compactedAt: null }) } });
    const turns = t.results(id).length;
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    onTestFinished(() => sent.mockRestore());
    await t.backend.resumeInterrupted();
    await waitFor(() => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length, "both messages");
    expect(sent.mock.calls[0][0].text).not.toContain("was resolving");
    expect(t.results(id).slice(turns).map((r) => r.ok)).toEqual([true, true]);
    await t.backend.shutdown();
  });

  it.each(["paused", "given up"])("goes on with only the user's work once an attempt put off with it is %s", async (how) => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref } = t.pr(id);
    const yields = t.backend["yields"];
    yields.tell(id);
    t.backend["conflicts"]["conflictTurns"].set(id, "acme/app#1");
    yields.turnEnded(id, true, { conflict: true });
    yields.tell(id);
    yields.turnEnded(id, true, { direct: 5, conflict: true });
    if (how === "paused") t.backend["conflicts"].pauseConflict(ref);
    else t.backend["conflicts"].finishConflict(id, false);
    expect(t.backend["workToResume"](id)).toEqual({ direct: 5, dropped: ["conflict"] });
    expect(t.backend["conflicts"].attempting(id)).toBe(false);
    // The agent put off both, so it's told which is off.
    const sent = vi.spyOn(FakeRunner.prototype, "send");
    onTestFinished(() => sent.mockRestore());
    t.store.enqueue({ id: "status", threadId: id, text: "What's the status?", attachments: [], createdAt: Date.now() });
    t.backend["drainQueue"](id);
    await waitFor(() => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length, "the message");
    expect(sent.mock.calls.at(-1)![0]).toMatchObject({ text: "What's the status?", preferences: expect.stringContaining("Of that earlier work, leave out resolving the merge conflict: that was called off") });
    await t.backend.shutdown();
  });

  it.each(["sent", "withdrawn", "withdrawn after conflicts were paused", "withdrawn after the attempt was given up"])("keeps the attempt open while a queued message goes first (%s)", async (how) => {
    const t = await ghProject();
    const id = await t.start("openpr");
    const { ref, number } = t.pr(id);
    await t.backend.refreshLinks(id);
    const runner = t.runners.at(-1)!;
    const end = holdNextTurn(runner);
    const path = t.thread(id)!.cwd;
    t.github.setStatus("acme/app", number, { conflicts: true, head: sh(path, "rev-parse", "HEAD"), target: { repo: "acme/app", branch: sh(path, "branch", "--show-current"), base: "main", baseHead: "base" } });
    await t.backend.refreshLinks(id);
    const state = () => t.link(id, ref)!.conflictResolution;
    await waitFor(() => state()?.attempts === 1 && t.statusOf(id) === "running", "the attempt");
    t.backend.sendMessage(id, "What's the status?");
    expect((runner as unknown as { hooks: RunnerHooks }).hooks.note!()).toBe(YIELD_NOTE);
    runner.conflictReply = "I ended my turn. The rebase is half done.";
    const [{ id: message }] = t.backend.getQueue(id).items;
    const turns = t.results(id).length;
    if (how !== "sent") t.backend.updateQueuedMessage(message, { editing: true, editor: "w" });
    const next = holdNextTurn(runner);
    end();
    await waitFor(() => t.results(id).length === turns + 1, "the turn's end");
    expect(state()).toMatchObject({ attempts: 1, blocked: false });
    if (how.includes("paused")) t.backend["conflicts"].pauseConflict(ref);
    // As a failed turn or a restart does.
    if (how.includes("given up")) t.backend["conflicts"].finishConflict(id, false);
    if (how !== "sent") t.backend.removeQueuedMessage(message);
    const goesOn = !how.includes("after");
    await waitFor(() => t.statusOf(id) === (goesOn ? "running" : "idle"), "what comes next");
    next();
    await waitFor(() => t.statusOf(id) === "idle", "the end");
    expect(t.results(id)).toHaveLength(turns + (goesOn ? 2 : 1));
    expect(state()).toMatchObject({ attempts: 1, blocked: true });
    await t.backend.shutdown();
  });

  describe("an attempt a restart cuts off", () => {
    // Every fake session adds to the same usage, which starts over once it's full.
    beforeEach(resetFakeUsage);
    afterEach(() => vi.restoreAllMocks());

    /** A thread in the middle of its first attempt, whose agent never gets further on its own. */
    const attempting = async ({ child = false, provider = "claude" as "claude" | "codex" } = {}) => {
      const t = await ghProject();
      if (provider === "codex") await t.backend.updateSettings({ providers: ["claude", "codex"] });
      const parent = child ? await t.start("coordinate", "local") : undefined;
      const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions", provider }, parent);
      await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "worker");
      await t.backend.refreshLinks(id);
      const { ref, number } = t.pr(id);
      const path = t.thread(id)!.worktreePath!;
      const commit = (text: string) => {
        writeFileSync(join(path, "shared.txt"), text);
        sh(path, "add", ".");
        sh(path, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", text);
      };
      // Both sides change the same file, so a rebase or merge stops halfway.
      const branch = t.thread(id)!.branch!;
      sh(path, "switch", "-qc", "moved-base");
      commit("theirs");
      sh(path, "switch", "-q", branch);
      commit("ours");
      t.github.setStatus("acme/app", number, { conflicts: true, head: sh(path, "rev-parse", "HEAD"), target: { repo: "acme/app", branch, base: "main", baseHead: "base" } });
      stall(t, id);
      await t.backend.refreshLinks(id);
      await waitFor(() => t.link(id, ref)?.conflictResolution?.attempts === 1 && t.statusOf(id) === "running", "the attempt");
      return { ...t, id, ref, parent, path };
    };
    type Attempting = Awaited<ReturnType<typeof attempting>>;
    /** Has the thread's agent take far longer than the test over its next turns. */
    const stall = (t: Pick<Attempting, "runners" | "runnerThreads">, id: string) => {
      const runner = t.runners[t.runnerThreads.findLastIndex(thread => thread.id === id)];
      runner["timeScale"] = 10_000;
    };
    const restart = (t: { dir: string; github: Attempting["github"] }, fake?: FakeRunnerOptions) => makeBackend(t.dir, { github: t.github, fake });
    type Backend = Awaited<ReturnType<typeof restart>>;
    const state = (t: Backend, id: string) => t.thread(id)!.links[0].conflictResolution;
    const errors = (t: Backend, id: string) => t.store.listEvents(id).flatMap(({ event }) => event.kind === "error" ? [event.text] : []);
    const prompts = (t: Backend, id: string) => t.backend.getEvents(id).filter(({ event }) => event.kind === "user" && event.text.includes("now conflicts")).length;
    const stop = (path: string, how: string) => expect(() => sh(path, "-c", "user.name=t", "-c", "user.email=t@localhost", how, "moved-base")).toThrow();
    /** Restarts, tries to resume the thread, and checks that its attempt was given up with its queue held. */
    const givenUp = async (t: Backend, id: string, why: string | RegExp, attempts = 1) => {
      await t.backend.resumeInterrupted();
      await t.backend.refreshLinks(id);
      expect(t.runnersCreated()).toBe(0);
      expect(t.statusOf(id)).toBe("idle");
      expect(state(t, id)).toMatchObject({ attempts, blocked: true });
      const [text] = errors(t, id).slice(-1);
      expect(text).toMatch(why);
      expect(text).toContain("check the worktree for an unfinished rebase or merge first");
      expect(text).toContain("until you allow it from the PR menu");
      expect(t.queued(id)).toEqual(["queued"]);
      expect(t.backend.getQueue(id).paused).toBeTruthy();
    };

    it.each(["rebase", "merge"])("goes on as the same attempt in an unfinished %s, before what's queued", async how => {
      const first = await attempting();
      const { id, path } = first;
      stop(path, how);
      const unfinished = sh(path, "status");
      expect(unfinished).toMatch(how === "rebase" ? /rebase in progress/ : /unmerged paths/);
      first.backend.sendMessage(id, "queued");
      await first.backend.shutdown();

      const t = await restart(first);
      expect(t.statusOf(id)).toBe("running");
      await t.backend.refreshLinks(id);
      expect(state(t, id)).toEqual({ paused: false, attempts: 1, blocked: false });
      const sent = vi.spyOn(FakeRunner.prototype, "send");
      await t.backend.resumeInterrupted();
      const [note] = sent.mock.calls.map(([input]) => input.text);
      expect(note.startsWith(RESUME_NUDGE)).toBe(true);
      expect(note).toContain(`resolving ${first.ref}'s conflict`);
      expect(note).toContain("unfinished rebase or merge");
      await waitFor(() => t.results(id).length === 3 && t.statusOf(id) === "idle", "the resumed and queued turns");
      expect(sent.mock.calls.map(([input]) => input.text).slice(1)).toEqual(["queued"]);
      expect(sh(path, "status")).toBe(unfinished);
      expect(prompts(t, id)).toBe(1);
      expect(errors(t, id)).toEqual([]);
      // The resumed turn asked for a decision, which ends the attempt as it would have without the restart.
      expect(state(t, id)).toEqual({ paused: false, attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("goes on after an older version added an update from GitHub to its turn", async () => {
      const first = await attempting();
      const { id } = first;
      first.store.appendEvent(id, { kind: "user", text: "[From Nimis: GitHub acme/app: Issue #5 opened.]", uuid: "update", watchUpdates: [{ github: "GitHub acme/app: Issue #5 opened.", warning: false }] });
      await first.backend.shutdown();
      const t = await restart(first);
      expect(t.statusOf(id)).toBe("running");
      expect(state(t, id)).toEqual({ paused: false, attempts: 1, blocked: false });
      const sent = vi.spyOn(FakeRunner.prototype, "send");
      await t.backend.resumeInterrupted();
      expect(sent.mock.calls[0][0].text).toContain(`resolving ${first.ref}'s conflict`);
      await waitFor(() => t.statusOf(id) === "idle", "the resumed turn");
      expect(errors(t, id)).toEqual([]);
      await t.backend.shutdown();
    });

    it("allows another try if the resumed turn reports a transient failure", async () => {
      const first = await attempting();
      await first.backend.shutdown();
      const t = await restart(first);
      vi.spyOn(FakeRunner.prototype, "send").mockImplementationOnce(function (this: FakeRunner, ...args) {
        vi.mocked(FakeRunner.prototype.send).mockRestore();
        this.conflictReply = "CONFLICT_RETRY";
        return this.send(...args);
      });
      await t.backend.resumeInterrupted();
      await waitFor(() => t.results(first.id).length >= 2 && t.statusOf(first.id) === "idle", "the resumed turn");
      await t.backend.refreshLinks(first.id);
      // The agent reports the same after each, up to the limit.
      await waitFor(() => state(t, first.id)?.attempts === 3 && t.statusOf(first.id) === "idle", "the other attempts");
      const attempts = t.backend.getEvents(first.id).flatMap(({ event }) => event.kind === "user" ? event.text.match(/Attempt \d/) ?? [] : []);
      expect(attempts).toEqual(["Attempt 1", "Attempt 2", "Attempt 3"]);
      await t.backend.shutdown();
    });

    it("spends no other attempt over several restarts, and stops once a resumed turn takes Nimis down", async () => {
      const first = await attempting();
      const { id } = first;
      first.backend.sendMessage(id, "queued");
      await first.backend.shutdown();
      const sent = vi.spyOn(FakeRunner.prototype, "send");
      for (let i = 0; i < 2; i++) {
        const t = await restart(first, { timeScale: 10_000 });
        await t.backend.resumeInterrupted();
        expect(sent).toHaveBeenCalledTimes(i + 1);
        expect(sent.mock.calls[i][0].text).toContain("still the same attempt");
        expect(state(t, id)).toEqual({ paused: false, attempts: 1, blocked: false });
        if (i) await crash(t);
        else await t.backend.shutdown();
      }
      const last = await restart(first);
      await givenUp(last, id, /already been resumed once/);
      await last.backend.shutdown();
    });

    it("sends its instructions again if the agent never got them", async () => {
      const first = await attempting();
      await first.backend.shutdown();
      const t = await makeBackend(first.dir, { github: first.github, backend: { readTranscript: async () => ({ received: new Set(["earlier"]), compactedAt: null }) } });
      const sent = vi.spyOn(FakeRunner.prototype, "send");
      await t.backend.resumeInterrupted();
      expect(sent.mock.calls.map(([input]) => input.text)).toEqual([expect.stringContaining("Attempt 1/3")]);
      await waitFor(() => t.statusOf(first.id) === "idle", "the turn");
      expect(state(t, first.id)).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it.each(["delivered", "undelivered", "undelivered with another message", "undelivered with a copy the user sent", "unknown", "unknown with a surviving session"])("goes on in Codex unless messages have to be checked first (instructions %s)", async how => {
      const first = await attempting({ provider: "codex" });
      const { id } = first;
      await first.backend.shutdown();
      if (how.endsWith("message")) first.store.appendEvent(id, { kind: "user", text: "and this", uuid: "later" });
      const instructions = first.store.listEvents(id).findLast(({ event }) => event.kind === "user" && event.text.includes("Attempt 1/3"))!.event as { uuid: string };
      const copied = (instructions as { text?: string }).text!;
      if (how.endsWith("the user sent")) first.store.appendEvent(id, { kind: "user", text: copied, uuid: "later", fromUser: true });
      const received = new Set(how.startsWith("unknown") ? [] : [how === "delivered" ? instructions.uuid : "earlier"]);
      const t = await makeBackend(first.dir, { github: first.github, backend: { readTranscript: async () => ({ received, compactedAt: null, codex: {} }) } });
      const sent = vi.spyOn(FakeRunner.prototype, "send");
      if (how.endsWith("surviving session")) t.backend["leftovers"] = Promise.resolve({ crashed: false, stopped: new Set([id]), uncleared: new Set<string>() });
      await t.backend.resumeInterrupted();
      if (how === "delivered" || how === "undelivered") {
        expect(sent.mock.calls.map(([input]) => input.text)).toEqual([expect.stringContaining(how === "delivered" ? "still the same attempt" : "Attempt 1/3")]);
        await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "the turn");
        expect(errors(t, id)).toEqual([]);
      } else {
        expect(t.runnersCreated()).toBe(0);
        expect(errors(t, id).at(-1)).toMatch(how.startsWith("unknown") ? /^Nimis quit during this turn\. .*The interrupted turn.*unfinished rebase or merge/ : /restored 1 message .*unfinished rebase or merge/);
        // Nimis's own instructions aren't queued, where sending them would start an uncounted attempt.
        expect(t.queued(id)).toEqual(how.startsWith("unknown") ? [] : [how.endsWith("the user sent") ? copied : "and this"]);
        expect(!!t.backend.getQueue(id).paused).toBe(!how.startsWith("unknown"));
      }
      expect(state(t, id)).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("stays stopped after a Stop that hadn't landed", async () => {
      const first = await attempting();
      const { id } = first;
      const runner = first.runners[first.runnerThreads.findLastIndex(thread => thread.id === id)];
      vi.spyOn(runner, "interrupt").mockReturnValue(new Promise(() => {}));
      first.backend.sendMessage(id, "queued");
      void first.backend.interruptThread(id);
      await first.backend.shutdown();
      const t = await restart(first);
      await givenUp(t, id, /^The turn was stopped\./);
      expect(state(t, id)).toMatchObject({ paused: true, stopped: true });
      // The next message lifts the stop, but the attempt it cut off still needs a look.
      t.backend.sendUserMessage(id, "Now fix the tests");
      await waitFor(() => t.results(id).length === 2, "the message's turn");
      await t.backend.refreshLinks(id);
      expect(state(t, id)).toEqual({ paused: false, attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("stays stopped after a Stop while it waits to be resumed", async () => {
      const first = await attempting();
      first.backend.sendMessage(first.id, "queued");
      await first.backend.shutdown();
      const t = await restart(first);
      await t.backend.interruptThread(first.id);
      await givenUp(t, first.id, /stopped before it resumed/);
      expect(state(t, first.id)).toMatchObject({ paused: true, stopped: true });
      await t.backend.shutdown();
    });

    it.each(["a stop of the thread that started it", "the PR menu", "Settings", "a remembered hold", "the resume setting"])("isn't resumed if ruled out by %s during it", async how => {
      const first = await attempting({ child: true });
      const { id, parent } = first;
      if (how.startsWith("a stop")) await first.backend.interruptThread(parent!);
      if (how === "the PR menu") await first.backend.setConflictResolution(id, first.link(id, first.ref)!.id, false);
      if (how === "Settings") await first.backend.updateSettings({ resolveConflicts: false });
      if (how === "the resume setting") await first.backend.updateSettings({ resumeOnLaunch: false });
      if (how === "a remembered hold") {
        await first.backend.createAssistant({});
        first.backend.changeAssistantMemory(first.backend.getAssistantMemory().version, {
          action: "save", id: null, note: { category: "Holds", text: "Pause work", why: "", when: "", projectId: first.project.id, threadId: id },
        });
      }
      // It pauses attempts to come, not the turn under way.
      expect(first.statusOf(id)).toBe("running");
      first.backend.sendMessage(id, "queued", parent);
      await first.backend.shutdown();
      const t = await restart(first);
      await givenUp(t, id, how === "the resume setting" ? /^Nimis quit during this turn\. The interrupted turn was/ : how === "Settings" ? /off in Settings/ : /is paused/);
      await t.backend.shutdown();
    });

    it.each(["usage limit", "plan mode", "removed link", "private thread", "two crashes", "surviving session"])("keeps to what holds other cut-off turns, or no longer lets it resolve conflicts (%s)", async how => {
      const first = await attempting();
      const { id, ref } = first;
      first.backend.sendMessage(id, "queued");
      if (how === "removed link") first.backend.removeLink(id, first.link(id, ref)!.id);
      await first.backend.shutdown();
      if (how === "usage limit") first.store.setSetting("usageStopPercent", 10);
      if (how === "plan mode") first.store.updateThread(id, { permissionMode: "plan" });
      if (how === "private thread") first.store["db"].prepare("UPDATE threads SET privacy = 'private' WHERE id = ?").run(id);
      const T0 = "Thu Dec 24 22:00:00 2026";
      if (how === "two crashes") {
        first.store.setSetting("quitting", false);
        first.store.setSetting("sessionProcesses", [{ launch: "before", pid: 100, started: T0, threadId: "gone", provider: "claude" }]);
        first.store.setSetting("unexpectedStops", [Date.now() - 30 * 60_000]);
      }
      const t = await makeBackend(first.dir, { github: first.github, backend: { processSystem: new FakeProcesses([processRow(1, 0, 1, T0, "launchd"), processRow(10, 1, 10, T0, "nimis")]) } });
      if (how === "surviving session") t.backend["leftovers"] = Promise.resolve({ crashed: false, stopped: new Set<string>(), uncleared: new Set([id]) });
      await t.backend.resumeInterrupted();
      expect(t.runnersCreated()).toBe(0);
      expect(t.store.getThread(id)?.status).toBe("idle");
      expect(t.store.conflictWorkers()).toEqual([]);
      expect({ ...t.store["db"].prepare("SELECT attempts, blocked FROM conflict_resolution").get() }).toEqual({ attempts: 1, blocked: 1 });
      expect(errors(t, id).at(-1)).toContain("check the worktree for an unfinished rebase or merge first");
      expect(errors(t, id).at(-1)).toMatch({ "usage limit": /^Nimis stopped Claude/, "plan mode": /current permissions/, "removed link": /no longer implements the PR.*merge first\.$/, "private thread": /^Nimis quit during this turn\. The interrupted turn.*merge first\.$/, "two crashes": /twice within an hour/, "surviving session": /earlier session/ }[how]!);
      expect(t.store.listQueue(id).map(item => item.text)).toEqual(["queued"]);
      expect(t.backend["queuePaused"].get(id)).toMatch({ "usage limit": /weekly usage limit/, "two crashes": /twice within an hour/, "surviving session": /earlier session/i }[how] ?? /was stopped/);
      await t.backend.shutdown();
    });

    it("is given up if its turn never started, and can be tried again", async () => {
      const first = await attempting();
      await first.backend.shutdown();
      // Nimis went down between claiming the attempt and sending its instructions.
      first.store["db"].prepare("DELETE FROM events WHERE thread_id = ? AND json LIKE '%Attempt 1/3%'").run(first.id);
      first.store.updateThread(first.id, { status: "idle" });
      const t = await restart(first);
      expect(t.store.conflictWorkers()).toEqual([]);
      expect(state(t, first.id)).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.resumeInterrupted();
      await t.backend.setConflictResolution(first.id, t.thread(first.id)!.links[0].id, true);
      await waitFor(() => state(t, first.id)?.attempts === 2, "the retry");
      await t.backend.shutdown();
    });

    it("waits its turn behind other threads, still claimed, and goes on at once with a message from the user", async () => {
      const first = await attempting({ child: true });
      const { id, parent } = first;
      stall(first, parent!);
      first.backend.sendMessage(parent!, "coordinate more");
      await waitFor(() => first.statusOf(parent!) === "running", "the coordinator's turn");
      await first.backend.shutdown();
      const t = await makeBackend(first.dir, { github: first.github, backend: { resumeGapMs: 600_000 } });
      const sent = vi.spyOn(FakeRunner.prototype, "send");
      const resuming = t.backend.resumeInterrupted();
      await waitFor(() => t.runnersCreated() === 1, "the coordinator's resume");
      await t.backend.refreshLinks(id);
      expect(t.runnerThreads.map(thread => thread.id)).toEqual([parent]);
      expect(t.backend.getThread(id)).toMatchObject({ status: "running", resumeWait: expect.any(String) });
      expect(state(t, id)).toEqual({ paused: false, attempts: 1, blocked: false });
      t.backend.sendUserMessage(id, "Mind the docs");
      await resuming;
      expect(sent.mock.calls.slice(1).map(([input]) => input.text)).toEqual([expect.stringContaining("still the same attempt"), "Mind the docs"]);
      await t.backend.shutdown();
    });

    it("says it was settled if it's settled while it waits", async () => {
      const first = await attempting();
      first.backend.sendMessage(first.id, "queued");
      await first.backend.shutdown();
      const t = await restart(first);
      await t.backend.settleThread(first.id);
      await t.backend.resumeInterrupted();
      expect(t.runnersCreated()).toBe(0);
      expect(t.backend.getQueue(first.id)).toMatchObject({ paused: "The thread was settled.", items: [{ text: "queued" }] });
      expect(state(t, first.id)).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("says why its queue is paused when the usage limit stops it with Nimis open", async () => {
      const t = await attempting();
      t.backend.sendMessage(t.id, "queued");
      await t.backend.updateSettings({ usageStopPercent: 10 });
      await waitFor(() => t.statusOf(t.id) === "idle", "the stop");
      expect(t.backend.getQueue(t.id)).toMatchObject({ paused: expect.stringContaining("weekly usage limit"), items: [{ text: "queued" }] });
      expect(t.link(t.id, t.ref)?.conflictResolution).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("doesn't offer a retry after the third attempt", async () => {
      const first = await attempting();
      await first.backend.updateSettings({ resumeOnLaunch: false });
      await first.backend.shutdown();
      first.store["db"].exec("UPDATE conflict_resolution SET attempts = 3");
      const t = await restart(first);
      expect(errors(t, first.id).at(-1)).toMatch(/unfinished rebase or merge first\. That was the last of three attempts/);
      expect(state(t, first.id)).toMatchObject({ attempts: 3, blocked: true });
      await t.backend.shutdown();
    });

    it("holds what was written while its earlier session was checked if it's stopped then", async () => {
      const first = await attempting();
      await first.backend.shutdown();
      const t = await restart(first);
      t.backend["checkingSessions"].add(first.id);
      t.backend.sendUserMessage(first.id, "Also fix the docs");
      await t.backend.interruptThread(first.id);
      await t.backend.resumeInterrupted();
      expect(t.runnersCreated()).toBe(0);
      expect(t.backend.getQueue(first.id)).toMatchObject({ paused: expect.any(String), items: [{ text: "Also fix the docs" }] });
      expect(state(t, first.id)).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("leaves an agent that paused it able to resume its queue", async () => {
      const first = await attempting({ child: true });
      first.backend.sendMessage(first.id, "queued", first.parent);
      await first.backend.shutdown();
      const t = await restart(first);
      await t.backend.interruptThread(first.id, { pauseQueue: true, fromThread: first.parent });
      expect(t.backend.getQueue(first.id).paused).toBeTruthy();
      expect(t.backend["queuePausedBy"].get(first.id)).toBe(first.parent);
      await t.backend.shutdown();
    });

    it("says what to check, with its queue held, if its session can't start", async () => {
      const first = await attempting();
      first.backend.sendMessage(first.id, "queued");
      await first.backend.shutdown();
      const t = await makeBackend(first.dir, { github: first.github, runner: () => { throw new Error("no agent here"); } });
      await t.backend.resumeInterrupted();
      expect(t.statusOf(first.id)).toBe("idle");
      expect(errors(t, first.id).at(-1)).toMatch(/no agent here\. The interrupted turn was.*unfinished rebase or merge first/);
      expect(t.queued(first.id)).toEqual(["queued"]);
      expect(t.backend.getQueue(first.id).paused).toBeTruthy();
      expect(state(t, first.id)).toMatchObject({ attempts: 1, blocked: true });
      await t.backend.shutdown();
    });

    it("is resumed if the user lifts the stop that paused it first", async () => {
      const first = await attempting({ child: true });
      const { id, parent } = first;
      await first.backend.interruptThread(parent!);
      expect(first.link(id, first.ref)?.conflictResolution).toMatchObject({ paused: true, stopped: true });
      await first.backend.shutdown();
      const t = await restart(first);
      t.backend.sendUserMessage(parent!, "carry on");
      await t.backend.resumeInterrupted();
      await waitFor(() => t.results(id).length === 2 && t.statusOf(id) === "idle", "the resumed turn");
      expect(errors(t, id)).toEqual([]);
      expect(state(t, id)).toMatchObject({ paused: false, attempts: 1 });
      await t.backend.shutdown();
    });
  });

  it.each([false, true])("resolves existing conflicts independently of CI notes (child=%s)", async child => {
    const t = await ghProject();
    expect(t.backend.getSettings().resolveConflicts).toBe(true);
    await t.backend.updateSettings({ notifyPrActivity: true, resolveConflicts: false });
    const parent = child ? (await t.backend.createAssistant({ permissionMode: "bypassPermissions" })).id : undefined;
    if (parent) {
      t.backend.sendMessage(parent, "hello");
      await waitFor(() => t.statusOf(parent) === "idle", "parent ready");
    }
    const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "openpr", workspace: "worktree", permissionMode: "bypassPermissions" }, parent);
    await waitFor(() => t.results(id).length === 1 && t.statusOf(id) === "idle", "first turn");
    await t.backend.refreshLinks(id);
    const { ref, number } = t.pr(id);
    const link = () => t.link(id, ref)!;
    const pause = (on: boolean) => t.backend.setConflictResolution(id, link().id, !on);
    const refresh = () => t.backend.refreshLinks(id);
    const attempts = () => link().conflictResolution?.attempts ?? 0;
    await t.send(id, "conflictpr");
    await refresh();
    expect(attempts()).toBe(0);
    await pause(true);
    await t.backend.updateSettings({ resolveConflicts: true });
    await t.send(id, "ordinary follow-up");
    await refresh();
    expect(attempts()).toBe(0);
    t.github.setStatus("acme/app", number, { conflicts: null });
    await pause(false);
    expect(attempts()).toBe(0);
    t.github.setStatus("acme/app", number, { conflicts: true });
    await refresh();
    await waitFor(() => link().conflictResolution?.blocked === true, "decision escalated");
    await refresh();
    expect(attempts()).toBe(1);
    const messages = t.backend.getEvents(id).flatMap(({ event }) => event.kind === "user" && event.text.includes("now conflicts") ? [event.text] : []);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("Resolve the conflict preserving both sides");
    expect(messages[0]).toContain("CONFLICT_RETRY");
    expect(messages[0]).not.toMatch(/respect holds|never merge|push within|infer approval/i);
    // The timeline shows a short summary, not the instructions.
    const note = t.backend.getEvents(id).findLast(({ event }) => event.kind === "user" && event.text === messages[0])!.event as { text: string };
    expect(describeInput(note)).toMatchObject({ kind: "notice", heading: "Merge conflict", warning: true });
    t.runners.at(-1)!.conflictReply = "CONFLICT_RETRY";
    await pause(false);
    await waitFor(() => attempts() === 3 && t.statusOf(id) === "idle", "retry limit");
    await refresh();
    expect(attempts()).toBe(3);
    expect(t.backend.getEvents(id).filter(({ event }) => event.kind === "error" && event.text.includes("three attempts"))).toHaveLength(1);
    t.github.setStatus("acme/app", number, { conflicts: false });
    await refresh();
    expect(attempts()).toBe(0);
    await t.send(id, "pause conflict resolution");
    await t.send(id, "ordinary message");
    t.github.setStatus("acme/app", number, { conflicts: true });
    await refresh();
    expect(link().conflictResolution?.paused).toBe(true);
    expect(attempts()).toBe(0);
    t.github.setStatus("acme/app", number, { head: "someone-else" });
    await pause(false);
    expect(link().conflictResolution?.paused).toBe(true);
    expect(attempts()).toBe(0);
    t.backend.shutdown();
  });
});

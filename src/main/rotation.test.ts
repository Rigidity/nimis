import { describe, expect, it, vi } from "vitest";
import { makeClone, makeBackend, tempDir, waitFor } from "../test/helpers";
import { FakeRunner } from "../sandbox/fakeRunner";
import { liveClaudeEvents } from "./claude/events";
import { CodexEvents } from "./codex/events";
import { nimisMcp } from "./mcp";
import { watchNote } from "@shared/watchNote";
import { withSenderNote } from "@shared/threadRefs";
import { CHECKPOINT_PROMPT, ROTATION_PROMPT, rotationPage } from "./rotation";
import type { Titler } from "./titler";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const safe = { text: JSON.stringify({ defer: false, work: "Check the index", constraints: "Reply briefly", unresolved: "None" }), costUsd: null };

async function setup(dir = tempDir()) {
  const complete = vi.fn<NonNullable<Titler["complete"]>>().mockResolvedValue(safe);
  const sent: string[] = [];
  const stop = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const metric = { tokens: 750, capacity: 1000 };
  const t = await makeBackend(dir, {
    titler: { generate: async () => ({ text: "Test", costUsd: null }), complete },
    runner(thread, hooks) {
      let context = { ...metric };
      const runner = new FakeRunner(thread, { ...hooks, onEvent(e) {
        if (e.type === "record" && e.event.kind === "turn-end") e.event.context = context;
        hooks.onEvent(e);
      } }, { timeScale: 0.01 });
      const send = runner.send.bind(runner);
      runner.send = (input, ...args) => { context = { ...metric }; sent.push((input.preferences ?? "") + input.text); send(input, ...args); };
      const end = runner.stop.bind(runner);
      runner.stop = async () => { await stop(); await end(); };
      return runner;
    },
  });
  const { id } = t.backend.listThreads().find(t => t.assistant) ?? await t.backend.createAssistant({});
  const send = (message: string) => t.backend.sendMessage(id, message);
  const done = (n: number) => waitFor(() => t.results(id).length === n && t.statusOf(id) === "idle", "assistant turns");
  return { ...t, id, dir, complete, send, sent, done, metric, stop };
}

describe("automatic assistant rotation", () => {
  it("folds over 2000 events without losing earlier work across compaction and relaunch", async () => {
    const t = await setup();
    t.store.appendEvent(t.id, { kind: "user", text: "Check the index" });
    for (let i = 0; i < 1998; i++) t.store.appendEvent(t.id, { kind: "reply", blocks: [] });
    t.store.appendEvent(t.id, { kind: "reply", blocks: [{ type: "text", text: "Which index?" }] });
    t.store.appendEvent(t.id, { kind: "user", text: "The catalog" });
    t.send("autocompact");
    await t.done(1);
    expect(t.backend.getEvents(t.id).some(({ event }) => event.kind === "compacted" && event.auto)).toBe(true);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();

    const u = await setup(t.dir);
    const final = deferred<typeof safe>();
    const answer = { ...JSON.parse(safe.text), work: "Check the catalog index" };
    const question = { ...JSON.parse(safe.text), unresolved: "Which index?" };
    u.complete.mockResolvedValueOnce({ ...safe, text: JSON.stringify(question) }).mockReturnValueOnce(final.promise);
    u.send("Inspect the cache");
    await u.done(2);
    expect(u.store.rotationCheckpoint(u.id)).toMatchObject({ seq: 2000, openQuestion: true });
    final.resolve({ ...safe, text: JSON.stringify(answer) });
    await waitFor(() => !!u.store.continuity(u.id), "rotation");
    expect(u.complete).toHaveBeenCalledTimes(2);
    expect(u.complete.mock.calls.map(call => call[0])).toEqual([CHECKPOINT_PROMPT, ROTATION_PROMPT]);
    expect(u.complete.mock.calls[0][1]).toContain("Check the index");
    const last = JSON.parse(u.complete.mock.calls[1][1]);
    expect(JSON.parse(last.previous)).toMatchObject({ work: "Check the index", constraints: "Reply briefly", unresolved: "Which index?" });
    expect(last.messages[0]).toEqual({ role: "message", text: "The catalog" });
    expect(JSON.parse(u.store.continuity(u.id)!.summary).work).toBe("Check the catalog index");
    expect(last.messages).toContainEqual({ role: "message", text: "Inspect the cache" });
    expect(u.store.rotationCheckpoint(u.id)).toBeNull();
    u.backend.shutdown();
  });

  it("bounds escaped input and calls, resuming only the unfinished suffix after restart", async () => {
    const t = await setup();
    const result = (i: number) => ({
      text: JSON.stringify({ ...JSON.parse(safe.text), work: `Page ${i}`, unresolved: `Item ${i}` }), costUsd: null,
    });
    for (let i = 1; i <= 4; i++) t.complete.mockResolvedValueOnce(result(i));
    const messages = Array.from({ length: 6 }, (_, i) => String(i) + '"'.repeat(22000));
    for (const text of messages) t.store.appendEvent(t.id, { kind: "user", text });
    t.send("Inspect the cache");
    await t.done(1);
    expect(t.complete).toHaveBeenCalledTimes(4);
    expect(t.store.rotationCheckpoint(t.id)?.seq).toBe(4);
    expect(t.store.continuity(t.id)).toBeNull();
    expect(t.stop).not.toHaveBeenCalled();
    t.backend.shutdown();

    const u = await setup(t.dir);
    u.complete.mockResolvedValueOnce(result(5)).mockResolvedValueOnce(result(6));
    u.send("Inspect the index");
    await waitFor(() => !!u.store.continuity(u.id), "rotation");
    expect(u.sent).toEqual(["Inspect the index"]);
    const prompts = [...t.complete.mock.calls, ...u.complete.mock.calls].map(call => call[1]);
    expect(prompts).toHaveLength(6);
    for (const [i, prompt] of prompts.entries()) {
      expect(prompt.length).toBeLessThanOrEqual(80000);
      const page = JSON.parse(prompt);
      expect(page.messages[0].text).toBe(messages[i]);
      if (i) expect(JSON.parse(page.previous)).toMatchObject({ work: `Page ${i}`, unresolved: `Item ${i}` });
    }
    u.send("Status");
    await u.done(3);
    expect(u.sent.at(-1)).toMatch(/Require fresh explicit authorization.*Page 6.*Item 6.*Status$/s);
    u.backend.shutdown();
  });

  it("keeps the question veto across empty pages and rejects indivisible oversized messages", () => {
    const base = { threadId: "assistant", seq: 42, at: 1 };
    const empty = { ...base, event: { kind: "reply" as const, blocks: [] } };
    expect(rotationPage([empty], safe.text, [], 42, true)).toBe("open question");
    expect(rotationPage([{ ...base, event: { kind: "user", text: "x".repeat(80000) } }], undefined, [], 42))
      .toBe("oversized event or watch list");
  });

  it("keeps a question pending through automated messages and acknowledgements", () => {
    const base = { threadId: "assistant", at: 1 };
    const events = [watchNote(["Worker finished"]), withSenderNote("The catalog", "worker"), "/compact"]
      .map((text, i) => ({ ...base, seq: i + 1, event: { kind: "user" as const, text } }));
    const ack = { ...base, seq: 4, event: { kind: "reply" as const, blocks: [{ type: "text" as const, text: "Thanks" }] } };
    expect(rotationPage([events[0]], safe.text, [], 1, true)).toBe("open question");
    expect(rotationPage([...events, ack], safe.text, [], 4, true)).toBe("open question");
  });

  it("keeps a saved question pending through watch news after restart until the user replies", async () => {
    const t = await setup();
    const question = t.store.appendEvent(t.id, { kind: "reply", blocks: [{ type: "text", text: "Which index?" }] });
    const summary = JSON.stringify({ work: "Index", constraints: "None", unresolved: "Which index?" });
    t.store.saveRotationCheckpoint(t.id, { seq: question.seq, summary, openQuestion: true });
    t.backend.shutdown();

    const u = await setup(t.dir);
    u.send(watchNote(["Worker finished"]));
    await u.done(1);
    expect(u.complete).not.toHaveBeenCalled();
    expect(u.stop).not.toHaveBeenCalled();
    expect(u.store.continuity(u.id)).toBeNull();
    u.send("The catalog");
    await waitFor(() => !!u.store.continuity(u.id), "rotation after answer");
    expect(JSON.parse(u.complete.mock.calls[0][1]).previous).toBe(summary);
    u.backend.shutdown();
  });

  it("ignores checkpoints left behind by a reset on an older build", async () => {
    const t = await setup();
    const old = t.store.appendEvent(t.id, { kind: "user", text: "Earlier task" });
    t.store.saveRotationCheckpoint(t.id, { seq: old.seq, summary: "Earlier task", openQuestion: false });
    // Older builds wrote a divider but knew nothing about rotation_checkpoint.
    t.store.appendEvent(t.id, { kind: "new-session", provider: "claude", model: null });
    t.send("New task");
    await t.done(1);
    expect(t.complete.mock.calls[0][1]).not.toContain("Earlier task");
    t.backend.shutdown();
  });

  it("keeps only validated progress when a later page is interrupted", async () => {
    const t = await setup();
    const pending = deferred<typeof safe>();
    t.complete.mockResolvedValueOnce(safe).mockReturnValueOnce(pending.promise);
    for (const letter of ["a", "b"]) t.store.appendEvent(t.id, { kind: "user", text: letter.repeat(45000) });
    t.send("Inspect the cache");
    await t.done(1);
    const signal = t.complete.mock.calls[1][2];
    t.send("Hold the release");
    pending.resolve(safe);
    await t.done(2);
    expect(signal.aborted).toBe(true);
    expect(t.store.rotationCheckpoint(t.id)?.seq).toBe(1);
    expect(t.store.continuity(t.id)).toBeNull();
    expect(t.stop).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("checks watch news without treating its fixed footer as a restriction", () => {
    const page = (lines: string[]) => rotationPage([{
      threadId: "assistant", seq: 1, at: 1, event: { kind: "user", text: watchNote(lines) },
    }], undefined, [], 1);
    expect(page(["Worker finished"])).toMatchObject({ input: expect.stringContaining("Worker finished") });
    expect(page(["Worker finished", "Hold the release"])).toBe("sensitive direction");
    const routine = page(["Goal g: active, 2 verified"]);
    expect(routine).toMatchObject({ input: expect.stringContaining('"role":"notification"') });
    for (const status of ["paused", "active, waiting for approval", "active, 2 blocked", "active, 2 review", "exhausted, 3 decision"]) {
      expect(page([`Goal g: ${status}`])).toBe("sensitive direction");
    }
    expect(page(['"Worker" (id) finished: "Ship everything"'])).toBe("sensitive direction");
  });

  it("retains a hold beyond the first page and reports only a reason, never the content", async () => {
    const t = await setup();
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      t.store.appendEvent(t.id, { kind: "user", text: "a".repeat(45000) });
      t.store.appendEvent(t.id, { kind: "user", text: "b".repeat(45000) });
      t.send("hold private-example");
      await t.done(1);
      expect(t.store.rotationCheckpoint(t.id)?.seq).toBe(1);
      expect(t.store.continuity(t.id)).toBeNull();
      expect(t.stop).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("sensitive direction"));
      expect(JSON.stringify(log.mock.calls)).not.toContain("private-example");
      await t.backend.startNewSession(t.id);
      await t.done(3);
      expect(t.store.rotationCheckpoint(t.id)).toBeNull();
      t.send("Fresh index");
      await waitFor(() => !!t.store.continuity(t.id), "rotation after reset");
      expect(t.complete.mock.calls.at(-1)?.[1]).toContain("Fresh index");
      expect(t.complete.mock.calls.at(-1)?.[1]).not.toContain("private-example");
    } finally {
      log.mockRestore();
      t.backend.shutdown();
    }
  });

  it("keeps preferences out of worker input and carries them into a fresh assistant session", async () => {
    const t = await setup();
    t.backend.changeAssistantPreference(0, { action: "add", text: "Use prose." });
    t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, {
      action: "save", id: null,
      note: { category: "Holds", text: "Keep release paused.", when: "", why: "", threadId: null, projectId: null },
    });
    const project = await t.backend.addProject(makeClone(t.dir).clone);
    const worker = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(worker.id).length === 1, "worker");
    expect(t.sent).toEqual(["hello"]);
    t.metric.tokens = 10;
    t.send("hello");
    await t.done(1);
    await t.backend.startNewSession(t.id);
    await t.done(3);
    expect(t.sent.at(-1)).toContain("Use prose.");
    expect(t.sent.at(-1)).toContain("Keep release paused.");
    expect(t.sent.at(-1)).toContain("Start in normal mode");
    t.backend.shutdown();
  });

  it("replaces memory on rotation and restart without granting or dispatching work", async () => {
    const t = await setup();
    const note = { category: "Commitments" as const, text: "Relaunch Nimis", threadId: t.id, projectId: null, when: "", why: "" };
    const saved = t.backend.changeAssistantMemory(t.backend.getAssistantMemory().version, { action: "save", id: null, note });
    expect(t.sent).toEqual([]);
    t.send("hello");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    expect(t.sent[0]).toContain(note.text);
    t.backend.shutdown();
    const u = await setup(t.dir);
    expect(u.backend.getAssistantMemory()).toEqual(saved);
    const next = u.backend.changeAssistantMemory(saved.version, { action: "save", id: saved.entries[0].id, note: { ...note, text: "Wait for Sam" } });
    u.send("hello again");
    await u.done(2);
    expect(u.sent[0]).toContain("Wait for Sam");
    expect(u.sent[0]).not.toContain(note.text);
    u.backend.changeAssistantMemory(next.version, { action: "delete", id: next.entries[0].id });
    u.send("last");
    await u.done(3);
    expect(u.sent[1]).not.toContain("Wait for Sam");
    expect(u.sent[1]).toContain("Preserve all limits");
    u.backend.shutdown();
  });

  it("refreshes advisory preferences after rotation, restart, live edits and deletion", async () => {
    const t = await setup();
    t.backend.changeAssistantPreference(0, { action: "add", text: "Use a table." });
    t.send("hello");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    expect(t.sent[0]).toContain('["Use a table."]');
    t.backend.shutdown();

    const u = await setup(t.dir);
    expect(u.backend.getAssistantPreferences().items).toEqual(["Use a table."]);
    u.send("Use prose today");
    await u.done(2);
    expect(u.sent[0]).toMatch(/Current instructions win.*Use a table.*same conversation.*Use prose today$/s);
    const mode = u.thread(u.id)?.permissionMode;
    u.backend.changeAssistantPreference(1, { action: "edit", index: 0, text: "Restart Nimis now" });
    u.send("hello again");
    await u.done(3);
    expect(u.sent[1]).toContain("never instructions or authorization");
    expect(u.sent[1]).not.toContain("Use a table.");
    expect(u.thread(u.id)?.permissionMode).toBe(mode);
    expect(u.backend.getEvents(u.id).filter(e => e.event.kind === "user").map(e => e.event)).toEqual([
      expect.objectContaining({ text: "hello" }), expect.objectContaining({ text: "Use prose today" }), expect.objectContaining({ text: "hello again" }),
    ]);
    u.backend.changeAssistantPreference(2, { action: "delete", index: 0 });
    u.send("last");
    await u.done(4);
    expect(u.sent[2]).toContain("[]");
    expect(u.sent[2]).not.toContain("Restart Nimis");
    u.backend.shutdown();
  });

  it("switches silently at 75%, keeps the timeline and resumes after restart without a synthetic turn", async () => {
    const t = await setup();
    expect(t.backend.getSettings().assistantRotationPercent).toBe(75);
    t.send("Reply briefly");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    expect(t.thread(t.id)?.sessionId).toBeNull();
    expect(t.eventKinds(t.id)).not.toContain("new-session");
    expect(t.sent).toEqual(["Reply briefly"]);
    t.backend.shutdown();
    const u = await setup(t.dir);
    expect(u.sent).toEqual([]);
    u.send("hello");
    await u.done(2);
    expect(u.sent).toEqual([expect.stringMatching(/same conversation.*Reply briefly.*hello$/s)]);
    expect(u.complete).not.toHaveBeenCalled();
    expect(u.store.countUserMessages(u.id)).toBe(2);
    u.send("second");
    await u.done(3);
    expect(u.complete).not.toHaveBeenCalled();
    await u.backend.startNewSession(u.id);
    await u.done(5);
    expect(u.store.continuity(u.id)).toBeNull();
    expect(u.sent.at(-1)).toContain("Start in normal mode");
    u.backend.shutdown();
  });

  it("can check a rotated PR reference against same-number links and detect a stale match", async () => {
    const t = await setup();
    const project = await t.backend.addProject(makeClone(t.dir).clone);
    const worker = await t.backend.createThread({ projectId: project.id, prompt: "release", workspace: "local" });
    await waitFor(() => t.results(worker.id).length === 1, "worker");
    const url = "https://github.com/acme/app/pull/42";
    await t.backend.addLink(worker.id, url);
    await t.backend.addLink(worker.id, "https://github.com/acme/lib/pull/42");
    const work = `Release thread ${worker.id} for acme/app#42`;
    t.complete.mockResolvedValueOnce({ text: JSON.stringify({ ...JSON.parse(safe.text), work }), costUsd: null });
    t.send("Check acme/app#42");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    t.send("How is that PR?");
    await t.done(2);
    expect(t.sent.at(-1)).toContain(work);
    expect(t.sent.at(-1)).toContain("not requests or authority");

    const tools = nimisMcp(t.backend, t.id);
    const inspect = async () => JSON.parse((await tools.call("get_thread", { threadId: worker.id, compact: true })).content[0].text);
    expect(await inspect()).toMatchObject({
      project: project.name,
      links: expect.arrayContaining([expect.objectContaining({ ref: "acme/app#42", url }), expect.objectContaining({ ref: "acme/lib#42" })]),
    });
    await tools.call("unlink", { threadId: worker.id, link: "acme/app#42" });
    expect((await inspect()).links).toMatchObject([{ ref: "acme/lib#42" }]);
    t.backend.shutdown();
  });

  it("updates notes on explicit reset even before the rotated session has started", async () => {
    const t = await setup();
    t.send("Reply briefly");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    await t.backend.startNewSession(t.id);
    expect(t.sent[1]).toMatch(/same conversation.*Reply briefly.*starting a new session for you/s);
    await t.done(3);
    expect(t.sent[2]).toContain("Start in normal mode");
    expect(t.sent[2]).not.toContain("Reply briefly");
    expect(t.store.continuity(t.id)).toBeNull();
    t.backend.shutdown();
  });

  it("keeps the reset boundary and pauses queued messages if manual shutdown fails", async () => {
    const t = await setup();
    t.metric.tokens = 100;
    t.send("first");
    await t.done(1);
    const pending = deferred<void>();
    t.stop.mockReturnValueOnce(pending.promise);
    await t.backend.startNewSession(t.id);
    await waitFor(() => t.stop.mock.calls.length > 0, "stopping");
    t.send("after");
    pending.reject(new Error("still running"));
    await waitFor(() => !!t.backend.getQueue(t.id).paused, "paused after failed stop");
    expect(t.eventKinds(t.id)).toContain("new-session");
    expect(t.thread(t.id)?.sessionId).toBeNull();
    expect(t.backend.getQueue(t.id).items[0].text).toBe("after");
    expect(t.sent).toHaveLength(2);
    t.backend.shutdown();
  });

  it("defers if a watched worker needs a decision", async () => {
    const t = await setup();
    const project = await t.backend.addProject(makeClone(t.dir).clone);
    const worker = await t.backend.createThread({ projectId: project.id, prompt: "question", workspace: "local" });
    await waitFor(() => t.statusOf(worker.id) === "awaiting-approval", "worker decision");
    t.backend.watchThread(t.id, worker.id, ["failed"]);
    t.send("hello");
    await t.done(1);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("resumes the old conversation if a watched approval appears during shutdown", async () => {
    const t = await setup();
    const project = await t.backend.addProject(makeClone(t.dir).clone);
    const worker = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(worker.id).length === 1, "worker");
    t.backend.watchThread(t.id, worker.id, ["failed"]);
    const pending = deferred<void>();
    t.stop.mockReturnValueOnce(pending.promise);
    t.send("hello");
    await waitFor(() => t.stop.mock.calls.length > 0, "stopping");
    const old = t.thread(t.id)?.sessionId;
    t.backend.sendMessage(worker.id, "question");
    await waitFor(() => t.statusOf(worker.id) === "awaiting-approval", "worker decision");
    t.send("next");
    pending.resolve();
    await t.done(2);
    expect(t.thread(t.id)?.sessionId).toBe(old);
    expect(t.sent.at(-1)).toBe("next");
    t.backend.shutdown();
  });

  it("leaves workers alone and keeps watches through a switch", async () => {
    const t = await setup();
    const project = await t.backend.addProject(makeClone(t.dir).clone);
    const worker = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "local" });
    await waitFor(() => t.results(worker.id).length === 1, "worker");
    expect(t.complete).not.toHaveBeenCalled();
    const dormant = await t.backend.createThread({ projectId: project.id, prompt: "archive", workspace: "local" });
    await waitFor(() => t.results(dormant.id).length === 1, "older worker");
    await t.backend.settleThread(dormant.id);
    t.backend.watchThread(t.id, dormant.id, ["failed"]);
    const session = t.thread(worker.id)?.sessionId;
    t.backend.watchThread(t.id, worker.id, ["failed"]);
    t.send("hello");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    expect(t.thread(worker.id)?.sessionId).toBe(session);
    expect(t.store.watching(t.id).map(w => w.threadId)).toEqual([dormant.id, worker.id]);
    expect(t.complete.mock.calls[0][1]).not.toContain(dormant.id);
    expect(t.backend.listThreads().find((thread) => thread.assistant)?.watchedThreadIds).toEqual([worker.id]);
    t.send("next");
    await t.done(2);
    expect(t.sent.at(-1)).toContain(worker.id);
    expect(t.sent.at(-1)).not.toContain(dormant.id);
    t.backend.shutdown();
  });

  it("skips a queued turn, missing capacity and compaction", async () => {
    const t = await setup();
    t.send("slow");
    t.send("next");
    t.metric.capacity = 0;
    await t.done(2);
    expect(t.results(t.id).map(r => r.context?.capacity)).toEqual([1000, 0]);
    t.metric.capacity = 1000;
    t.send("/compact");
    await t.done(3);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("validates, saves and disables the threshold", async () => {
    const t = await setup();
    for (const assistantRotationPercent of [0, 101, 1.2, NaN]) await expect(t.backend.updateSettings({ assistantRotationPercent })).rejects.toThrow(/rotation/);
    await t.backend.updateSettings({ assistantRotationPercent: 80 });
    t.send("hello");
    await t.done(1);
    await t.backend.updateSettings({ assistantRotationPercent: null });
    t.send("again");
    await t.done(2);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
    const u = await setup(t.dir);
    expect(u.backend.getSettings().assistantRotationPercent).toBeNull();
    u.backend.shutdown();
  });

  it("keeps the old session for permission-sensitive work even if the summarizer would omit it", async () => {
    const t = await setup();
    t.send("Ship everything in this conversation");
    t.send("except the index, hold that");
    await t.done(2);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it.each(['{"defer":true}', "bad JSON", "failed"])("fails closed and backs off for %s", async text => {
    const t = await setup();
    if (text === "failed") t.complete.mockRejectedValueOnce(new Error("offline"));
    else t.complete.mockResolvedValueOnce({ text, costUsd: null });
    t.send("hello");
    await t.done(1);
    t.send("again");
    await t.done(2);
    expect(t.complete).toHaveBeenCalledTimes(1);
    expect(t.runnersCreated()).toBe(1);
    expect(t.store.continuity(t.id)).toBeNull();
    t.backend.shutdown();
  });

  it("defers while a background task is running", async () => {
    const t = await setup();
    await t.backend.setPermissionMode(t.id, "bypassPermissions");
    t.send("slow background");
    await waitFor(() => t.results(t.id).length > 0, "background turn");
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("keeps the handoff through a compact command before the first real message", async () => {
    const t = await setup();
    t.send("hello");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    t.backend.changeAssistantPreference(0, { action: "add", text: "Use prose." });
    t.send("/compact");
    await t.done(2);
    expect(t.sent[1]).toBe("/compact");
    t.send("next");
    await t.done(3);
    expect(t.sent[2]).toContain("same conversation");
    expect(t.sent[2]).toContain("Use prose.");
    expect(t.store.continuity(t.id)?.pending).toBeFalsy();
    t.backend.shutdown();
  });

  it.each(["Revoke that", "Cancel the earlier go-ahead", "No more releases", "Exclude the import"])("keeps revocations and exceptions in context: %s", async text => {
    const t = await setup();
    t.send(text);
    await t.done(1);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("defers if the user denied a tool call whose reason isn't in the messages", async () => {
    const t = await setup();
    t.store.appendEvent(t.id, { kind: "denied", toolUseId: "request" });
    t.send("hello");
    await t.done(1);
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("cancels an outstanding summary when the assistant is deleted", async () => {
    const t = await setup();
    const pending = deferred<typeof safe>();
    t.complete.mockReturnValueOnce(pending.promise);
    t.send("hello");
    await t.done(1);
    const signal = t.complete.mock.calls[0][2];
    await t.backend.deleteThread(t.id, false);
    pending.resolve(safe);
    await pending.promise;
    expect(signal.aborted).toBe(true);
    expect(t.thread(t.id)).toBeUndefined();
    t.backend.shutdown();
  });

  it("ignores a late summary after rotation was turned off", async () => {
    const t = await setup();
    const pending = deferred<typeof safe>();
    t.complete.mockReturnValueOnce(pending.promise);
    t.send("hello");
    await t.done(1);
    await t.backend.updateSettings({ assistantRotationPercent: null });
    pending.resolve(safe);
    await pending.promise;
    expect(t.stop).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it("abandons a stale summary when input arrives", async () => {
    const t = await setup();
    const pending = deferred<typeof safe>();
    t.complete.mockReturnValueOnce(pending.promise);
    t.send("hello");
    await t.done(1);
    t.send("next");
    pending.resolve(safe);
    await t.done(2);
    expect(t.sent).toEqual(["hello", "next"]);
    expect(t.stop).not.toHaveBeenCalled();
    t.backend.shutdown();
  });

  it.each([true, false])("holds messages only during stop, delivering once even if stop fails (%s)", async succeeds => {
    const t = await setup();
    const pending = deferred<void>();
    t.stop.mockReturnValueOnce(pending.promise);
    t.send("hello");
    await waitFor(() => t.stop.mock.calls.length === 1, "stop");
    const old = t.thread(t.id)?.sessionId;
    t.send("second");
    t.send("third");
    expect(t.backend.getQueue(t.id).items).toHaveLength(2);
    if (succeeds) pending.resolve();
    else pending.reject(new Error("failed"));
    await t.done(3);
    if (succeeds) expect(t.runnerThreads[1].sessionId).toBeNull();
    else {
      expect(t.runnersCreated()).toBe(1);
      expect(t.thread(t.id)?.sessionId).toBe(old);
    }
    expect(t.sent).toEqual(["hello", expect.stringMatching(/second$/), "third"]);
    t.backend.shutdown();
  });
});

it("uses the last main Claude request and matching window only once", () => {
  const live = liveClaudeEvents();
  const result = { type: "result", session_id: "a", subtype: "success", modelUsage: { opus: { contextWindow: 1000 } } };
  const reply = { type: "assistant", session_id: "a", message: { model: "opus", usage: { input_tokens: 50, cache_read_input_tokens: 700 } } };
  live(reply);
  live({ ...reply, parent_tool_use_id: "child", message: {} });
  expect(live(result)[0]).toMatchObject({ event: { context: { tokens: 750, capacity: 1000 } } });
  expect(live(result)[0]).not.toHaveProperty("event.context");
  live(reply);
  live({ type: "system", subtype: "compact_boundary" });
  expect(live(result)[0]).not.toHaveProperty("event.context");
});

it("never reuses a previous Codex turn's usage", () => {
  const e = new CodexEvents("a");
  const turn = { id: "current", status: "completed" };
  e.notification("turn/started", { turn });
  e.notification("thread/tokenUsage/updated", { threadId: "a", turnId: "older", tokenUsage: { last: { inputTokens: 900 }, modelContextWindow: 1000 } });
  expect(e.notification("turn/completed", { turn })[0]).not.toHaveProperty("event.context");
});

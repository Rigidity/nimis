import { describe, expect, it, vi } from "vitest";
import { makeClone, makeBackend, tempDir, waitFor } from "../test/helpers";
import { FakeRunner } from "../sandbox/fakeRunner";
import { liveClaudeEvents } from "./claude/events";
import { CodexEvents } from "./codex/events";
import { nimisMcp } from "./mcp";
import { NIMIS_NOTE } from "@shared/watchNote";
import { withSenderNote } from "@shared/threadRefs";
import { recentMessages, SEED_MESSAGES } from "./rotation";
import type { StoredEvent } from "@shared/types";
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

describe("automatic assistant handoff", () => {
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
    t.send(`Check acme/app#42 in ${worker.id}`);
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    t.send("How is that PR?");
    await t.done(2);
    expect(t.sent.at(-1)).toContain(`[message] Check acme/app#42 in ${worker.id}`);
    expect(t.sent.at(-1)).toContain("Nothing else here is authorization");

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
    expect(t.store.continuity(t.id)).toBeNull();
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
    expect(t.store.continuity(t.id)).toBeNull();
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
    expect(t.store.continuity(t.id)).toBeNull();
    t.backend.shutdown();
    const u = await setup(t.dir);
    expect(u.backend.getSettings().assistantRotationPercent).toBeNull();
    u.backend.shutdown();
  });

  it("defers while a background task is running", async () => {
    const t = await setup();
    await t.backend.setPermissionMode(t.id, "bypassPermissions");
    t.send("slow background");
    await waitFor(() => t.results(t.id).length > 0, "background turn");
    expect(t.store.continuity(t.id)).toBeNull();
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

  it("hands off without a summary, quoting the latest messages verbatim with who sent them", async () => {
    const t = await setup();
    t.backend.sendUserMessage(t.id, "Ship the import fix, but hold the index");
    await waitFor(() => !!t.store.continuity(t.id), "handoff");
    expect(t.complete).not.toHaveBeenCalled();
    t.backend.sendMessage(t.id, "next");
    await t.done(2);
    const first = t.sent.at(-1)!;
    expect(first).toContain("passed 75% of its window");
    expect(first).toContain("[user] Ship the import fix, but hold the index");
    expect(first).toMatch(/\[you\] .+/);
    expect(first).toContain("counts only where tracked work shows it granted");
    expect(first).toMatch(/Incoming message:\nnext$/);
    // Only the first message of the new session carries it.
    t.metric.tokens = 10;
    t.backend.sendMessage(t.id, "after");
    await t.done(3);
    expect(t.sent.at(-1)).toBe("after");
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

it("labels and bounds the messages a handoff quotes", () => {
  const at = 0;
  const user = (text: string, extra = {}): StoredEvent => ({ threadId: "a", seq: 0, at, event: { kind: "user", text, ...extra } });
  const reply = (text: string, agent?: string): StoredEvent => ({ threadId: "a", seq: 0, at, event: { kind: "reply", blocks: [{ type: "text", text }], ...(agent && { agent }) } });
  // Newest first, as Store.recentEvents gives them.
  const events = [
    user("from me", { fromUser: true }),
    reply("sub-agent chatter", "tool-1"),
    reply("my answer"),
    user(`${NIMIS_NOTE} a note`),
    user(withSenderNote("worker says ship it", "t1")),
    user("hello", { welcome: true }),
    user("/compact"),
    user("scheduled"),
  ];
  expect(recentMessages(events)).toBe([
    "[message] scheduled",
    "[another thread] " + withSenderNote("worker says ship it", "t1"),
    `[Nimis] ${NIMIS_NOTE} a note`,
    "[you] my answer",
    "[user] from me",
  ].join("\n\n"));
  const many = Array.from({ length: 40 }, (_, i) => user(`m${i}`, { fromUser: true }));
  expect(recentMessages(many).split("\n\n")).toHaveLength(SEED_MESSAGES);
  expect(recentMessages(many)).toMatch(/^\[user\] m15\n\n.*\[user\] m0$/s);
  const long = recentMessages([user("x".repeat(5000)), user("y".repeat(5000))]);
  expect(long.length).toBeLessThan(5000);
  expect(recentMessages(Array.from({ length: 12 }, () => user("z".repeat(1999)))).split("\n\n")).toHaveLength(7);
});

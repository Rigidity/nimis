import { describe, expect, it, vi } from "vitest";
import { SPOKEN_BRIEF_PROMPT } from "@shared/brief";
import { FakeRunner, resetFakeUsage } from "../sandbox/fakeRunner";
import { FakeTitler } from "../sandbox/fakeTitler";
import { makeBackend, makeProject, waitFor } from "../test/helpers";
import { Store } from "./db";

type T = Awaited<ReturnType<typeof makeProject>>;

const idle = (t: T, id: string) => t.statusOf(id) === "idle" && !t.backend.getQueue(id).items.length;
/** The seq of the thread's latest reply of its own. */
const lastReplySeq = (t: T, id: string) => t.backend.getEvents(id).findLast((e) => e.event.kind === "reply" && !e.event.agent)!.seq;

describe("reply headlines", () => {
  it("gives each finished turn's last reply a headline by rule, kept across a restart", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello there", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => idle(t, thread.id), "the turn");
    expect(t.thread(thread.id)!.headline).toEqual({ seq: lastReplySeq(t, thread.id), text: "You said: hello there", source: "rule" });
    // The renderer heard about it.
    expect(t.events).toContainEqual(expect.objectContaining({ type: "thread-updated", thread: expect.objectContaining({ id: thread.id, headline: expect.objectContaining({ text: "You said: hello there" }) }) }));
    // The title model's calls never wrote one: that's only for the assistant, with the setting on.
    expect((t.titler as FakeTitler).headlineRequests).toEqual([]);
    t.backend.shutdown();

    const u = await makeBackend(t.dir);
    expect(u.thread(thread.id)!.headline?.text).toBe("You said: hello there");
    u.backend.shutdown();
  });

  it("clears it after a turn that failed or was stopped, so it never shows words from before", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => idle(t, thread.id), "the first turn");
    expect(t.thread(thread.id)!.headline).not.toBeNull();
    t.backend.sendMessage(thread.id, "fail");
    await waitFor(() => t.statusOf(thread.id) === "error", "the failed turn");
    expect(t.thread(thread.id)!.headline).toBeNull();

    const asking = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    // Its first words ("Let me look...") are on their way somewhere: stopping the turn takes them away.
    expect(t.thread(asking.id)!.headline?.source).toBe("rule");
    await t.backend.interruptThread(asking.id);
    await waitFor(() => t.statusOf(asking.id) === "idle", "the stopped turn");
    expect(t.thread(asking.id)!.headline).toBeNull();
    t.backend.shutdown();
  });

  it("gives a reply with no prose an empty headline, and a turn with no reply none", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => idle(t, thread.id), "the first turn");
    t.backend.sendMessage(thread.id, "codeonly");
    await waitFor(() => t.results(thread.id).length === 2 && idle(t, thread.id), "the code-only turn");
    // The code block is the latest reply: "You said: hello" doesn't stand in for it.
    expect(t.thread(thread.id)!.headline).toEqual({ seq: lastReplySeq(t, thread.id), text: "", source: "rule" });
    t.backend.sendMessage(thread.id, "hello again");
    await waitFor(() => t.results(thread.id).length === 3 && idle(t, thread.id), "the third turn");
    expect(t.thread(thread.id)!.headline?.text).toBe("You said: hello again");
    t.backend.sendMessage(thread.id, "silent");
    await waitFor(() => t.results(thread.id).length === 4 && idle(t, thread.id), "the silent turn");
    expect(t.results(thread.id).at(-1)!.ok).toBe(true);
    expect(t.thread(thread.id)!.headline).toBeNull();
    t.backend.shutdown();
  });

  it("clears it when a turn is cut off without ending, as work stops at the usage limit", async () => {
    resetFakeUsage();
    const t = await makeProject();
    // A finished turn reports the plan's usage, which the limit is checked against.
    const first = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => idle(t, first.id), "a turn that reports usage");
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "use a tool", workspace: "local" });
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval");
    expect(t.thread(thread.id)!.headline?.text).toBeTruthy();
    await t.backend.updateSettings({ usageStopPercent: 10 });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the cut-off turn");
    expect(t.results(thread.id)).toHaveLength(0);
    expect(t.thread(thread.id)!.headline).toBeNull();
    t.backend.shutdown();
  });

  describe("by the model", () => {
    async function assistant(modelHeadlines: boolean) {
      const titler = new FakeTitler({ timeScale: 0.02, costUsd: 0, headlines: true });
      const t = await makeProject({ titler });
      await t.backend.updateSettings({ modelHeadlines });
      const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      return { t, titler, id };
    }

    it("is off by default, and leaves the rule's headline alone while off", async () => {
      const titler = new FakeTitler({ timeScale: 0.02, costUsd: 0, headlines: true });
      const t = await makeProject({ titler });
      expect(t.backend.getSettings().modelHeadlines).toBe(false);
      const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(id, "hello");
      await waitFor(() => idle(t, id), "the turn");
      expect(t.thread(id)!.headline).toMatchObject({ text: "You said: hello", source: "rule" });
      expect(titler.headlineRequests).toEqual([]);
      t.backend.shutdown();
    });

    it("preserves an explicit choice through a model rewrite and retires it on input", async () => {
      const { t, id } = await assistant(true);
      t.backend.sendMessage(id, "Exports ready.\n\n**Your choice:** CSV or JSON?");
      await waitFor(() => t.thread(id)?.headline?.source === "model", "the rewrite");
      expect(t.thread(id)?.headline?.choice).toBe("CSV or JSON?");
      t.backend.sendUserMessage(id, "silent");
      expect(t.thread(id)?.headline?.choice).toBeUndefined();
      await waitFor(() => idle(t, id), "the silent turn");
      expect(t.thread(id)?.headline).toBeNull();
      t.backend.shutdown();
    });

    it("rewrites the assistant's headline once its turn finishes, replacing the rule's", async () => {
      const { t, titler, id } = await assistant(true);
      t.backend.sendMessage(id, "hello");
      await waitFor(() => t.thread(id)!.headline?.source === "model", "the model's headline");
      expect(t.thread(id)!.headline).toEqual({ seq: lastReplySeq(t, id), text: "Model: You said: hello", source: "model" });
      expect(titler.headlineRequests).toEqual(["<reply>\nYou said: hello\n</reply>"]);
      // The rule's came first, at once.
      const sources = t.events.flatMap((e) => (e.type === "thread-updated" && e.thread.id === id && e.thread.headline ? [e.thread.headline.source] : []));
      expect(sources.indexOf("rule")).toBeLessThan(sources.indexOf("model"));
      t.backend.shutdown();
    });

    it("writes none for other threads", async () => {
      const { t, titler } = await assistant(true);
      const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
      await waitFor(() => idle(t, thread.id), "the turn");
      await new Promise((r) => setTimeout(r, 100));
      expect(t.thread(thread.id)!.headline?.source).toBe("rule");
      expect(titler.headlineRequests).toEqual([]);
      t.backend.shutdown();
    });

    it("keeps the rule's headline when the model fails", async () => {
      const { t, titler, id } = await assistant(true);
      t.backend.sendMessage(id, "noheadline please");
      await waitFor(() => titler.headlineRequests.length === 1 && idle(t, id), "the call");
      await new Promise((r) => setTimeout(r, 100));
      expect(t.thread(id)!.headline).toMatchObject({ text: "You said: noheadline please", source: "rule" });
      t.backend.shutdown();
    });

    it("cancels the call when the setting is turned off", async () => {
      const titler = new FakeTitler({ timeScale: 1, costUsd: 0, headlines: true });
      const t = await makeProject({ titler });
      await t.backend.updateSettings({ modelHeadlines: true });
      const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(id, "hello");
      await waitFor(() => titler.headlineRequests.length === 1, "the call");
      await t.backend.updateSettings({ modelHeadlines: false });
      await new Promise((r) => setTimeout(r, 1500));
      expect(t.thread(id)!.headline?.source).toBe("rule");
      t.backend.shutdown();
    });

    /** A slow fake model, and the signal of each headline call it was given. */
    async function slowAssistant() {
      const titler = new FakeTitler({ timeScale: 1, costUsd: 0, headlines: true });
      const signals: AbortSignal[] = [];
      const complete = titler.complete!;
      titler.complete = (system, prompt, signal, model) => (signals.push(signal), complete(system, prompt, signal, model));
      const t = await makeProject({ titler });
      await t.backend.updateSettings({ modelHeadlines: true });
      const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(id, "hello");
      await waitFor(() => signals.length === 1, "the call");
      return { t, id, signals };
    }

    it("never puts an earlier turn's headline back after a later turn failed", async () => {
      const { t, id, signals } = await slowAssistant();
      t.backend.sendMessage(id, "fail");
      await waitFor(() => t.statusOf(id) === "error", "the failed turn");
      expect(signals[0]!.aborted).toBe(true);
      // Longer than the fake model takes to answer.
      await new Promise((r) => setTimeout(r, 1500));
      expect(t.thread(id)!.headline).toBeNull();
      t.backend.shutdown();
    });

    it("never puts an earlier turn's headline back after a later turn was stopped", async () => {
      const { t, id, signals } = await slowAssistant();
      t.backend.sendMessage(id, "slow");
      await waitFor(() => t.statusOf(id) === "running", "the next turn");
      await t.backend.interruptThread(id);
      await waitFor(() => t.statusOf(id) === "idle", "the stopped turn");
      await new Promise((r) => setTimeout(r, 1500));
      expect(t.thread(id)!.headline).toBeNull();
      expect(signals[0]!.aborted).toBe(true);
      t.backend.shutdown();
    });

    it("replaces an earlier turn's call with the next finished turn's", async () => {
      const { t, id, signals } = await slowAssistant();
      t.backend.sendMessage(id, "hello again");
      await waitFor(() => signals.length === 2, "the second call");
      expect(signals[0]!.aborted).toBe(true);
      await waitFor(() => t.thread(id)!.headline?.source === "model", "the model's headline");
      expect(t.thread(id)!.headline).toEqual({ seq: lastReplySeq(t, id), text: "Model: You said: hello again", source: "model" });
      t.backend.shutdown();
    });

    it("cancels the call when the thread is deleted, or nimis quits", async () => {
      const deleting = await slowAssistant();
      await deleting.t.backend.deleteThread(deleting.id, false);
      expect(deleting.signals[0]!.aborted).toBe(true);
      deleting.t.backend.shutdown();

      const quitting = await slowAssistant();
      quitting.t.backend.shutdown();
      expect(quitting.signals[0]!.aborted).toBe(true);
    });

    it("cancels the call when work stops at the usage limit, keeping the rule's headline", async () => {
      resetFakeUsage();
      const { t, id, signals } = await slowAssistant();
      await t.backend.updateSettings({ usageStopPercent: 10 });
      expect(signals[0]!.aborted).toBe(true);
      await new Promise((r) => setTimeout(r, 1500));
      expect(t.thread(id)!.headline).toMatchObject({ text: "You said: hello", source: "rule" });
      t.backend.shutdown();
    });

    it("rejects a setting that isn't on or off", async () => {
      const t = await makeProject();
      await expect(t.backend.updateSettings({ modelHeadlines: "yes" as never })).rejects.toThrow(/on or off/);
      t.backend.shutdown();
    });
  });
});

describe("Store.setHeadline", () => {
  it("never replaces a later reply's headline with an earlier one's, and leaves updatedAt alone", async () => {
    const t = await makeProject();
    const thread = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "bypassPermissions" });
    await waitFor(() => idle(t, thread.id), "the turn");
    t.backend.shutdown();
    const store = new Store(`${t.dir}/nimis.db`);
    const { updatedAt } = store.getThread(thread.id)!;
    expect(store.setHeadline(thread.id, { seq: 100, text: "Later", source: "rule" })).toBe(true);
    expect(store.setHeadline(thread.id, { seq: 99, text: "Earlier", source: "model" })).toBe(false);
    expect(store.setHeadline(thread.id, { seq: 100, text: "Same, by the model", source: "model" })).toBe(true);
    expect(store.getThread(thread.id)).toMatchObject({ headline: { seq: 100, text: "Same, by the model", source: "model" }, updatedAt });
    // The model's only replaces its own reply's headline: not a cleared one, or a later reply's.
    expect(store.patchHeadline(thread.id, { seq: 99, text: "Old", source: "model" })).toBe(false);
    expect(store.clearHeadline(thread.id)).toBe(true);
    expect(store.patchHeadline(thread.id, { seq: 100, text: "Late", source: "model" })).toBe(false);
    expect(store.getThread(thread.id)!.headline).toBeNull();
    expect(store.setHeadline(thread.id, { seq: 100, text: "Again", source: "rule" })).toBe(true);
    expect(store.clearHeadline(thread.id)).toBe(true);
  });
});

describe("hands-free utility call", () => {
  it.each(["timeout", "disable", "usage limit"])("aborts on %s and never uses or retries a late result", async (reason) => {
    const titler = new FakeTitler({ headlines: true, timeScale: 0.01 });
    resetFakeUsage();
    let finish!: (value: { text: string; costUsd: number }) => void;
    const complete = vi.spyOn(titler, "complete").mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const t = await makeProject({ titler });
    try {
      const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(id, "long");
      await waitFor(() => idle(t, id), "the assistant's reply");
      const seq = lastReplySeq(t, id);
      if (reason === "timeout") vi.useFakeTimers();
      const pending = t.backend.spokenBrief(id, seq);
      const signal = complete.mock.calls[0]![2];
      expect(signal.aborted).toBe(false);
      if (reason === "timeout") await vi.advanceTimersByTimeAsync(3000);
      else if (reason === "usage limit") await t.backend.updateSettings({ usageStopPercent: 10 });
      else await t.backend.updateSettings({ readAloud: false });
      expect(signal.aborted).toBe(true);
      finish({ text: "Too late.", costUsd: 0 });
      expect(await pending).toBeNull();
      vi.useRealTimers();
      await t.backend.updateSettings({ readAloud: true });
      expect(await t.backend.spokenBrief(id, seq)).toBeNull();
      expect(complete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      t.backend.shutdown();
    }
  });

  it("shares one configured model call for a live assistant reply, independent of notification headlines", async () => {
    const titler = new FakeTitler({ headlines: true, timeScale: 0.01 });
    const complete = vi.spyOn(titler, "complete");
    const t = await makeProject({ titler });
    try {
      const { id } = await t.backend.createAssistant({ permissionMode: "bypassPermissions" });
      t.backend.sendMessage(id, "long");
      await waitFor(() => idle(t, id), "the assistant's reply");
      const seq = lastReplySeq(t, id);
      await t.backend.updateSettings({ readAloud: false });
      expect(await t.backend.spokenBrief(id, seq)).toBeNull();
      await t.backend.updateSettings({ readAloud: true, providers: ["claude", "codex"], utilityModel: "gpt-6-luna" });
      expect(await t.backend.spokenBrief(id, seq - 1)).toBeNull();
      expect(await t.backend.spokenBrief(t.project.id, seq)).toBeNull();
      expect(complete).not.toHaveBeenCalled();
      const answers = await Promise.all([t.backend.spokenBrief(id, seq), t.backend.spokenBrief(id, seq)]);
      expect(answers[0]).toContain("separate the parser");
      expect(answers[1]).toBe(answers[0]);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledWith(SPOKEN_BRIEF_PROMPT, expect.stringContaining("parser"), expect.any(AbortSignal), {
        provider: "codex",
        model: "gpt-6-luna",
      });
      expect(t.thread(id)?.headline?.source).toBe("rule");
    } finally {
      t.backend.shutdown();
    }
  });
});

it.each([false, true])("ignores old questions without backfilling on upgrade (indexed %s)", async indexed => {
  const t = await makeProject();
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt: "Two options.\n\n**Your choice:** CSV or JSON?", workspace: "local" });
  await waitFor(() => idle(t, id), "the turn");
  const seq = lastReplySeq(t, id);
  const legacy = { seq, text: "Two options.", source: "model" as const, ...(indexed && { question: "CSV or JSON?" }) };
  t.store.setHeadline(id, legacy);
  t.store.setSetting("indexedReplyQuestions", indexed);
  t.backend.shutdown();
  const u = await makeBackend(t.dir);
  expect(u.thread(id)?.headline).toEqual({ seq, text: "Two options.", source: "model" });
  expect(u.store.getValue("indexedReplyQuestions")).toBe(indexed);
  expect(() => u.backend.respondDecision({ kind: "reply", threadId: id, seq, text: "CSV" })).toThrow();
  u.backend.shutdown();
});

it.each([
  ["claude", undefined, true], ["codex", "final_answer", true],
  ["codex", "commentary", false], ["codex", undefined, false],
] as const)("only publishes a finished %s reply (phase %s)", async (provider, phase, eligible) => {
  const t = await makeProject({
    runner: (thread, hooks) => new FakeRunner(thread, { ...hooks, onEvent(e) {
      if (e.type === "record" && e.event.kind === "reply") e.event.phase = phase;
      hooks.onEvent(e);
    } }, { timeScale: 0.02 }),
  });
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const prompt = "Ready.\n\n**Your choice:** CSV or JSON?";
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, provider, workspace: "local" });
  await waitFor(() => idle(t, id), "the turn");
  const headline = t.thread(id)!.headline!;
  expect(headline.choice).toBe(eligible ? "CSV or JSON?" : undefined);
  const end = t.events.findIndex(e => e.type === "thread-event" && e.event.event.kind === "turn-end");
  expect(end).toBeGreaterThan(-1);
  expect(t.events.slice(0, end).some(e => e.type === "thread-updated" && e.thread.headline?.choice)).toBe(false);
  t.backend.shutdown();
  const u = await makeBackend(t.dir);
  expect(u.thread(id)?.headline).toEqual(headline);
  u.backend.sendUserMessage(id, "Continue");
  expect(u.thread(id)?.headline?.choice).toBeUndefined();
  await waitFor(() => u.statusOf(id) === "idle", "the next turn");
  expect(() => u.backend.respondDecision({ kind: "reply", threadId: id, seq: headline.seq, text: "CSV" })).toThrow();
  u.backend.shutdown();
});

it.each(["tool", "subagent", "failure"])("rejects marked progress before %s", async scenario => {
  const t = await makeProject({
    runner: (thread, hooks) => new FakeRunner(thread, { ...hooks, onEvent(e) {
      if (e.type === "record" && e.event.kind === "turn-end" && scenario === "failure") e.event.ok = false;
      if (e.type === "record" && e.event.kind === "reply" && scenario === "subagent") e.event.agent = "helper";
      hooks.onEvent(e);
      if (e.type === "record" && e.event.kind === "reply" && scenario === "tool") {
        hooks.onEvent({ type: "record", event: { kind: "reply", blocks: [{ type: "tool", id: "read", name: "Read", input: {} }] } });
        hooks.onEvent({ type: "record", event: { kind: "tool-results", results: [{ toolId: "read", text: "ok", isError: false }] } });
      }
    } }, { timeScale: 0.02 }),
  });
  const prompt = "Ready.\n\n**Your choice:** CSV or JSON?";
  const { id } = await t.backend.createThread({ projectId: t.project.id, prompt, workspace: "local" });
  await waitFor(() => t.results(id).length > 0, "the turn");
  const seq = t.backend.getEvents(id).find(e => e.event.kind === "reply")!.seq;
  expect(t.thread(id)?.headline?.choice).toBeUndefined();
  expect(() => t.backend.respondDecision({ kind: "reply", threadId: id, seq, text: "CSV" })).toThrow();
  t.backend.shutdown();
});

import { expect, it, vi } from "vitest";
import { makeBackend, tempDir, waitFor } from "../test/helpers";
import { nimisMcp } from "./mcp";
import { PairedThreads } from "./pairedThreads";
import { NO_PROJECT } from "@shared/types";

const marker = "sentinelQuartz8748";
const model = "claude-haiku-5-5";
const backend = { sandboxPrivateThreads: true };
const send = (text: string, id: string | null = null) => ({ action: "send", id, text, model, messageCount: id ? 2 : 0 } as const);
const complete = vi.fn(async (_system: string, _prompt: string) => ({ text: "private answer", costUsd: 0 }));
const titler = { generate: vi.fn(), complete };

it("keeps the opt-in local and refuses another provider, ordinary IDs and ambiguous destinations", async () => {
  const off = await makeBackend(tempDir(), { titler });
  expect(() => off.backend.privateThreads(send(marker))).toThrow(/unavailable/);
  await off.backend.shutdown();
  const t = await makeBackend(tempDir(), { titler, backend });
  await t.backend.updateSettings({ providers: ["claude", "codex"], defaultModel: "gpt-6-luna", autoTitle: false });
  expect((await t.backend.privateThreads({ action: "list" })).model).toBeNull();
  await expect(t.backend.privateThreads(send(marker))).rejects.toThrow(/unavailable/);
  await t.backend.updateSettings({ defaultModel: model });
  const ordinary = await t.backend.createThread({ projectId: NO_PROJECT, workspace: "local", prompt: "ordinary" });
  complete.mockClear();
  for (const id of [ordinary.id, "", "stale"]) {
    await expect(t.backend.privateThreads(send(marker, id))).rejects.toThrow();
    await expect(t.backend.privateThreads({ action: "delete", id, messageCount: 4 })).rejects.toThrow();
    await expect(t.backend.privateThreads({ action: "open", id })).rejects.toThrow();
  }
  expect(complete).not.toHaveBeenCalled();
  expect(t.store.getThread(ordinary.id)).toBeDefined();
  await t.backend.shutdown();
});

it("reopens only local history after restart and never publishes it to ordinary runners, MCP or paired desktops", async () => {
  const dir = tempDir();
  const t = await makeBackend(dir, { titler, backend });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model, autoTitle: false });
  const first = await t.backend.privateThreads(send(marker));
  const id = first.current!.id;
  expect(t.store.getLocalThread(id)?.privacy).toBe("private");
  expect(t.backend.getEvents(id)).toEqual([]);
  expect(t.backend.searchThreads(marker)).toEqual([]);
  expect(JSON.stringify(t.events)).not.toContain(marker);
  expect(t.runnersCreated()).toBe(0);
  await t.backend.shutdown();
  const u = await makeBackend(dir, { titler, backend });
  const opened = await u.backend.privateThreads({ action: "open", id });
  expect(opened.current).toEqual(first.current);
  await u.backend.privateThreads(send("continue", id));
  expect(complete.mock.calls.at(-1)![1]).toContain(marker);
  await u.backend.privateThreads(send("different"));
  expect(complete.mock.calls.at(-1)![1]).not.toContain(marker);
  const ordinary = await u.backend.createThread({ projectId: NO_PROJECT, workspace: "local", prompt: "ordinary" });
  const tools = nimisMcp(u.backend, ordinary.id);
  expect((await tools.call("get_thread", { threadId: id })).isError).toBe(true);
  const desktop = new PairedThreads(u.backend, u.store, true);
  expect(await desktop.handle({ kind: "read", id, after: 0 }, () => {})).toEqual({ missingThread: true });
  expect(JSON.stringify([u.events, u.backend.listThreads(), u.runnerThreads, desktop.directory(),
    await tools.call("list_threads", {})])).not.toContain(marker);
  await u.backend.privateThreads({ action: "delete", id, messageCount: 4 });
  expect(u.store.getLocalThread(id)).toBeUndefined();
  expect(u.store.listEvents(id)).toEqual([]);
  await u.backend.shutdown();
});

it("blocks overlapping turns and keeps provider errors and failed messages out of history", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  let reject!: (error: Error) => void;
  complete.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const result = t.backend.privateThreads(send(marker));
  await expect(t.backend.privateThreads(send("another"))).rejects.toThrow(/Wait/);
  const reopening = t.backend.privateThreads({ action: "list" });
  reject(new Error(marker));
  await expect(result).rejects.toThrow(/^Private reply unavailable/);
  expect(await reopening).toMatchObject({ threads: [], lastSendFailed: true });
  expect(JSON.stringify(await reopening)).not.toContain(marker);
  expect(t.store.privateChats()).toEqual([]);
  await t.backend.shutdown();
});

it("stops in-flight private replies at the weekly threshold and refuses new sends until lifted", async () => {
  let finish!: () => void;
  let signal!: AbortSignal;
  const t = await makeBackend(tempDir(), { backend, titler: {
    generate: vi.fn(),
    complete: async (_, __, abort, options) => {
      signal = abort;
      await new Promise<void>(resolve => { finish = resolve; });
      options.onUsage!({ type: "plan-usage", complete: true,
        windows: [{ id: "seven_day", utilization: 0.6, status: "allowed", resetsAt: Date.now() + 60000 }] });
      return { text: marker, costUsd: null };
    },
  } });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model, usageStopPercent: 50 });
  const reply = t.backend.privateThreads(send(marker));
  finish();
  await expect(reply).rejects.toThrow(/weekly limit/);
  expect(signal.aborted).toBe(true);
  expect(t.store.privateChats()).toHaveLength(0);
  await expect(t.backend.privateThreads(send(marker))).rejects.toThrow(/weekly limit/);
  await t.backend.updateSettings({ usageStopPercent: 90 });
  const next = t.backend.privateThreads(send("again"));
  finish();
  expect((await next).current?.messages).toHaveLength(2);
  await t.backend.shutdown();
});

it("waits for a pending answer when reopening the list or thread after dismissal", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  let finish!: () => void;
  const delay = () => complete.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ text: "delayed", costUsd: 0 });
  }));
  delay();
  const first = t.backend.privateThreads(send(marker));
  const list = t.backend.privateThreads({ action: "list" });
  finish();
  const id = (await first).current!.id;
  expect((await list).threads.map(thread => thread.id)).toEqual([id]);
  delay();
  const next = t.backend.privateThreads(send("follow-up", id));
  const reopened = t.backend.privateThreads({ action: "open", id });
  finish();
  expect((await reopened).current).toEqual((await next).current);
  await t.backend.shutdown();
});

it("keeps local integration approval and private history scoped to different identities", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const primary = await t.backend.createAssistant({});
  const home = primary.projectId;
  const id = (await t.backend.privateThreads(send(marker))).current!.id;
  const service = t.backend.integrations;
  const approve = vi.fn(async () => true);
  expect(service.getAssistantIntegrationAccess(home, primary.id).grants).toEqual([]);
  expect(() => service.getAssistantIntegrationAccess(home, id)).toThrow();
  await expect(service.setAssistantIntegrationGrants(home, id, 0, [], approve)).rejects.toThrow();
  expect(approve).not.toHaveBeenCalled();
  expect(() => service.prepareWorker(() => t.store.getLocalThread(id), NO_PROJECT)).toThrow();
  expect((await nimisMcp(t.backend, primary.id).call("get_events", { threadId: id })).isError).toBe(true);
  await expect(t.backend.privateThreads({ action: "open", id: primary.id })).rejects.toThrow();
  await expect(t.backend.privateThreads(send(marker, primary.id))).rejects.toThrow();
  expect(t.store.getAssistantThread(home)?.id).toBe(primary.id);
  await t.backend.shutdown();
});

it("rejects replies and deletes from stale tabs and keeps failure notices out of other threads", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const id = (await t.backend.privateThreads(send(marker))).current!.id;
  const other = (await t.backend.privateThreads(send("other"))).current!.id;
  await t.backend.privateThreads(send("newer", id));
  complete.mockClear();
  await expect(t.backend.privateThreads(send("stale", id))).rejects.toThrow(/history changed/);
  await expect(t.backend.privateThreads({ action: "delete", id, messageCount: 2 })).rejects.toThrow(/history changed/);
  expect(complete).not.toHaveBeenCalled();
  expect((await t.backend.privateThreads({ action: "open", id })).current?.messages).toHaveLength(4);
  complete.mockRejectedValueOnce(new Error(marker));
  await expect(t.backend.privateThreads({ ...send("retry", id), messageCount: 4 })).rejects.toThrow(/unavailable/);
  expect((await t.backend.privateThreads({ action: "open", id: other })).lastSendFailed).toBe(false);
  await t.backend.shutdown();
});

it("rolls back both messages when the reply write fails and rejects a deleted destination", async () => {
  const dir = tempDir();
  const t = await makeBackend(dir, { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const first = (await t.backend.privateThreads(send(marker))).current!;
  const append = t.store.appendEvent.bind(t.store);
  const spy = vi.spyOn(t.store, "appendEvent").mockImplementation((id, event) => {
    if (event.kind === "reply") throw new Error("write failed");
    return append(id, event);
  });
  await expect(t.backend.privateThreads(send("uncommitted", first.id))).rejects.toThrow(/unavailable/);
  expect(spy).toHaveBeenCalledTimes(2);
  spy.mockRestore();
  await t.backend.shutdown();
  const u = await makeBackend(dir, { backend, titler });
  expect((await u.backend.privateThreads({ action: "open", id: first.id })).current).toEqual(first);
  await u.backend.privateThreads({ action: "delete", id: first.id, messageCount: 2 });
  await expect(u.backend.privateThreads(send("stale", first.id))).rejects.toThrow(/not found/);
  await u.backend.shutdown();
});

it("does not shift visible project positions on reorder after the first private send", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  t.store.insertProject({ id: "visible", name: "visible", path: tempDir(), setupScript: "", createdAt: 1 });
  t.store.reorderProjects([]);
  const before = t.store.listProjects();
  const collapse = () => t.backend.toggleProjectCollapsed(NO_PROJECT);
  expect(collapse).toThrow("Project not found.");
  await t.backend.privateThreads(send(marker));
  expect(collapse).toThrow("Project not found.");
  t.store.reorderProjects([]);
  expect(t.store.listProjects()).toEqual(before);
  await t.backend.shutdown();
});

it("keeps history readable but rejects both stale and substituted models before dispatch", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const first = (await t.backend.privateThreads(send(marker))).current!;
  const other = "claude-sonnet-5-5";
  await t.backend.updateSettings({ defaultModel: other });
  complete.mockClear();
  for (const requested of [model, other]) {
    await expect(t.backend.privateThreads({ ...send("stale", first.id), model: requested })).rejects.toThrow(/unavailable/);
  }
  expect(complete).not.toHaveBeenCalled();
  expect(await t.backend.privateThreads({ action: "open", id: first.id })).toMatchObject({ current: first, model: null });
  await t.backend.privateThreads({ action: "delete", id: first.id, messageCount: 2 });
  expect(t.store.privateChats()).toEqual([]);
  await t.backend.shutdown();
});

it("keeps private exchanges out of the ordinary reply inspector and rejects stale receipts", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const primary = await t.backend.createAssistant({});
  const home = primary.projectId;
  const { id } = (await t.backend.privateThreads(send(marker))).current!;
  t.backend.sendUserMessage(primary.id, "silent");
  await waitFor(() => t.results(primary.id).length === 1 && t.statusOf(primary.id) === "idle", "ordinary reply");
  const seq = t.backend.getEvents(primary.id).find(e => e.event.kind === "turn-end")!.seq;
  const inspect = () => t.backend.inspectReplyMemory(home, primary.id, seq);
  expect(inspect()).not.toBeNull();
  expect(JSON.stringify([inspect(), t.events, t.runners.map(r => r["lastContext"])])).not.toContain(marker);
  expect(t.backend.inspectReplyMemory(id, primary.id, seq)).toBeNull();
  expect(t.backend.inspectReplyMemory(home, id, seq)).toBeNull();
  expect(t.backend.inspectReplyMemory(NO_PROJECT, id, t.store.lastEventSequence(id))).toBeNull();
  await t.backend.manageAssistant(primary.id, "reset");
  expect(inspect()).toBeNull();
  expect((await t.backend.privateThreads({ action: "open", id })).current?.messages[0].text).toBe(marker);
  await t.backend.shutdown();
});

it("keeps overlapping private usage out of ordinary share estimates", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model, autoTitle: false });
  const { id } = await t.backend.createThread({ projectId: NO_PROJECT, prompt: "hello", workspace: "local" });
  const settled = (n: number) => waitFor(() => t.results(id).length === n && t.statusOf(id) === "idle", "ordinary result");
  const calibration = () => t.store.getValue<import("./usage").Calibration>("planUsageCalibration")!.five_hour;
  await settled(1);
  expect(calibration().anchor).not.toBeNull();
  let finish!: () => void;
  complete.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({ text: "private", costUsd: 1 });
  }));
  const pending = t.backend.privateThreads(send(marker));
  expect(calibration().anchor).toBeNull();
  t.backend.sendMessage(id, "overlap");
  await settled(2);
  expect(calibration().anchor).toBeNull();
  finish();
  await pending;
  t.backend.sendMessage(id, "after");
  await settled(3);
  expect(calibration().anchor).not.toBeNull();
  expect(calibration().samples).toEqual([]);
  await t.backend.shutdown();
});

it("refuses private chat and home IDs in local and paired capture without falling back", async () => {
  const t = await makeBackend(tempDir(), { backend, titler });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model, voiceModel: "base.en" });
  const ordinary = await t.backend.createAssistant({});
  const hidden = t.store.createPrivateAssistant(marker, "claude", model);
  const chat = (await t.backend.privateThreads(send(marker))).current!;
  const speech = vi.fn(async () => "text");
  for (const device of [undefined, "phone"]) {
    const { choices } = await t.backend.capture({ op: "choices" }, device, speech);
    expect(choices?.map(c => c.assistantId)).toEqual([ordinary.projectId]);
    expect(JSON.stringify(choices)).not.toContain(marker);
    for (const assistantId of [hidden.projectId, hidden.id, chat.id]) {
      const target = { scopeId: choices![0].scopeId, assistantId };
      expect(await t.backend.capture({ op: "check", operation: "send", target }, device, speech)).toEqual({ ok: false });
      expect(await t.backend.capture({ op: "send", target, text: marker }, device, speech)).toEqual({ ok: false });
      expect(await t.backend.capture({ op: "transcribe", target, audio: "samples" }, device, speech)).toEqual({ ok: false });
    }
  }
  expect(speech).not.toHaveBeenCalled();
  expect(t.runnersCreated()).toBe(0);
  expect(t.backend.getEvents(ordinary.id)).toEqual([]);
  await t.backend.shutdown();
});

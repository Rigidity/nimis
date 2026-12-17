import { FakeTitler } from "../sandbox/fakeTitler";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { makeBackend, tempDir, waitFor } from "../test/helpers";
import { PairedThreads } from "./pairedThreads";
import { nimisMcp } from "./mcp";

it("keeps assistant, manual memory, private chats and ordinary receipts independent through restart and deletion", async () => {
  const dir = tempDir(),
    model = "claude-haiku-5-5";
  const title = randomUUID(),
    note = randomUUID(),
    chat = randomUUID(),
    answer = randomUUID();
  const complete = vi.fn(async (_system: string, _prompt: string) => ({ text: answer, costUsd: 0 }));
  const options = { backend: { localPrivateThreads: true }, titler: { generate: vi.fn(), complete } };
  const t = await makeBackend(dir, options);
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model, autoTitle: false });
  const pa = t.store.createPrivateAssistant(title, "claude", model);
  const read = () => t.store.privateAssistantMemory(pa.projectId, pa.id);
  const saved = t.store.savePrivateAssistantMemory(pa.projectId, pa.id, read().version, note);
  const main = await t.backend.createAssistant({});
  const send = (id: string | null, text: string, messageCount = 0) =>
    ({ action: "send", id, text, messageCount, model }) as const;
  const first = (await t.backend.privateThreads(send(null, chat))).current!;
  for (const [home, id] of [
    [pa.projectId, pa.id],
    [main.projectId, pa.id],
    [main.projectId, first.id],
    [pa.projectId, main.id],
  ]) {
    expect(() => t.backend.getAssistantBrowserProfile(home, id)).toThrow(/unavailable/);
    await expect(t.backend.setAssistantBrowserProfile(home, id, 0, "alternate")).rejects.toThrow(/unavailable/);
  }
  expect(t.backend.getAssistantBrowserProfile(main.projectId, main.id)).toEqual({ revision: 0, profile: "home" });
  expect(t.store.privateChats().map((r) => r.id)).toEqual([first.id]);
  for (const id of [pa.id, pa.projectId, main.id, main.projectId]) {
    expect(t.store.privateChats(id)).toEqual([]);
    await expect(t.backend.privateThreads({ action: "open", id })).rejects.toThrow();
    await expect(t.backend.privateThreads(send(id, "denied"))).rejects.toThrow();
    await expect(t.backend.privateThreads({ action: "delete", id, messageCount: 0 })).rejects.toThrow();
  }
  expect(complete).toHaveBeenCalledTimes(1);
  expect(() => t.store.privateAssistantMemory(pa.projectId, first.id)).toThrow();
  t.backend.sendUserMessage(main.id, "silent");
  await waitFor(() => t.results(main.id).length === 1 && t.statusOf(main.id) === "idle", "receipt");
  const seq = t.backend.getEvents(main.id).find((e) => e.event.kind === "turn-end")!.seq;
  const inspect = () => t.backend.inspectReplyMemory(main.projectId, main.id, seq);
  expect(inspect()).not.toBeNull();
  for (const id of [pa.id, pa.projectId, first.id]) {
    expect(t.backend.inspectReplyMemory(main.projectId, id, seq)).toBeNull();
    expect(t.backend.inspectReplyMemory(id, main.id, seq)).toBeNull();
  }
  expect(t.backend.inspectReplyMemory(pa.projectId, pa.id, seq)).toBeNull();
  const tools = nimisMcp(t.backend, main.id);
  const visible = JSON.stringify([
    inspect(),
    t.events,
    t.runners.map((r) => r["lastContext"]),
    t.backend.getSettings(),
    t.backend.getAssistantMemory(main.projectId),
    new PairedThreads(t.backend, t.store, true).directory(),
    await tools.call("list_threads", {}),
  ]);
  for (const m of [note, title, chat, answer, pa.id, pa.projectId, first.id]) expect(visible).not.toContain(m);
  t.store.updateThread(pa.id, { sessionId: "s" });
  const event = t.store.appendEvent(pa.id, { kind: "user", text: "private" });
  expect(t.store.rotateAssistant(pa.id, "s", event.seq, "handoff")).toBe(true);
  expect(() => t.store.savePrivateAssistantMemory(pa.projectId, pa.id, saved.version, "late")).toThrow();
  await t.backend.shutdown();
  const u = await makeBackend(dir, options);
  expect(u.store.privateAssistantMemory(pa.projectId, pa.id).text).toBe(note);
  expect(u.backend.inspectReplyMemory(main.projectId, main.id, seq)).toBeNull();
  expect(u.store.privateChats().map((r) => r.id)).toEqual([first.id]);
  expect((await u.backend.privateThreads({ action: "open", id: first.id })).current).toEqual(first);
  await u.backend.privateThreads(send(first.id, "continue", 2));
  for (const m of [note, title, pa.id, pa.projectId]) expect(JSON.stringify(complete.mock.calls)).not.toContain(m);
  await u.backend.privateThreads({ action: "delete", id: first.id, messageCount: 4 });
  expect(u.store.privateAssistantMemory(pa.projectId, pa.id).text).toBe(note);
  const next = (await u.backend.privateThreads(send(null, "another"))).current!;
  u.store.resetAssistant(pa.id, "claude", model);
  expect(u.store.privateAssistantMemory(pa.projectId, pa.id).text).toBe("");
  u.store.deleteThread(pa.id);
  expect(() => u.store.privateAssistantMemory(pa.projectId, pa.id)).toThrow();
  expect((await u.backend.privateThreads({ action: "open", id: next.id })).current).toEqual(next);
  expect(u.store.getAssistantThread()?.id).toBe(main.id);
  await u.backend.shutdown();
});

it("dispatches only the selected assistant’s live note and history, then clears both on reset and delete", async () => {
  const dir = tempDir();
  const model = "claude-haiku-5-5";
  const marker = randomUUID();
  const complete = vi.fn(async (_system: string, _prompt: string) => ({ text: "answer", costUsd: 0 }));
  const options = { backend: { localPrivateThreads: true }, titler: { generate: vi.fn(), complete } };
  const t = await makeBackend(dir, options);
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const api = t.backend.privateThreads.bind(t.backend);
  const create = async (name: string) => (await api({ action: "createAssistant", name, model })).current!;
  const first = await create("First");
  const other = await create("Other");
  expect(t.store.getAssistantHome()).toBeUndefined();
  const id = first.id;
  const { assistantId, version } = first.assistant!;
  const edit = { action: "saveMemory", assistantId, id, version, text: marker } as const;
  const saved = (await api(edit)).current!.assistant!;
  await expect(api(edit)).rejects.toThrow(/changed/);
  const send = { action: "send", id, assistantId, version, model, text: "hello", messageCount: 0 } as const;
  await expect(api(send)).rejects.toThrow(/changed/);
  await expect(api({ ...send, assistantId: other.assistant!.assistantId })).rejects.toThrow();
  await expect(api({ ...send, id: null })).rejects.toThrow();
  expect(complete).not.toHaveBeenCalled();
  const live = { ...send, version: saved.version };
  await api(live);
  expect(JSON.parse(complete.mock.calls[0][1])).toEqual({ memory: marker, messages: [{ role: "user", text: "hello" }] });
  await api({ ...send, id: other.id, assistantId: other.assistant!.assistantId, version: other.assistant!.version });
  expect(complete.mock.calls[1][1]).not.toContain(marker);
  expect(t.runnersCreated()).toBe(0);
  expect(JSON.stringify([t.events, await api({ action: "list" })])).not.toContain(marker);
  await t.backend.shutdown();
  const u = await makeBackend(dir, options);
  const call = u.backend.privateThreads.bind(u.backend);
  const resumed = await call({ ...live, messageCount: 2, text: "again" });
  expect(resumed.current?.messages).toHaveLength(4);
  expect(JSON.parse(complete.mock.calls[2][1])).toEqual({
    memory: marker,
    messages: [{ role: "user", text: "hello" }, { role: "assistant", text: "answer" }, { role: "user", text: "again" }],
  });
  const reset = { action: "reset", id, assistantId, version: saved.version, messageCount: 4 } as const;
  await expect(call({ ...reset, messageCount: 2 })).rejects.toThrow(/changed/);
  const fresh = (await call(reset)).current!;
  expect(fresh.id).not.toBe(id);
  expect(fresh.assistant).toMatchObject({ assistantId, text: "" });
  expect(fresh.messages).toEqual([]);
  await expect(call(live)).rejects.toThrow(/not found/);
  await call({ action: "delete", assistantId, id: fresh.id, version: fresh.assistant!.version, messageCount: 0 });
  expect(u.store.privateTextAssistants().map(a => a.id)).toEqual([other.id]);
  expect(u.store["db"].prepare("SELECT id FROM projects WHERE id = ?").get(assistantId)).toBeUndefined();
  await u.backend.shutdown();
});

it("rejects overlapping edits and never commits a late reply to a changed private assistant", async () => {
  const model = "claude-haiku-5-5";
  let finish!: () => void;
  const t = await makeBackend(tempDir(), { backend: { localPrivateThreads: true }, titler: {
    generate: vi.fn(), complete: () => new Promise(resolve => {
      finish = () => resolve({ text: "late", costUsd: 0 });
    }),
  } });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const api = t.backend.privateThreads.bind(t.backend);
  const { id, assistant } = (await api({ action: "createAssistant", name: "Test", model })).current!;
  const { assistantId, version } = assistant!;
  const pending = api({ action: "send", id, assistantId, version, model, text: "hello", messageCount: 0 });
  await expect(api({ action: "delete", id, assistantId, version, messageCount: 0 })).rejects.toThrow(/Wait/);
  t.store.savePrivateAssistantMemory(assistantId, id, version, "changed");
  finish();
  await expect(pending).rejects.toThrow(/unavailable/);
  expect(t.store.listEvents(id)).toEqual([]);
  await t.backend.shutdown();
});

it("answers follow-ups through the sandbox fake without echoing manual memory", async () => {
  const model = "claude-haiku-5-5";
  const t = await makeBackend(tempDir(), { backend: { localPrivateThreads: true }, titler: new FakeTitler({ headlines: true }) });
  await t.backend.updateSettings({ providers: ["claude"], defaultModel: model });
  const api = t.backend.privateThreads.bind(t.backend);
  const { id, assistant } = (await api({ action: "createAssistant", name: "Test", model })).current!;
  const { assistantId, version } = assistant!;
  const saved = await api({ action: "saveMemory", id, assistantId, version, text: randomUUID() });
  for (const [index, text] of ["first", "second"].entries()) {
    const result = await api({ action: "send", id, assistantId, version: saved.current!.assistant!.version,
      messageCount: index * 2, model, text });
    expect(result.current?.messages.at(-1)?.text).toBe("Scripted reply to " + text);
  }
  await t.backend.shutdown();
});

it("keeps private markers out of ordinary model headlines, voice summaries and settings proposals", async () => {
  const marker = randomUUID();
  const model = "claude-haiku-5-5";
  const titler = new FakeTitler({ headlines: true, timeScale: 0.01 });
  const t = await makeBackend(tempDir(), { backend: { localPrivateThreads: true }, titler });
  const b = t.backend;
  await b.updateSettings({ providers: ["claude"], defaultModel: model, autoTitle: false, modelHeadlines: true });
  const main = await b.createAssistant({});
  const hidden = (await b.privateThreads({ action: "createAssistant", name: marker, model })).current!;
  const { assistantId, version } = hidden.assistant!;
  const send = { action: "send", model, messageCount: 0, text: marker } as const;
  await b.privateThreads({ ...send, id: hidden.id, assistantId, version });
  const chat = (await b.privateThreads({ ...send, id: null })).current!;
  expect(() => b.getAssistantInstructions(assistantId)).toThrow(/unavailable/);
  expect(() => b.getAssistantPreferences(assistantId)).toThrow(/unavailable/);
  for (const id of [hidden.id, chat.id]) {
    await expect(b.spokenBrief(id, 2)).resolves.toBeNull();
    await expect(b.proposeAssistantSettings(id, main.id, { action: "instructions", text: marker })).rejects.toThrow("Unknown thread.");
    expect(t.store.getLocalThread(id)?.headline).toBeFalsy();
  }
  expect(b.pendingApprovals()).toEqual([]);
  b.sendMessage(main.id, "ordinary summary");
  await waitFor(() => t.store.getThread(main.id)?.headline?.source === "model", "ordinary headline");
  expect(titler.headlineRequests).toHaveLength(1);
  expect(titler.headlineRequests[0]).toContain("ordinary summary");
  expect(JSON.stringify([titler.headlineRequests, titler.requests, t.events, b.listThreads(), b.getSettings()])).not.toContain(marker);
  await b.shutdown();
});

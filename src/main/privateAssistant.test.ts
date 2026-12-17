import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { it, expect } from "vitest";
import { makeBackend, tempDir } from "../test/helpers";
import { memoryContext, savedHolds } from "./memory";
import { PairedThreads } from "./pairedThreads";
import { nimisMcp } from "./mcp";

const model = "claude-haiku-5-5";

it("isolates private homes and manual text from ordinary assistants and paired clients across handoff and restart", async () => {
  const dir = tempDir();
  const title = randomUUID();
  const marker = randomUUID();
  const t = await makeBackend(dir);
  const a = t.store.createPrivateAssistant(title, "claude", model);
  expect(a).toMatchObject({ assistant: true, assistantId: a.projectId, privacy: "private", model });
  expect(existsSync(a.cwd)).toBe(false);
  expect(t.store.getAssistantHome()).toBeUndefined();
  expect(t.store.getAssistantThread()).toBeUndefined();
  const main = await t.backend.createAssistant({});
  const b = t.store.createPrivateAssistant("Another", "claude", model);
  const start = t.store.privateAssistantMemory(a.projectId, a.id);
  const saved = t.store.savePrivateAssistantMemory(a.projectId, a.id, start.version, marker);
  expect(() => t.store.savePrivateAssistantMemory(a.projectId, a.id, start.version, "stale")).toThrow(/changed/);
  expect(() => t.store.savePrivateAssistantMemory(b.projectId, b.id, saved.version, "wrong")).toThrow(/changed/);
  for (const [home, primary] of [[a.projectId, b.id], [b.projectId, a.id], [main.projectId, main.id], ["", a.id]]) {
    expect(() => t.store.privateAssistantMemory(home, primary)).toThrow(/unavailable/);
    expect(() => t.store.savePrivateAssistantMemory(home, primary, saved.version, "wrong")).toThrow(/unavailable/);
  }
  t.store.updateThread(a.id, { sessionId: "session" });
  const { seq } = t.store.appendEvent(a.id, { kind: "user", text: "a private turn" });
  expect(t.store.rotateAssistant(a.id, "session", seq, "handoff")).toBe(true);
  expect(() => t.store.savePrivateAssistantMemory(a.projectId, a.id, saved.version, "late")).toThrow(/changed/);
  expect(JSON.stringify([t.events, new PairedThreads(t.backend, t.store, true).directory()])).not.toContain(marker);
  await t.backend.shutdown();

  const u = await makeBackend(dir);
  expect(u.store.privateAssistantMemory(a.projectId, a.id).text).toBe(marker);
  expect(u.store.privateAssistantMemory(b.projectId, b.id).text).toBe("");
  expect(u.store.getAssistantThread()?.id).toBe(main.id);
  expect(u.store.getAssistantThread(a.projectId)).toBeUndefined();
  expect(() => u.backend.getAssistantMemory(a.projectId)).toThrow(/unavailable/);
  expect(memoryContext(u.store, a, marker)).toBeUndefined();
  expect(savedHolds(u.store, a.projectId)).toEqual([]);
  const desktop = new PairedThreads(u.backend, u.store, true);
  expect(await desktop.handle({ kind: "read", id: a.id, after: 0 }, () => {})).toEqual({ missingThread: true });
  const tools = nimisMcp(u.backend, main.id);
  expect((await tools.call("get_thread", { threadId: a.id })).isError).toBe(true);
  const visible = JSON.stringify([desktop.directory(), u.backend.getSettings(), u.backend.getAssistantMemory(main.projectId),
    memoryContext(u.store, main, marker), await tools.call("list_threads", {}), u.store.continuity(a.id),
    u.backend.searchThreads(marker), u.backend.getEvents(a.id), u.events]);
  for (const hidden of [title, marker, a.id, a.projectId]) expect(visible).not.toContain(hidden);
  await u.backend.shutdown();
});

it("clears manual memory on reset, replacement and deletion without restoring a stale editor", async () => {
  const dir = tempDir();
  const { store, backend } = await makeBackend(dir);
  const a = store.createPrivateAssistant("Private", "claude", model);
  const save = (id: string) => store.savePrivateAssistantMemory(a.projectId, id,
    store.privateAssistantMemory(a.projectId, id).version, "remember");
  const empty = store.privateAssistantMemory(a.projectId, a.id);
  store.resetAssistant(a.id, "claude", model);
  expect(() => store.savePrivateAssistantMemory(a.projectId, a.id, empty.version, "stale")).toThrow(/changed/);
  const saved = save(a.id);
  store.resetAssistant(a.id, "claude", model);
  expect(store.privateAssistantMemory(a.projectId, a.id).text).toBe("");
  expect(() => store.savePrivateAssistantMemory(a.projectId, a.id, saved.version, "old")).toThrow(/changed/);
  save(a.id);
  const next = store.replaceAssistant(a, a.cwd, true, () => {})!;
  expect(() => store.privateAssistantMemory(a.projectId, a.id)).toThrow(/unavailable/);
  expect(store.privateAssistantMemory(a.projectId, next.id).text).toBe("");
  const latest = save(next.id);
  store.deleteThread(next.id);
  expect(() => store.savePrivateAssistantMemory(a.projectId, next.id, latest.version, "late")).toThrow(/unavailable/);
  expect(store["db"].prepare("SELECT key FROM settings WHERE key GLOB 'privateAssistantMemory:*'").all()).toEqual([]);
  await backend.shutdown();
  const u = await makeBackend(dir);
  expect(() => u.store.privateAssistantMemory(a.projectId, next.id)).toThrow(/unavailable/);
  expect(u.store.getAssistantHome()).toBeUndefined();
  await u.backend.shutdown();
});

it("rejects unknown models, malformed saves and unowned changes without a default fallback", async () => {
  const { store, backend } = await makeBackend(tempDir());
  expect(() => store.createPrivateAssistant("Test", "codex", model)).toThrow(/Invalid/);
  expect(() => store.createPrivateAssistant("Test", "claude", "unlisted")).toThrow(/Invalid/);
  const a = store.createPrivateAssistant("Test", "claude", model);
  const memory = store.privateAssistantMemory(a.projectId, a.id);
  expect(() => store.savePrivateAssistantMemory(a.projectId, a.id, memory.version, "a".repeat(16001))).toThrow(/Invalid/);
  expect(store.privateAssistantMemory(a.projectId, a.id)).toEqual(memory);
  await backend.shutdown();
});

it.each(["", "retained"])("invalidates an editor when rotation reuses the compaction sequence (%s)", async text => {
  const { store, backend } = await makeBackend(tempDir());
  const a = store.createPrivateAssistant("Private", "codex", "gpt-6-luna");
  const read = () => store.privateAssistantMemory(a.projectId, a.id);
  if (text) store.savePrivateAssistantMemory(a.projectId, a.id, read().version, text);
  store.updateThread(a.id, { sessionId: "session" });
  const beforeCompaction = read();
  const { seq } = store.appendEvent(a.id, { kind: "compacted", auto: true, preTokens: 100, postTokens: 20 });
  expect(() => store.savePrivateAssistantMemory(a.projectId, a.id, beforeCompaction.version, "late")).toThrow(/changed/);
  const editor = read();
  expect(store.rotateAssistant(a.id, "wrong", seq, "handoff")).toBe(false);
  expect(read()).toEqual(editor);
  expect(store.rotateAssistant(a.id, "session", seq, "handoff")).toBe(true);
  expect(() => store.savePrivateAssistantMemory(a.projectId, a.id, editor.version, "late")).toThrow(/changed/);
  expect(read().text).toBe(text);
  await backend.shutdown();
});

it("rolls back private memory and reference cleanup if deletion fails", async () => {
  const { store, backend } = await makeBackend(tempDir());
  const a = store.createPrivateAssistant("Private", "claude", model);
  const read = () => store.privateAssistantMemory(a.projectId, a.id);
  const saved = store.savePrivateAssistantMemory(a.projectId, a.id, read().version, "retained");
  const updates = { assistantId: a.id };
  store.setSetting("assistantUpdates", updates);
  store["db"].exec("CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON threads BEGIN SELECT RAISE(ABORT, 'blocked'); END");
  expect(() => store.deleteThread(a.id)).toThrow(/blocked/);
  expect(read()).toEqual(saved);
  expect(store.getValue("assistantUpdates")).toEqual(updates);
  store["db"].exec("DROP TRIGGER fail_delete");
  await backend.shutdown();
});

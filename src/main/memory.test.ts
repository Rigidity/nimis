import { Dir, unlinkSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeBackend, makeRepo, tempDir, waitFor } from "../test/helpers";
import { memoryContext } from "./memory";
import { nimisMcp } from "./mcp";

const note = { category: "Holds" as const, text: "Release deferred", projectId: null, threadId: null, when: "", why: "" };

it("guards whole file corrections against stale edits, preserves sources and allows restoring", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({ permissionMode: "default" });
  const dir = join(a.cwd, "notes", "project");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "task.md");
  const outside = join(a.cwd, "private.md");
  writeFileSync(outside, "private");
  symlinkSync(outside, join(dir, "linked.md"));
  linkSync(outside, join(dir, "hard.md"));
  symlinkSync(a.cwd, join(dir, "home"));
  writeFileSync(path, "original");
  writeFileSync(join(dir, "other.md"), "untouched-raw-content");
  const checkPrivacy = () => expect(memoryContext(store, a.projectId)).not.toMatch(/untouched-raw-content|updated|original|again/);
  checkPrivacy();
  const first = backend.getAssistantMemory();
  expect(first.entries).toHaveLength(2);
  expect(first.skipped).toBe(true);
  const id = "notes/project/task.md";
  const edit = { action: "save" as const, id, note };
  writeFileSync(path, "updated");
  expect(() => backend.changeAssistantMemory(first.version, edit)).toThrow(/changed/);
  const next = backend.changeAssistantMemory(backend.getAssistantMemory().version, edit);
  expect(() => backend.changeAssistantMemory(first.version, edit)).toThrow();
  checkPrivacy();
  expect(memoryContext(store, a.projectId)).toContain(note.text);
  const removed = backend.changeAssistantMemory(next.version, { action: "delete", id });
  expect(memoryContext(store, a.projectId)).not.toContain(note.text);
  expect(memoryContext(store, a.projectId)).toContain(id);
  checkPrivacy();
  expect(readFileSync(path, "utf8")).toBe("updated");
  writeFileSync(path, "again");
  expect(() => backend.changeAssistantMemory(removed.version, { action: "restore", id })).toThrow();
  const fresh = backend.getAssistantMemory();
  expect(fresh.entries[0].source?.changed).toBe(true);
  backend.changeAssistantMemory(fresh.version, { action: "restore", id });
  expect(memoryContext(store, a.projectId)).not.toContain(id);
  checkPrivacy();
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "delete", id });
  unlinkSync(path);
  const missing = backend.getAssistantMemory();
  expect(missing.entries[0].source?.text).toBeUndefined();
  backend.changeAssistantMemory(missing.version, { action: "restore", id });
  expect(memoryContext(store, a.projectId)).not.toContain(id);
  backend.shutdown();
});

it("rejects grants, bogus references and stale clients without touching live state", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({ permissionMode: "default" });
  const { version } = backend.getAssistantMemory();
  const add = (extra: object) => backend.changeAssistantMemory(version, { action: "save", id: null, note: { ...note, ...extra } });
  for (const data of [{ grant: true }, { category: "Decisions" }, { threadId: "missing" }, { projectId: a.projectId }])
    expect(() => add(data)).toThrow();
  const saved = add({ threadId: a.id });
  expect(() => add({})).toThrow(/changed/);
  backend.changeAssistantMemory(saved.version, { action: "delete", id: saved.entries[0].id });
  expect(store.getThread(a.id)).toEqual(a);
  expect(backend.getAssistantPreferences().items).toEqual([]);
  backend.shutdown();
});

it("links workers only within their project and keeps the scope in context", async () => {
  const dir = tempDir();
  const { backend, store } = await makeBackend(dir);
  const a = await backend.createAssistant({});
  const project = await backend.addProject(makeRepo(join(dir, "first-project")));
  const other = await backend.addProject(makeRepo(join(dir, "second-project")));
  const worker = await backend.createThread({ projectId: project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => store.getThread(worker.id)?.status === "idle", "worker");
  const { version } = backend.getAssistantMemory();
  const link = (projectId: string) => backend.changeAssistantMemory(version, {
    action: "save", id: null, note: { ...note, projectId, threadId: worker.id },
  });
  expect(() => link(other.id)).toThrow(/matching/);
  link(project.id);
  const context = memoryContext(store, a.projectId);
  expect(context).toContain(project.name);
  expect(context).toContain(worker.id);
  expect(context).not.toContain(other.id);
  backend.shutdown();
});

it("charges rejected files against the read budget", async () => {
  const { backend } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const dir = join(a.cwd, "notes");
  mkdirSync(dir);
  for (let i = 0; i < 8; i++) writeFileSync(join(dir, i + ".md"), Buffer.alloc(64000, 255));
  writeFileSync(join(dir, "z.md"), "last");
  expect(backend.getAssistantMemory()).toMatchObject({ skipped: true, entries: [] });
  unlinkSync(join(dir, "0.md"));
  expect(backend.getAssistantMemory().entries[0].source?.text).toBe("last");
  backend.shutdown();
});

it("retains decisions only in the same home and invalidates the replaced assistant's clients", async () => {
  const dir = tempDir();
  const { backend, store } = await makeBackend(dir);
  const first = await backend.createAssistant({});
  const decision = { ...note, category: "Decisions" as const, text: "Keep CSV", why: "Compatibility", when: "2026-12-14" };
  const saved = backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id: null, note: decision });
  const id = saved.entries[0].id;
  for (const patch of [{ when: "" }, { why: " " }, { when: "2026-02-30" }]) {
    expect(() => backend.changeAssistantMemory(saved.version, { action: "save", id, note: { ...decision, ...patch } })).toThrow(/Invalid/);
    expect(backend.getAssistantMemory()).toEqual(saved);
  }
  await backend.deleteThread(first.id, false);
  const second = await backend.createAssistant({});
  expect(backend.getAssistantMemory().entries).toEqual([{ id, note: decision }]);
  const context = memoryContext(store, second.projectId);
  for (const value of [decision.text, decision.when, decision.why]) expect(context).toContain(value);
  expect(() => backend.changeAssistantMemory(saved.version, { action: "delete", id })).toThrow(/changed/);
  await backend.removeProject(second.projectId);
  const third = await backend.createAssistant({ folder: join(dir, "other-home") });
  expect(backend.getAssistantMemory().entries).toEqual([]);
  expect(memoryContext(store, third.projectId)).toBe("");
  backend.shutdown();
});

it("caps directory traversal even when notes span multiple folders", async () => {
  const { backend } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  for (const folder of ["a", "b"]) {
    const dir = join(a.cwd, "notes", folder);
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 260; i++) writeFileSync(join(dir, i + ".md"), "entry");
  }
  const reads = vi.spyOn(Dir.prototype, "readSync");
  try {
    const snapshot = backend.getAssistantMemory();
    expect(snapshot.skipped).toBe(true);
    expect(snapshot.entries).toHaveLength(510);
    // 512 names, two end-of-directory checks and one overflow probe.
    expect(reads).toHaveBeenCalledTimes(515);
    reads.mockClear();
    const next = backend.changeAssistantMemory(snapshot.version, { action: "save", id: null, note });
    expect(reads).toHaveBeenCalledTimes(515);
    expect(next).toEqual(backend.getAssistantMemory());
  } finally { reads.mockRestore(); }
  backend.shutdown();
});

it("preserves the previous version when the combined memory budget is exceeded", async () => {
  const { backend } = await makeBackend(tempDir());
  await backend.createAssistant({});
  const add = (version: string, size: number) => backend.changeAssistantMemory(version, {
    action: "save", id: null, note: { ...note, text: "x".repeat(size) },
  });
  const first = add(backend.getAssistantMemory().version, 16000);
  expect(() => add(first.version, 16000)).toThrow(/Memory is full/);
  expect(backend.getAssistantMemory()).toEqual(first);
  expect(add(first.version, 100).entries).toHaveLength(2);
  backend.shutdown();
});

it("lets only the assistant record commitments and flags them stale against live threads", async () => {
  const dir = tempDir();
  const { backend, store } = await makeBackend(dir);
  const a = await backend.createAssistant({});
  const project = await backend.addProject(makeRepo(join(dir, "repo")));
  const worker = await backend.createThread({ projectId: project.id, workspace: "local", prompt: "hello" });
  await waitFor(() => store.getThread(worker.id)?.status === "idle", "worker");
  const call = (thread: string, input: Record<string, unknown>) => nimisMcp(backend, thread).call("record_commitment", input);
  const text = async (thread: string, input: Record<string, unknown>) => (await call(thread, input)).content[0].text;

  expect(nimisMcp(backend, worker.id).server().tools.map(t => t.name)).not.toContain("record_commitment");
  expect(await text(worker.id, { text: "Fix it", state: "running", next: "Wait" })).toBe("Assistant only.");

  // Existing notes from before commitments had a state still load and stay editable.
  const hold = backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id: null, note });
  const holdId = hold.entries[0].id;
  expect(await text(a.id, { id: holdId, text: "Ship it", state: "done", next: "Merged" })).toMatch(/no longer exists or isn.t a commitment/);
  expect(() => backend.changeAssistantMemory(hold.version, { action: "save", id: holdId, note: { ...note, state: "running" } })).toThrow(/Invalid/);

  expect(await text(a.id, { text: "Mine", state: "running", next: "x", threadId: a.id })).toMatch(/not your own/);
  const recorded = await text(a.id, { text: "Fix the parser", state: "running", next: "Worker is testing", threadId: worker.id });
  let [, id, revision] = recorded.match(/commitment (\S+), revision (\S+)\./)!;
  let entry = backend.getAssistantMemory().entries.find(e => e.id === id)!;
  expect(entry.note).toMatchObject({ category: "Commitments", projectId: project.id, threadId: worker.id, state: "running", next: "Worker is testing" });
  expect(entry.note!.when).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  // Running on record but idle live: flagged in context, with the live state alongside.
  let context = memoryContext(store, a.projectId);
  expect(context).toContain(`"id":"${id}","revision":"${revision}"`);
  expect(context).toContain(`"conversation":{"status":"idle","settled":false}`);
  expect(context).toMatch(/"stale":"Its conversation is idle, not running\."/);

  // An update needs the revision it read, so a correction the user made meanwhile survives.
  expect(await text(a.id, { id, text: "Fix it", state: "done", next: "x" })).toMatch(/Pass the commitment's revision/);
  const corrected = { ...entry.note!, text: "Fix the parser and the lexer", state: "blocked" as const };
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id, note: corrected });
  const stale = await text(a.id, { id, revision, state: "running", next: "Worker is testing" });
  expect(stale).toMatch(/changed since that revision/);
  // The error leaves out the current revision, so the assistant can't retry straight over the user.
  expect(stale).not.toMatch(/[\da-f]{12}/);
  expect(backend.getAssistantMemory().entries.find(e => e.id === id)?.note).toEqual(corrected);
  revision = memoryContext(store, a.projectId).match(new RegExp(`"id":"${id}","revision":"(\\w+)"`))![1];

  // Waiting for the user's decision matches an idle thread. Leaving out text keeps the user's.
  [, , revision] = (await text(a.id, { id, revision, state: "waiting", next: "User picks an approach" })).match(/commitment (\S+), revision (\S+)\./)!;
  entry = backend.getAssistantMemory().entries.find(e => e.id === id)!;
  expect(entry.note).toMatchObject({ threadId: worker.id, state: "waiting", text: "Fix the parser and the lexer" });
  expect(memoryContext(store, a.projectId)).not.toContain('"stale"');

  await backend.settleThread(worker.id);
  expect(memoryContext(store, a.projectId)).toContain("Its conversation is settled.");
  expect(memoryContext(store, a.projectId)).toContain(`"conversation":{"status":"idle","settled":true}`);
  await backend.deleteThread(worker.id, false);
  context = memoryContext(store, a.projectId);
  expect(context).toContain(`"conversation":"missing"`);
  expect(context).toContain("Its conversation no longer exists.");
  // The user can still correct it with the deleted conversation linked, but not link a new missing one.
  const orphan = backend.getAssistantMemory().entries.find(e => e.id === id)!.note!;
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id, note: { ...orphan, state: "blocked" } });
  expect(() => backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id: null, note: { ...orphan } })).toThrow(/matching conversation/);
  expect(() => backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id, note: { ...orphan, threadId: "other-missing" } })).toThrow(/matching conversation/);
  revision = memoryContext(store, a.projectId).match(new RegExp(`"id":"${id}","revision":"(\\w+)"`))![1];

  // Done never goes stale, and the user's other notes are untouched.
  await text(a.id, { id, revision, state: "done", next: "PR #1 merged" });
  context = memoryContext(store, a.projectId);
  expect(context).not.toContain('"stale"');
  expect(backend.getAssistantMemory().entries.find(e => e.id === holdId)?.note).toEqual(note);
  expect(await text(a.id, { text: "Other", state: "running", next: "x", threadId: "missing" })).toMatch(/not your own/);
  expect(await text(a.id, { state: "running", next: "x" })).toMatch(/Describe/);

  // Deleting cancels it for good: the assistant can't record it again by id.
  const current = backend.getAssistantMemory();
  backend.changeAssistantMemory(current.version, { action: "delete", id });
  expect(await text(a.id, { id, revision: "anything", state: "running", next: "x" })).toMatch(/may have cancelled it/);
  expect(backend.getAssistantMemory().entries.find(e => e.id === id)).toBeUndefined();
  backend.shutdown();
});

it("caps commitments, invalidates open dialogs and updates notes saved before commitments had a state", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const legacy = { category: "Commitments" as const, text: "Old promise", projectId: null, threadId: null, when: "", why: "" };
  store.setSetting("assistantMemory:" + a.projectId, { revision: 1, items: [{ id: "old", note: legacy }] });
  const opened = backend.getAssistantMemory();
  expect(opened.entries[0].note).toEqual(legacy);
  const mcp = nimisMcp(backend, a.id);
  const text = async (input: Record<string, unknown>) => (await mcp.call("record_commitment", input)).content[0].text;
  const revision = memoryContext(store, a.projectId).match(/"id":"old","revision":"(\w+)"/)![1];
  expect(await text({ id: "old", revision, state: "done", next: "Shipped" })).toMatch(/Recorded commitment old/);
  expect(backend.getAssistantMemory().entries[0].note).toEqual({ ...legacy, state: "done", next: "Shipped" });
  // A dialog opened before the assistant's write can't save over it.
  expect(() => backend.changeAssistantMemory(opened.version, { action: "delete", id: "old" })).toThrow(/Memory changed/);

  // Other notes don't count toward the cap.
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id: null, note });
  for (let i = 1; i < 50; i++) expect(await text({ text: `Task ${i}`, state: "running", next: "x" })).toMatch(/Recorded/);
  expect(await text({ text: "One more", state: "running", next: "x" })).toMatch(/at most 50/);
  const latest = memoryContext(store, a.projectId).match(/"id":"old","revision":"(\w+)"/)![1];
  expect(await text({ id: "old", revision: latest, state: "done", next: "Shipped and announced" })).toMatch(/Recorded/);
  // Like a user's edit, the update moves to the top.
  expect(backend.getAssistantMemory().entries[0].id).toBe("old");
  backend.shutdown();
});

it("keeps the assistant's commitments within the memory budget", async () => {
  const { backend } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const mcp = nimisMcp(backend, a.id);
  const long = "x".repeat(2000);
  let result = "";
  for (let i = 0; i < 20 && !/full/.test(result); i++) {
    result = (await mcp.call("record_commitment", { text: long, state: "running", next: long })).content[0].text;
  }
  expect(result).toMatch(/Memory is full. Ask the user/);
  const before = backend.getAssistantMemory();
  expect((await mcp.call("record_commitment", { text: long, state: "running", next: long })).content[0].text).toMatch(/full/);
  expect(backend.getAssistantMemory().version).toBe(before.version);
  backend.shutdown();
});

it("never lets the assistant rewrite a file override, even one corrected into a commitment", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  mkdirSync(join(a.cwd, "notes"));
  writeFileSync(join(a.cwd, "notes", "plan.md"), "raw plan");
  const path = "notes/plan.md";
  const promise = { category: "Commitments" as const, text: "Corrected plan", projectId: null, threadId: null, when: "", why: "" };
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "save", id: path, note: promise });
  const text = (await nimisMcp(backend, a.id).call("record_commitment", { id: path, revision: "x", state: "done", next: "x" })).content[0].text;
  expect(text).toMatch(/isn't a commitment/);
  expect(backend.getAssistantMemory().entries.find(e => e.id === path)).toMatchObject({ note: promise, source: { overridden: true } });
  expect(memoryContext(store, a.projectId)).toContain(`"replacesEntireFile":"${path}"`);
  backend.shutdown();
});

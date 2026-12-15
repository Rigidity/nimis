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
  expect(await text(a.id, { id: holdId, text: "Ship it", state: "done", next: "Merged" })).toMatch(/Unknown commitment/);
  expect(() => backend.changeAssistantMemory(hold.version, { action: "save", id: holdId, note: { ...note, state: "running" } })).toThrow(/Invalid/);

  const recorded = await text(a.id, { text: "Fix the parser", state: "running", next: "Worker is testing", threadId: worker.id });
  const id = recorded.match(/commitment (\S+)\./)![1];
  let entry = backend.getAssistantMemory().entries.find(e => e.id === id)!;
  expect(entry.note).toMatchObject({ category: "Commitments", projectId: project.id, threadId: worker.id, state: "running", next: "Worker is testing" });
  expect(entry.note!.when).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  // Running on record but idle live: flagged in context, with the live state alongside.
  let context = memoryContext(store, a.projectId);
  expect(context).toContain(`"id":"${id}"`);
  expect(context).toContain(`"conversation":{"status":"idle","settled":false}`);
  expect(context).toMatch(/"stale":"Its conversation is idle, not running\."/);

  // Waiting for the user's decision matches an idle thread.
  await text(a.id, { id, text: "Fix the parser", state: "waiting", next: "User picks an approach" });
  entry = backend.getAssistantMemory().entries.find(e => e.id === id)!;
  expect(entry.note).toMatchObject({ threadId: worker.id, state: "waiting" });
  expect(memoryContext(store, a.projectId)).not.toContain('"stale"');

  await backend.settleThread(worker.id);
  expect(memoryContext(store, a.projectId)).toContain("Its conversation is settled.");
  await backend.deleteThread(worker.id, false);
  context = memoryContext(store, a.projectId);
  expect(context).toContain(`"conversation":"missing"`);
  expect(context).toContain("Its conversation no longer exists.");

  // Done never goes stale, and the user's other notes are untouched.
  await text(a.id, { id, text: "Fix the parser", state: "done", next: "PR #1 merged" });
  context = memoryContext(store, a.projectId);
  expect(context).not.toContain('"stale"');
  expect(backend.getAssistantMemory().entries.find(e => e.id === holdId)?.note).toEqual(note);
  expect(await text(a.id, { text: "Other", state: "running", next: "x", threadId: "missing" })).toBe("Unknown thread.");
  backend.shutdown();
});

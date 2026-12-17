import { Dir, unlinkSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { makeBackend, makeRepo, tempDir, waitFor } from "../test/helpers";
import { automaticNoteUpdates, inspectMemory, memoryContext, savedHolds } from "./memory";
import { prepareAssistantFolder } from "./assistant";
import { changePreference } from "./assistantPreferences";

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
  const checkPrivacy = () => expect(memoryContext(store, a)).not.toMatch(/untouched-raw-content|updated|original|again/);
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
  expect(memoryContext(store, a)).toContain(note.text);
  const removed = backend.changeAssistantMemory(next.version, { action: "delete", id });
  expect(memoryContext(store, a)).not.toContain(note.text);
  expect(memoryContext(store, a)).toContain(id);
  checkPrivacy();
  expect(readFileSync(path, "utf8")).toBe("updated");
  writeFileSync(path, "again");
  expect(() => backend.changeAssistantMemory(removed.version, { action: "restore", id })).toThrow();
  const fresh = backend.getAssistantMemory();
  expect(fresh.entries[0].source?.changed).toBe(true);
  backend.changeAssistantMemory(fresh.version, { action: "restore", id });
  expect(memoryContext(store, a)).not.toContain(id);
  checkPrivacy();
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "delete", id });
  unlinkSync(path);
  const missing = backend.getAssistantMemory();
  expect(missing.entries[0].source?.text).toBeUndefined();
  backend.changeAssistantMemory(missing.version, { action: "restore", id });
  expect(memoryContext(store, a)).not.toContain(id);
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
  const context = memoryContext(store, a);
  expect(context).toContain(project.name);
  expect(context).toContain(worker.id);
  expect(context).not.toContain(other.id);
  const lookup = store.getProject.bind(store);
  const hidden = { ...project, privacy: "private" };
  const projects = vi.spyOn(store, "getProject").mockImplementation(id => id === project.id ? hidden : lookup(id));
  const restricted = memoryContext(store, a);
  for (const value of [note.text, project.id, project.name, worker.id]) expect(restricted).not.toContain(value);
  projects.mockRestore();
  const memory = backend.getAssistantMemory();
  const current = memory.entries[0];
  const checkDenied = () => {
    for (const action of ["save", "autosave"] as const) {
      expect(() => backend.changeAssistantMemory(memory.version, { action, id: current.id, note: current.note!, expectedOwner: memory.owner })).toThrow(/matching/);
    }
    expect(backend.getAssistantMemory()).toEqual(memory);
  };
  const projectSpy = vi.spyOn(store, "getProject").mockImplementation(id => id === project.id ? hidden : lookup(id));
  checkDenied();
  projectSpy.mockRestore();
  const lookupThread = store.getThread.bind(store);
  const threadSpy = vi.spyOn(store, "getThread");
  for (const patch of [{ privacy: "private" }, { privacy: "incognito" }, { assistant: true }] as const) {
    threadSpy.mockImplementation(id => id === worker.id ? { ...worker, ...patch } : lookupThread(id));
    checkDenied();
  }
  threadSpy.mockRestore();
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
  const context = memoryContext(store, second);
  for (const value of [decision.text, decision.when, decision.why]) expect(context).toContain(value);
  expect(() => backend.changeAssistantMemory(saved.version, { action: "delete", id })).toThrow(/changed/);
  await backend.removeProject(second.projectId);
  const third = await backend.createAssistant({ folder: join(dir, "other-home") });
  expect(backend.getAssistantMemory().entries).toEqual([]);
  expect(memoryContext(store, third)).toBe("");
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

it("edits mixed legacy notes without dropping history or rebinding missing links", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const items = (["Projects", "Decisions", "Commitments", "Holds"] as const).map(category => ({
    id: category,
    note: { ...note, category, projectId: "removed", threadId: "old-worker",
      ...(category === "Decisions" && { when: "2025-01-01", why: "Compatibility" }) },
  }));
  store.setSetting("assistantMemory:" + a.projectId, { revision: 12, items });
  let memory = backend.getAssistantMemory();
  expect(memory.entries).toEqual(items);
  for (const { id, note } of items) {
    const edited = { ...note, text: "Updated " + id };
    expect(() => backend.changeAssistantMemory(memory.version, {
      action: "save", id, note: { ...edited, threadId: "another" },
    })).toThrow(/matching/);
    memory = backend.changeAssistantMemory(memory.version, { action: "save", id, note: edited });
    expect(memory.entries[0]).toEqual({ id, note: edited });
  }
  const context = memoryContext(store, a);
  for (const { id } of items) {
    expect(memory.entries.find(entry => entry.id === id)?.note?.text).toBe("Updated " + id);
    expect(context).not.toContain("Updated " + id);
  }
  expect(context).not.toMatch(/Compatibility|old-worker/);
  backend.shutdown();
});

it("checks the live owner and linked conversation on every recall", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const path = join(a.cwd, "notes");
  mkdirSync(path);
  writeFileSync(join(path, "hidden.md"), "orchid original");
  const request = "Recall notes: orchid";
  const context = () => memoryContext(store, a, request);
  expect(context()).toContain("orchid original");
  backend.changeAssistantMemory(backend.getAssistantMemory().version, {
    action: "save", id: "notes/hidden.md", note: { ...note, text: "orchid correction", threadId: a.id },
  });
  expect(context()).toContain("orchid correction");
  expect(context()).not.toContain("orchid original");
  // Simulate a mode returned by a newer store outside the current Thread union.
  const unknownPrivacy = "unknown" as typeof a.privacy;
  for (const patch of [{ id: "stale" }, { projectId: "" }, { projectId: "missing" }, { assistant: false },
    { privacy: "private" }, { privacy: "incognito" }, { privacy: unknownPrivacy }] as const) {
    expect(memoryContext(store, { ...a, ...patch }, request)).toBeUndefined();
  }
  const primary = vi.spyOn(store, "getAssistantThread");
  for (const patch of [{ id: "replaced" }, { projectId: "another" }, { assistantId: "another" }, { cwd: "different" },
    { privacy: "private" }, { privacy: "incognito" }] as const) {
    primary.mockReturnValueOnce({ ...a, ...patch });
    expect(context()).toBeUndefined();
  }
  primary.mockRestore();
  const home = store.getProject(a.projectId)!;
  const projects = vi.spyOn(store, "getProject");
  for (const patch of [{ assistant: false }, { path: "different" }, { privacy: "private" }, { privacy: "unknown" }]) {
    projects.mockReturnValueOnce({ ...home, ...patch });
    expect(context()).toBeUndefined();
  }
  projects.mockRestore();
  // Keep the owner valid while varying only the linked conversation lookup.
  const owner = vi.spyOn(store, "getAssistantThread").mockReturnValue(a);
  const get = vi.spyOn(store, "getThread");
  for (const privacy of ["private", "incognito", unknownPrivacy] as const) {
    const hidden = { ...a, privacy };
    get.mockReturnValueOnce(hidden);
    expect(context()).not.toMatch(/orchid|hidden.md|Holds/);
  }
  get.mockReturnValueOnce(undefined);
  expect(context()).not.toContain(a.id);
  get.mockRestore();
  owner.mockRestore();
  await backend.deleteThread(a.id, false);
  await backend.createAssistant({});
  expect(context()).toBeUndefined();
  backend.shutdown();
});

it.each(["handoff", "reset"] as const)("rejects pending and retried edits after a secondary %s", async boundary => {
  const { backend } = await makeBackend(tempDir());
  const first = await backend.createAssistant({});
  const second = await backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  const initial = backend.getAssistantMemory(second.projectId);
  const saved = backend.changeAssistantMemory(initial.version, {
    action: "save", id: null, note, expectedOwner: initial.owner,
  }, second.projectId);
  const edit = { action: "autosave" as const, id: saved.entries[0].id, note: { ...note, text: "Pending" }, expectedOwner: saved.owner };
  const retry = (version: string) => backend.changeAssistantMemory(version, edit, edit.expectedOwner.assistantId);
  const other = backend.getAssistantMemory(first.projectId);
  expect(() => backend.changeAssistantMemory(other.version, edit, first.projectId)).toThrow(/session changed/);
  if (boundary === "handoff") await backend.startNewSession(second.id);
  else await backend.manageAssistant(second.id, "reset");
  const current = backend.getAssistantMemory(second.projectId);
  expect(current.owner.assistantId).toBe(second.projectId);
  expect(current.owner.primaryThreadId === second.id).toBe(boundary === "handoff");
  expect(current.owner).not.toEqual(saved.owner);
  expect(() => retry(saved.version)).toThrow(/changed/);
  expect(backend.getAssistantMemory(second.projectId)).toEqual(current);
  expect(() => retry(current.version)).toThrow(/session changed/);
  expect(backend.getAssistantMemory(second.projectId)).toEqual(current);
  expect(backend.getAssistantMemory(first.projectId)).toEqual(other);
  await backend.shutdown();
});

it("rechecks the selected home, primary and preferences across handoff and replacement", async () => {
  const dir = tempDir();
  const { backend, store, runners, results, statusOf } = await makeBackend(dir);
  const first = await backend.createAssistant({});
  const path = join(dir, "second");
  await prepareAssistantFolder(path);
  const home = store.insertProject({ id: "second", path, name: "Second", assistant: true, setupScript: "", createdAt: 1 });
  const second = store.insertThread({ ...first, id: "second-primary", projectId: home.id, cwd: path });
  for (const [thread, label] of [[first, "indigo"], [second, "amber"]] as const) {
    mkdirSync(join(thread.cwd, "notes"));
    writeFileSync(join(thread.cwd, "notes", "plan.md"), "orchid " + label);
    changePreference(store, 0, { action: "add", text: label + " style" }, thread.projectId);
    store.setSetting("assistantMemory:" + thread.projectId, {
      revision: 1, items: [{ id: "saved", note: { ...note, category: "Projects", text: label + " project" } }],
    });
  }
  const original = backend.getAssistantMemory();
  const delayed = { action: "autosave" as const, id: "saved", note, expectedOwner: original.owner };
  const lookup = store.getAssistantThread.bind(store);
  const selected = vi.spyOn(store, "getAssistantThread").mockImplementation(id => lookup(id ?? home.id));
  const other = backend.getAssistantMemory();
  expect(other.owner).toMatchObject({ assistantId: home.id, primaryThreadId: second.id });
  expect(() => backend.changeAssistantMemory(original.version, delayed)).toThrow(/changed/);
  expect(() => backend.changeAssistantMemory(other.version, delayed)).toThrow(/session changed/);
  expect(backend.getAssistantMemory()).toEqual(other);
  selected.mockRestore();
  const off = backend.changeAssistantMemory(original.version, { action: "automaticSaving", enabled: false });
  expect(automaticNoteUpdates(store, first)).toBe(false);
  expect(automaticNoteUpdates(store, second)).toBe(true);
  expect(backend.getAssistantMemory()).toEqual(off);
  const query = "Recall notes: orchid";
  const done = (count: number) => waitFor(() => results(second.id).length === count && statusOf(second.id) === "idle", "secondary turn");
  const context = () => runners.at(-1)!["lastContext"];
  backend.sendMessage(second.id, query);
  await done(1);
  expect(context()).toContain("amber style");
  expect(context()).toContain("amber project");
  expect(context()).not.toMatch(/orchid|indigo/);
  backend.sendUserMessage(second.id, query);
  await done(2);
  expect(context()).toContain("orchid amber");
  expect(context()).not.toContain("indigo");
  await backend.startNewSession(second.id);
  await done(4);
  expect(context()).toContain("amber style");
  expect(context()).toContain("amber project");
  expect(context()).not.toMatch(/orchid amber|indigo/);
  writeFileSync(join(path, "notes", "plan.md"), "orchid updated");
  backend.sendUserMessage(second.id, query);
  await done(5);
  expect(context()).toContain("orchid updated");
  expect(context()).not.toMatch(/orchid amber|indigo/);
  for (const patch of [{ assistantId: first.projectId }, { cwd: first.cwd }, { id: first.id },
    { projectId: first.projectId, assistantId: first.projectId, cwd: first.cwd }]) {
    expect(memoryContext(store, { ...second, ...patch }, query)).toBeUndefined();
  }
  await backend.manageAssistant(second.id, "reset");
  expect(memoryContext(store, second, query)).toBeUndefined();
  const replacement = store.getAssistantThread(home.id)!;
  expect(memoryContext(store, { ...replacement, id: second.id }, query)).toBeUndefined();
  expect(memoryContext(store, replacement, query)).not.toMatch(/indigo|orchid updated|amber project/);
  expect(memoryContext(store, first, query)).toContain("orchid indigo");
  await backend.shutdown();
});

it("ranks bounded excerpts and drops changed, excluded and missing sources without caching", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const dir = join(a.cwd, "notes");
  mkdirSync(dir);
  for (let i = 0; i < 6; i++) writeFileSync(join(dir, i + ".md"), "orchid");
  const file = join(dir, "z.md");
  writeFileSync(file, "İ".repeat(3000) + "orchid lilac" + "y".repeat(2000) + "tail");
  const context = () => memoryContext(store, a, "Recall notes: ORCHID lilac")!;
  const first = context();
  expect(first.match(/"excerpt"/g)).toHaveLength(4);
  expect(first).toMatch(/notes\/z.md.*"modified":"\d{4}-.*orchid lilac.*notes\/0.md/);
  expect(first).not.toContain("tail");
  writeFileSync(file, "σ");
  expect(memoryContext(store, a, "Recall notes: σ ς")).toContain('"score":1,"excerpt":"σ"');
  writeFileSync(file, "orchid lilac new");
  expect(context()).toContain("lilac new");
  unlinkSync(file);
  expect(context()).not.toContain("z.md");
  backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "delete", id: "notes/0.md" });
  writeFileSync(join(dir, "0.md"), "orchid lilac excluded");
  expect(context()).not.toContain("excluded");
  backend.shutdown();
});

it("expires at midnight UTC, retaining holds and excluding the original through edits and forgetting", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const dir = join(a.cwd, "notes");
  mkdirSync(dir);
  const id = "notes/plan.md";
  const file = join(a.cwd, id);
  writeFileSync(file, "orchid original");
  const edit = { action: "save" as const, id, note: { ...note, expiresOn: "2030-05-01" } };
  const { version } = backend.getAssistantMemory();
  expect(() => backend.changeAssistantMemory(version, { ...edit, note: { ...note, expiresOn: "2030-02-30" } })).toThrow(/Invalid/);
  const saved = backend.changeAssistantMemory(version, edit);
  const context = () => memoryContext(store, a, "Recall notes: orchid");
  const cutoff = Date.parse("2030-05-01T00:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff - 1);
  try {
    expect(context()).toContain(note.text);
    clock.mockReturnValue(cutoff);
    expect(context()).not.toMatch(/Release deferred|orchid original|2030-05-01/);
    expect(context()).toContain('"replacesEntireFile":"notes/plan.md","note":null');
    expect(savedHolds(store, a.projectId)).toEqual([edit.note]);
    expect(backend.getAssistantMemory()).toEqual(saved);
    writeFileSync(file, "orchid changed");
    expect(context()).not.toContain("orchid changed");
    const updated = backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "expiry", id, expiresOn: "2000-01-01" });
    expect(updated.entries[0].source?.changed).toBe(true);
    expect(updated).toEqual(backend.getAssistantMemory());
    const active = backend.changeAssistantMemory(updated.version, { action: "expiry", id, expiresOn: null });
    expect(active.entries[0].source?.changed).toBe(true);
    expect(context()).toContain(note.text);
    const forgotten = backend.changeAssistantMemory(active.version, { action: "delete", id });
    expect(context()).not.toMatch(/orchid changed|Release deferred/);
    expect(readFileSync(file, "utf8")).toBe("orchid changed");
    backend.changeAssistantMemory(forgotten.version, { action: "restore", id });
    expect(context()).toContain("orchid changed");
  } finally {
    clock.mockRestore();
    backend.shutdown();
  }
});

it("defaults legacy homes to automatic saving, rejects late autosaves and preserves explicit edits", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const id = "legacy";
  store.setSetting("assistantMemory:" + a.projectId, { revision: 1, items: [{ id, note }] });
  const old = backend.getAssistantMemory();
  expect(old.automaticSaving).toBe(true);
  const edit = { action: "autosave" as const, id, note: { ...note, text: "Pending" }, expectedOwner: old.owner };
  const off = backend.changeAssistantMemory(old.version, { action: "automaticSaving", enabled: false });
  expect(() => backend.changeAssistantMemory(old.version, edit)).toThrow(/changed/);
  expect(() => backend.changeAssistantMemory(off.version, edit)).toThrow(/Automatic saving/);
  expect(backend.getAssistantMemory()).toEqual(off);
  const explicit = backend.changeAssistantMemory(off.version, { ...edit, action: "save" });
  expect(memoryContext(store, a)).toContain("Pending");
  const on = backend.changeAssistantMemory(explicit.version, { action: "automaticSaving", enabled: true });
  expect(() => backend.changeAssistantMemory(old.version, edit)).toThrow(/changed/);
  backend.changeAssistantMemory(on.version, { ...edit, note });
  expect(memoryContext(store, a)).toContain(note.text);
  backend.shutdown();
});

it("refuses automatic updates and memory writes for nonordinary or unavailable owners", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const memory = backend.getAssistantMemory();
  const lookup = vi.spyOn(store, "getAssistantThread");
  const unknownPrivacy = "unknown" as typeof a.privacy;
  for (const privacy of ["private", "incognito", unknownPrivacy] as const) {
    const hidden = { ...a, privacy };
    lookup.mockReturnValue(hidden);
    expect(() => automaticNoteUpdates(store, a)).toThrow(/unavailable/);
    expect(() => backend.changeAssistantMemory(memory.version, { action: "save", id: null, note })).toThrow(/unavailable/);
    expect(() => backend.changeAssistantMemory(memory.version, { action: "automaticSaving", enabled: true })).toThrow(/unavailable/);
  }
  lookup.mockReturnValue(undefined);
  expect(() => automaticNoteUpdates(store, a)).toThrow(/unavailable/);
  lookup.mockRestore();
  expect(backend.getAssistantMemory()).toEqual(memory);
  backend.shutdown();
});

it("allows toggling full legacy homes and skips updates on unreadable settings", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const a = await backend.createAssistant({});
  const key = "assistantMemory:" + a.projectId;
  const items = ["a", "b"].map(id => ({ id, note: { ...note, text: "" } }));
  const saved = { revision: 1, items };
  items[0].note.text = "a".repeat(16000);
  items[1].note.text = "b".repeat(32000 - JSON.stringify(saved).length);
  store.setSetting(key, saved);
  const off = backend.changeAssistantMemory(backend.getAssistantMemory().version, { action: "automaticSaving", enabled: false });
  expect(automaticNoteUpdates(store, a)).toBe(false);
  const on = backend.changeAssistantMemory(off.version, { action: "automaticSaving", enabled: true });
  expect(on.entries).toEqual(items);
  expect(automaticNoteUpdates(store, a)).toBe(true);
  expect(() => backend.changeAssistantMemory(on.version, { action: "save", id: null, note })).toThrow(/full/);
  store.setSetting(key, { ...saved, automaticSaving: "unknown" });
  expect(automaticNoteUpdates(store, a)).toBe(false);
  expect(memoryContext(store, a)).toContain("Memory unavailable");
  backend.shutdown();
});

it("keeps reply memory scoped across home switches, hidden links and a primary reset", async () => {
  const { backend, store, results, statusOf } = await makeBackend(tempDir());
  const first = await backend.createAssistant({});
  const second = await backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  const project = await backend.addProject(makeRepo(tempDir()));
  const linked = store.insertThread({ ...first, id: "linked", assistant: false, projectId: project.id, cwd: project.path });
  const hidden = store.insertThread({ ...linked, id: "hidden", privacy: "private" });
  const turn = async (owner: typeof first, text: string) => {
    const id = owner.projectId;
    const saved = backend.changeAssistantMemory(backend.getAssistantMemory(id).version, {
      action: "save", id: null, note: { ...note, category: "Projects", projectId: project.id, threadId: linked.id, text },
    }, id);
    // A historical reference to a now-local source must never enter recall or the inspector.
    const key = "assistantMemory:" + id;
    const previous = store.getValue<{ items: unknown[] }>(key)!;
    store.setSetting(key, { ...previous, items: [...previous.items, { id: "old", note: {
      ...note, category: "Projects", projectId: project.id, threadId: hidden.id, text: "hidden marker",
    } }] });
    backend.sendUserMessage(owner.id, "silent");
    await waitFor(() => results(owner.id).length === 1 && statusOf(owner.id) === "idle", "assistant reply");
    const seq = backend.getEvents(owner.id).find(e => e.event.kind === "turn-end")!.seq;
    return { seq, entry: saved.entries[0].id, inspect: () => backend.inspectReplyMemory(id, owner.id, seq) };
  };
  const a = await turn(first, "indigo");
  const b = await turn(second, "amber");
  expect(a.seq).toEqual(b.seq);
  expect(a.inspect()?.entries.map(e => e.text)).toEqual(["indigo"]);
  expect(b.inspect()?.entries.map(e => e.text)).toEqual(["amber"]);
  const lookup = store.getThread.bind(store);
  for (const privacy of ["private", "incognito"] as const) {
    const access = vi.spyOn(store, "getThread").mockImplementation(id => id === linked.id ? { ...linked, privacy } : lookup(id));
    expect(a.inspect()?.entries).toEqual([]);
    access.mockImplementation(id => id === first.id ? { ...first, privacy } : lookup(id));
    expect(a.inspect()).toBeNull();
    access.mockRestore();
  }
  expect(backend.inspectReplyMemory(first.projectId, second.id, b.seq)).toBeNull();
  expect(backend.inspectReplyMemory(second.projectId, first.id, a.seq)).toBeNull();
  expect(backend.inspectReplyMemory("", first.id, a.seq)).toBeNull();
  backend.changeAssistantMemory(backend.getAssistantMemory(second.projectId).version, {
    action: "delete", id: b.entry,
  }, second.projectId);
  expect(b.inspect()?.entries).toEqual([]);
  expect(a.inspect()?.entries.map(e => e.text)).toEqual(["indigo"]);
  await backend.deleteThread(linked.id, false);
  expect(a.inspect()?.entries).toEqual([]);
  await backend.manageAssistant(second.id, "reset");
  expect(b.inspect()).toBeNull();
  await backend.shutdown();
});

it("finds late Markdown matches beyond the compact view and honors whole-file overrides on every scan", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const owner = await backend.createAssistant({});
  const home = owner.projectId;
  const dir = join(owner.cwd, "notes");
  mkdirSync(dir);
  for (let i = 0; i < 700; i++) writeFileSync(join(dir, i + ".md"), "iris " + "x".repeat(1200));
  const id = "notes/z.md";
  const file = join(owner.cwd, id);
  writeFileSync(file, "iris " + "a".repeat(128000) + "late orchid");
  const recall = () => memoryContext(store, owner, "Recall notes: iris orchid")!;
  const wide = () => backend.getAssistantMemory(home, "expanded");
  expect(backend.getAssistantMemory(home).entries.some(e => e.id === id)).toBe(false);
  expect(() => backend.getAssistantMemory(undefined, "expanded")).toThrow();
  const initial = wide();
  expect(initial.skipped).toBe(false);
  expect(initial.entries).toHaveLength(701);
  const capture = vi.fn();
  const context = memoryContext(store, owner, "Recall notes: iris orchid", capture)!;
  expect(capture).toHaveBeenCalledWith(expect.objectContaining({ partial: true }));
  const inspect = () => inspectMemory(store, capture.mock.calls[0][0])!;
  expect(inspect().entries.some(e => e.source === id && e.text.includes("late orchid"))).toBe(true);
  expect(context).toContain('"skipped":false,"truncated":true');
  expect(context).toMatch(/notes\/z.md.*late orchid/);
  expect(context.match(/"excerpt"/g)).toHaveLength(4);
  writeFileSync(file, "iris " + "x".repeat(128000) + "updated orchid");
  expect(inspect().entries.some(e => e.source === id)).toBe(false);
  const correction = { action: "save" as const, id, note: { ...note, category: "Projects" as const, text: "corrected" } };
  expect(() => backend.changeAssistantMemory(initial.version, correction, home)).toThrow(/changed/);
  expect(recall()).toContain("updated orchid");
  const saved = backend.changeAssistantMemory(wide().version, correction, home);
  expect(recall()).toContain("corrected");
  expect(recall()).not.toContain("updated orchid");
  const expired = backend.changeAssistantMemory(saved.version, { action: "expiry", id, expiresOn: "2020-01-01" }, home);
  expect(recall()).not.toMatch(/updated orchid|corrected/);
  backend.changeAssistantMemory(expired.version, { action: "delete", id }, home);
  writeFileSync(file, "iris orchid changed again");
  expect(recall()).not.toContain("changed again");
  backend.changeAssistantMemory(wide().version, { action: "restore", id }, home);
  expect(recall()).toContain("changed again");
  await backend.shutdown();
});

it("drops an early hit changed during traversal and respects a concurrent exclusion or revoked owner", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const owner = await backend.createAssistant({});
  const dir = join(owner.cwd, "notes");
  mkdirSync(join(dir, "z"), { recursive: true });
  const file = join(dir, "a.md");
  writeFileSync(file, "orchid old");
  const read = Dir.prototype.readSync;
  function duringScan(change: () => void, scan = () => memoryContext(store, owner, "Recall notes: orchid")) {
    let changed = false;
    const spy = vi.spyOn(Dir.prototype, "readSync").mockImplementation(function (this: Dir) {
      if (!changed && this.path === join(dir, "z")) {
        changed = true;
        change();
      }
      return read.call(this);
    });
    try {
      const context = scan();
      expect(changed).toBe(true);
      return context;
    } finally { spy.mockRestore(); }
  }
  for (const name of ["b", "c", "d", "e"]) writeFileSync(join(dir, name + ".md"), "orchid " + name);
  const changed = duringScan(() => {
    unlinkSync(file);
    writeFileSync(file, "orchid new");
  });
  expect(changed).toContain('"skipped":true');
  expect(changed).not.toContain("orchid old");
  expect(changed).toContain("orchid e");
  const wide = backend.getAssistantMemory(owner.projectId, "expanded");
  expect(() => duringScan(() => writeFileSync(file, "orchid newest"), () => {
    backend.changeAssistantMemory(wide.version, { action: "delete", id: "notes/a.md" }, owner.projectId);
    return "";
  })).toThrow(/changed/);
  writeFileSync(file, "iris " + "z".repeat(600) + " orchid new");
  expect(memoryContext(store, owner, "Recall notes: iris orchid")).toContain("iris ");
  writeFileSync(file, "iris " + "z".repeat(700) + " orchid new " + "x".repeat(1300));
  expect(memoryContext(store, owner, "Recall notes: iris orchid")).toMatch(/iris .*orchid new/);
  const memory = backend.getAssistantMemory(owner.projectId);
  expect(duringScan(() => backend.changeAssistantMemory(memory.version, { action: "delete", id: "notes/a.md" }, owner.projectId)))
    .not.toContain("orchid new");
  expect(duringScan(() => vi.spyOn(store, "getAssistantThread").mockReturnValueOnce(undefined))).toBeUndefined();
  await backend.shutdown();
});

it("reports an incomplete expanded scan at the byte ceiling and skips links and invalid files", async () => {
  const { backend, store } = await makeBackend(tempDir());
  const owner = await backend.createAssistant({});
  const dir = join(owner.cwd, "notes");
  mkdirSync(dir);
  writeFileSync(join(owner.cwd, "outside.md"), "orchid outside");
  symlinkSync(join(owner.cwd, "outside.md"), join(dir, "a.md"));
  for (let i = 0; i < 32; i++) writeFileSync(join(dir, "b" + i + ".md"), Buffer.alloc(256 * 1024, 255));
  writeFileSync(join(dir, "z.md"), "orchid last");
  const recall = () => memoryContext(store, owner, "Recall notes: orchid");
  expect(recall()).toContain('"skipped":true');
  expect(recall()).not.toMatch(/outside|orchid last/);
  unlinkSync(join(dir, "b0.md"));
  expect(recall()).toContain("orchid last");
  await backend.shutdown();
});

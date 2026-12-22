import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { defaultAttentionRules } from "@shared/attention";
import { CODING_PRESET_VERSION } from "@shared/assistantPreset";
import { isOrdinary, localEvent } from "@shared/privacy";
import { guardsTellCaseApart, makeBackend, makeProject, sh, tempDir, waitFor, legacyPrivateAssistant } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";
import { memoryContext } from "./memory";
import { nimisMcp } from "./mcp";
import { THREAD_UNAVAILABLE } from "./mcpInspection";
import { PairedThreads } from "./pairedThreads";

const secret = "sentinelBlueHeron490";
const row = {
  id: "ordinary", projectId: "p", title: "public", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp",
  worktreePath: null, branch: null, sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium",
  costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
} as const;

describe("local-only conversations", () => {
  it("filters private titles in SQLite before ordinary list rows reach the backend", () => {
    const file = join(tempDir(), "db");
    const seed = new Store(file);
    seed.insertProject({ id: "p", name: "visible project", path: "/p", setupScript: "", createdAt: 0 });
    seed.insertThread(row);
    seed.insertThread({ ...row, id: "hidden", title: secret, privacy: "private" });
    legacyPrivateAssistant(seed, secret);
    seed["db"].close();

    const store = new Store(file);
    const db = store["db"];
    const prepare = db.prepare.bind(db);
    const rows: unknown[] = [];
    vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      const all = statement.all.bind(statement);
      vi.spyOn(statement, "all").mockImplementation((...args) => {
        const result = all(...args);
        rows.push(...result);
        return result;
      });
      return statement;
    });
    store.listProjects();
    store.listThreads();
    store.listThreads("p");
    expect(JSON.stringify(rows)).toContain("visible project");
    expect(JSON.stringify(rows)).toContain(row.title);
    expect(JSON.stringify(rows)).not.toContain(secret);
    db.close();
  });

  it("keeps visible positions independent of interleaved private inserts and moves", () => {
    const store = new Store(join(tempDir(), "db"));
    store.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
    const first = store.insertThread(row);
    const hidden = store.insertThread({ ...row, id: "hidden", privacy: "private" });
    // A private thread sits at a fraction, so ordinary positions stay whole and gapless.
    expect(hidden.position).toBe(first.position - 0.5);
    const second = store.insertThread({ ...row, id: "second" });
    expect(second.position).toBe(first.position - 1);
    const at = (id: string) => store.getThread(id)!.position;
    expect(at(second.id) < at(hidden.id) && at(hidden.id) < at(first.id)).toBe(true);
    store.moveThreadToTop(hidden.id);
    store.moveThreadToTop(hidden.id);
    expect(at(hidden.id)).toBeLessThan(at(second.id));
    store.moveThreadToTop(first.id);
    expect(at(first.id)).toBe(second.position - 1);
    expect(at(first.id) < at(hidden.id) && at(hidden.id) < at(second.id)).toBe(true);
    store["db"].close();
  });

  it("upgrades ordinary history and preserves local visibility across rotation and restart", () => {
    const file = join(tempDir(), "db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN privacy"))));
    old.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
    old.insertThread(row);
    old["db"].close();
    const store = new Store(file);
    expect(isOrdinary(store.getThread(row.id)!)).toBe(true);
    expect(() => store.insertThread({ ...row, id: "invalid", assistant: true, privacy: "private" })).toThrow(/assistant home/);
    expect(store.getProject("p")).toBeDefined();
    const home = store.insertProject({ id: "home", name: secret, path: "/home", assistant: true, setupScript: "", createdAt: 0 });
    const t = store.insertThread({ ...row, projectId: "home", assistant: true, id: "hidden", title: secret, privacy: "private", sessionId: "s" });
    const { seq } = store.appendEvent(t.id, { kind: "user", text: secret });
    for (const thread of [t, row]) {
      store.insertCodexRequest(thread.id, { turnId: "turn", input: 1, output: 1, cached: 0, reasoning: 0, cumulative: 2 }, 1);
      store.insertTurnUsage({ threadId: thread.id, projectId: thread.projectId, threadTitle: thread.title, provider: thread.provider, at: 1, costUsd: 1, shares: null });
    }
    expect(store.rotateAssistant(t.id, "s", seq, secret)).toBe(true);
    store["db"].close();
    const next = new Store(file);
    expect(next.getThread(t.id)).toMatchObject({ assistantId: home.id, privacy: "private", title: secret });
    expect(next.continuity(t.id)?.summary).toBe(secret);
    expect(next.getCodexHistory(0).tokens.map(r => r.threadId)).toEqual([row.id]);
    expect(next.listTurnUsage(0).map(r => r.threadId)).toEqual([row.id]);
    next.reorderThreads("home", []);
    next.reorderProjects(["home", "p"]);
    expect(next.getThread(t.id)?.position).toBe(t.position);
    expect(next["db"].prepare("SELECT position FROM projects WHERE id = 'home'").get()?.position).toBe(home.position);
    expect(next.getAssistantThread()).toBeUndefined();
    // The store resolves it for the thread lifecycle; shared lists and lookups (Backend.getThread) don't.
    expect(next.isLocalOnly(t.id)).toBe(true);
    expect(next.listProjects().map(p => p.id)).toEqual(["p"]);
    expect(next.listThreads().map(t => t.id)).toEqual([row.id]);
    next.saveLink({ id: "link", threadId: t.id, kind: "jira", ref: "HIDDEN-10", role: "implementing", source: "user",
      title: secret, url: null, state: null, pr: null, dismissed: false, createdAt: 1, updatedAt: 1 });
    expect(next.jiraProjects().size).toBe(0);
    expect(next.fillJiraUrls("https://example.com")).toEqual([]);
    expect(next.linksForThreads([t.id])).toEqual([]);
    expect(next.search(secret)).toEqual([]);
    next.appendEvent(row.id, { kind: "user", text: "sharedword" });
    for (let i = 0; i < 500; i++) next.appendEvent(t.id, { kind: "user", text: "sharedword" });
    expect(next.search("sharedword").map(r => r.threadId)).toEqual([row.id]);
    expect(next["db"].prepare("SELECT thread_id FROM message_text").all()).toEqual([{ thread_id: row.id }]);
    expect(() => next.deleteProject("home")).toThrow();
    expect(() => next.insertThread({ ...row, id: "child", parentId: t.id })).toThrow();
    expect(() => next.setWatch(row.id, t.id, ["finished"], 0)).toThrow();
    expect(() => next.updateThread(t.id, { privacy: "ordinary" })).toThrow();
    for (const privacy of ["unknown", null, "incognito"] as never[]) {
      expect(isOrdinary({ privacy })).toBe(false);
      expect(() => next.insertThread({ ...row, id: "invalid", privacy })).toThrow(/privacy/);
      expect(next.getThread("invalid")).toBeUndefined();
    }
    next["db"].close();
  });

  it.each(["fresh", "legacy", "identity"])("keeps mixed homes separate across upgrades and primary replacement (%s)", schema => {
    const file = join(tempDir(), "db");
    const before = (name: string) => MIGRATIONS.findIndex(m => m.includes("ADD COLUMN " + name));
    expect(before("idle_check_at")).toBeGreaterThanOrEqual(0);
    expect(before("idle_check_at")).toBeLessThan(before("default_assistant"));
    expect(before("default_assistant")).toBeLessThan(before("privacy"));
    const initial = new Store(file, schema === "fresh" ? MIGRATIONS :
      MIGRATIONS.slice(0, before(schema === "legacy" ? "default_assistant" : "privacy")));
    initial.insertProject({ id: "main", name: "Main", path: "/main", setupScript: "", createdAt: 0,
      assistant: true, defaultAssistant: schema !== "legacy" });
    // Seed the old primary without asking an older schema for a default identity.
    initial.insertThread({ ...row, projectId: "main", assistant: schema !== "legacy", cwd: "/main" });
    if (schema === "legacy") initial["db"].prepare("UPDATE threads SET assistant = 1 WHERE id = ?").run(row.id);
    initial.appendEvent(row.id, { kind: "user", text: "ordinary history" });
    initial["db"].close();

    const store = new Store(file);
    const home = store.insertProject({ id: "local", name: secret, path: "/local", assistant: true, setupScript: "", createdAt: 1 });
    const local = store.insertThread({ ...row, projectId: home.id, cwd: home.path, id: "hidden", assistant: true, privacy: "private" });
    store.setSetting("assistantUpdates", { assistantId: local.id, projects: { [local.id]: {}, main: {} } });
    const replacement = store.replaceAssistant(local, "/moved", true, () => {})!;
    expect(replacement).toMatchObject({ assistantId: home.id, privacy: "private" });
    store["db"].close();

    const next = new Store(file);
    expect(next.getAssistantThread()).toMatchObject({ id: row.id, assistantId: "main" });
    expect(next.getAssistantThread("main")).toEqual(next.getAssistantThread());
    expect(next.listEvents(row.id)[0].event).toMatchObject({ text: "ordinary history" });
    expect(next.getValue("assistantUpdates")).toEqual({ assistantId: "", projects: { main: {} } });
    expect(next.getThread(replacement.id)?.assistantId).toBe(home.id);
    for (const id of [home.id, local.id, replacement.id, "stale", ""]) {
      expect(next.getAssistantHome(id)).toBeUndefined();
      expect(next.getAssistantThread(id)).toBeUndefined();
    }
    next.deleteThread(row.id);
    expect(() => next.insertThread({ ...row, projectId: "main", assistant: true, privacy: "private" })).toThrow(/non-default/);
    expect(next.getAssistantThread()).toBeUndefined();
    expect(next.getAssistantHome()?.id).toBe("main");
    next["db"].close();
  });

  it("keeps voice, role dispatch and memory on ordinary homes without rerouting hidden or stale destinations", async () => {
    const { backend, store, dir, project } = await makeProject({ backend: { assistantUpdatesPollMs: 0 } });
    const home = store.insertProject({ id: "hidden-home", name: secret, path: join(dir, "hidden"), assistant: true, setupScript: "", createdAt: 0 });
    const hidden = store.insertThread({ ...row, projectId: home.id, id: "hidden", cwd: home.path, title: secret, assistant: true, privacy: "private" });
    store.appendEvent(hidden.id, { kind: "user", text: secret });
    const attentionRules = { [home.id]: defaultAttentionRules };
    await expect(backend.updateSettings({ attentionRules })).rejects.toThrow(/unavailable/);
    store.setSetting("attentionRules", attentionRules);
    expect(backend.getSettings().attentionRules).toEqual({});
    await expect(backend.notifyUser(hidden.id, { message: secret }, true)).rejects.toThrow();
    store.setSetting("assistantMemory:" + home.id, { revision: 1, items: [{ id: "saved", note: { category: "Projects", text: secret, projectId: null, threadId: null, when: "", why: "" } }] });
    expect(memoryContext(store, hidden, secret)).toBeUndefined();
    expect(() => backend.updateProject(home.id, { name: "edited" })).toThrow(/not found/);
    expect(store["db"].prepare("SELECT name FROM projects WHERE id = ?").get(home.id)?.name).toBe(secret);
    await expect(backend.askAssistant("voice")).rejects.toThrow(/set up/);
    // Before it exists, any spelling could be the one it's made with.
    for (const folder of [home.path, join(dir, "HIDDEN")]) await expect(backend.createAssistant({ folder })).rejects.toThrow(/unavailable/);
    expect(existsSync(home.path)).toBe(false);
    sh(dir, "init", "-q", home.path);
    const alias = join(dir, "alias");
    symlinkSync(home.path, alias, "dir");
    await expect(backend.addProject(alias)).rejects.toThrow(/unavailable/);
    for (const folder of [alias, join(alias, "new", "home"), ...(guardsTellCaseApart ? [] : [join(dir, "HIDDEN")])]) {
      await expect(backend.createAssistant({ folder })).rejects.toThrow(/unavailable/);
    }
    for (const privacy of ["private", "incognito", "unknown"]) {
      const input = { privacy, folder: join(dir, "unsupported") };
      await expect(backend.createAssistant(input)).rejects.toThrow(/unavailable/);
      // Only the user's own window starts a private thread (see api.ts).
      await expect(backend.createThread({ ...input, projectId: project.id, workspace: "local", prompt: secret } as never)).rejects.toThrow(/unavailable/);
      expect(existsSync(input.folder)).toBe(false);
    }
    const main = await backend.createAssistant({});
    expect(store.getAssistantThread()?.id).toBe(main.id);
    const worktrees = backend.getSettings().worktreesDir;
    store.setSetting("worktreesDir", join(alias, "worktrees"));
    await expect(backend.manageAssistant(main.id, "reset")).rejects.toThrow(/unavailable/);
    expect(store.getAssistantThread()?.id).toBe(main.id);
    store.setSetting("worktreesDir", worktrees);
    await expect(backend.createAssistant({ folder: join(dir, "other") })).rejects.toThrow(/already/);
    for (const id of [home.id, "stale", ""]) {
      await expect(backend.updateSettings({ assistantUpdates: { ...backend.getSettings().assistantUpdates, assistantId: id } })).rejects.toThrow(/assistant for GitHub updates/);
    }
    const role = backend.createTemplate({ kind: "role", name: "Review", text: "Review", projectId: project.id,
      workspace: null, permissionMode: null, model: null, effort: null });
    const tools = nimisMcp(backend, hidden.id);
    expect((await tools.call("current_thread", { roleProject: project.id })).isError).toBe(true);
    expect((await tools.call("create_thread", { project: project.id, roleId: role.id, prompt: secret, watch: [] })).isError).toBe(true);
    await expect(backend.createThread({ projectId: project.id, prompt: secret, workspace: "local", workerRole: role }, hidden.id)).rejects.toThrow(/unavailable/);
    for (const id of [hidden.id, home.id]) {
      store.setSetting("assistantUpdates", { ...backend.getSettings().assistantUpdates, assistantId: id, projects: { [id]: {} } });
      expect(backend.getSettings().assistantUpdates).toMatchObject({ assistantId: "", projects: {} });
      expect(Object.keys(backend.getSettings().assistantUpdates.projects)).not.toContain(id);
    }
    await backend.shutdown();

    const t = await makeBackend(dir, { backend: { assistantUpdatesPollMs: 0 } });
    expect(t.backend.assistantUpdater["host"].assistant()).toBeNull();
    expect(JSON.stringify(t.backend.getSettings())).not.toContain(home.id);
    const before = t.backend.getSettings().assistantUpdates;
    const saved = await t.backend.updateSettings({ assistantUpdates: { ...before, enabled: !before.enabled } });
    expect(saved.assistantUpdates).toMatchObject({ assistantId: "", enabled: !before.enabled });
    expect(t.backend.assistantUpdater["host"].assistant()).toBeNull();
    expect(t.backend.listThreads().map(thread => thread.id)).toEqual([main.id]);
    expect(await t.backend.askAssistant("hello")).toContain("hello");
    await waitFor(() => t.statusOf(main.id) === "idle", "voice complete");
    await t.backend.startNewSession(main.id);
    await waitFor(() => t.results(main.id).length >= 3 && t.statusOf(main.id) === "idle", "handoff complete");
    expect(t.runnerThreads.every(thread => thread.assistantId === main.projectId)).toBe(true);
    expect(JSON.stringify([t.backend.getEvents(main.id), t.runners.map(r => r["lastContext"]), t.store.continuity(main.id)])).not.toContain(secret);
    expect(t.store.listEvents(hidden.id)).toHaveLength(1);
    await t.backend.shutdown();
  });

  it("keeps secondary profiles separate from hidden homes and unavailable default voice", async () => {
    const { backend, store, dir, project } = await makeProject({ backend: { assistantUpdatesPollMs: 0 } });
    const path = join(dir, "private");
    mkdirSync(path);
    writeFileSync(join(path, "data"), "a".repeat(8000000));
    const alias = join(dir, "alias");
    symlinkSync(path, alias, "dir");
    store.insertProject({ id: "hidden", assistant: true, path, name: secret, setupScript: "", createdAt: 0 });
    store.insertThread({ ...row, id: "hidden-thread", projectId: "hidden", cwd: path, assistant: true, privacy: "private" });
    const first = await backend.createAssistant({});
    const profile = { name: "Research", instructions: "Summarize" };
    for (const folder of [alias, join(alias, "nested"), ...(guardsTellCaseApart ? [] : [join(dir, "PRIVATE")])]) {
      await expect(backend.createAssistant({ profile, folder })).rejects.toThrow(/unavailable/);
    }
    const second = await backend.createAssistant({ profile });
    for (const assistantId of ["hidden", "hidden-thread", "", "stale", project.id]) {
      expect(() => backend.getAssistantInstructions(assistantId)).toThrow(/unavailable/);
      expect(() => backend.getAssistantPresetUpdated(assistantId)).toThrow(/unavailable/);
      expect(() => backend.keepAssistantInstructions(assistantId, CODING_PRESET_VERSION)).toThrow(/unavailable/);
      expect(() => backend.getAssistantPreferences(assistantId)).toThrow(/unavailable/);
      expect(() => backend.getAssistantMemory(assistantId)).toThrow(/unavailable/);
      await expect(backend.createAssistant({ profile: { ...profile, assistantId } })).rejects.toThrow(/unavailable/);
    }
    expect(backend.getAssistantInstructions(second.projectId)).toBe(profile.instructions);
    const storage = () => backend.getStorage({ all: true }).buckets.find(b => b.id === "assistant")!;
    await waitFor(() => !storage().size.measuring, "ordinary storage");
    expect(storage().path).toBeNull();
    expect(storage().size.bytes).toBeLessThan(8000000);
    expect(JSON.stringify([backend.listProjects(), backend.listThreads(), backend.getStorage({ all: true })])).not.toContain(secret);
    store.deleteThread(first.id);
    await expect(backend.askAssistant("hello")).rejects.toThrow(/set up/);
    expect(store.listEvents(second.id)).toEqual([]);
    await backend.shutdown();
  });

  it("refuses to recreate an ordinary assistant through an alias of a private home", async () => {
    const { backend, store, dir } = await makeProject();
    const path = join(dir, "private");
    sh(dir, "init", "-q", path);
    store.insertProject({ id: "hidden", assistant: true, path, name: secret, setupScript: "", createdAt: 0 });
    store.insertThread({ ...row, projectId: "hidden", cwd: path, assistant: true, privacy: "private" });
    const alias = join(dir, "default");
    symlinkSync(path, alias, "dir");
    store.insertProject({ id: "main", defaultAssistant: true, path: alias, name: "Main", setupScript: "", createdAt: 1 });
    await expect(backend.createAssistant({})).rejects.toThrow(/unavailable/);
    expect(existsSync(join(path, "AGENTS.md"))).toBe(false);
  });

  it.each(["alias", "original", "case"])("keeps missing private registrations when ordinary worktrees are pruned (%s)", async spelling => {
    const { backend, store, repo, project, dir } = await makeProject();
    for (const privacy of ["private", "ordinary"] as const) {
      const path = join(backend.getSettings().worktreesDir, "repo", privacy);
      sh(repo, "worktree", "add", "-q", "-b", "test/" + privacy, path);
      let saved = path;
      if (privacy === "private" && spelling === "alias") {
        saved = join(dir, "alias");
        symlinkSync(path, saved, "dir");
      } else if (privacy === "private" && spelling === "case") saved = path.slice(0, -7) + "PRIVATE";
      store.insertThread({ ...row, id: privacy, privacy, projectId: project.id, workspace: "worktree", cwd: saved, worktreePath: saved });
      // While it exists, another spelling is another folder where case matters. Once it's gone, nobody can tell.
      if (privacy === "private" && !(spelling === "case" && guardsTellCaseApart)) {
        expect(await backend.listDiskWorktrees()).toEqual([]);
        await expect(backend.removeDiskWorktree(path)).rejects.toThrow();
      }
      rmSync(path, { recursive: true });
    }
    expect((await backend.listDiskWorktrees()).map(w => w.branch)).toEqual(["test/ordinary"]);
    expect(await backend.pruneMissingWorktrees()).toEqual({ pruned: 0 });
    await expect(backend.deleteThread("ordinary", true)).rejects.toThrow(/cleanup unavailable/);
    expect(sh(repo, "worktree", "list", "--porcelain")).toContain("refs/heads/test/private");
  });

  it.runIf(guardsTellCaseApart)("keeps a private folder apart from one whose name differs only in case", async () => {
    const { backend, store, repo, project } = await makeProject();
    const folder = join(backend.getSettings().worktreesDir, "repo");
    const path = join(folder, "work");
    const add = (name: string, branch: string) => sh(repo, "worktree", "add", "-q", "-b", "test/" + branch, join(folder, name));
    const hasOrphans = () => backend.getStorage({ all: true }).buckets.some(b => b.id === "orphans");
    add("work", "private");
    store.insertThread({ ...row, privacy: "private", projectId: project.id, workspace: "worktree", cwd: path, worktreePath: path });
    expect(hasOrphans()).toBe(false);
    add("WORK", "ordinary");
    expect(hasOrphans()).toBe(true);
    expect((await backend.listDiskWorktrees()).map(w => w.branch)).toEqual(["test/ordinary"]);
    await expect(backend.removeDiskWorktree(path)).rejects.toThrow();
    await backend.removeDiskWorktree(join(folder, "WORK"));
    expect(existsSync(path)).toBe(true);
    // A new folder may differ from it only in case, but not an alias of it.
    symlinkSync(path, join(folder, "Work"), "dir");
    await expect(backend.createAssistant({ folder: join(folder, "Work", "home") })).rejects.toThrow(/unavailable/);
    expect((await backend.createAssistant({ folder: join(folder, "WORk") })).cwd).toBe(join(folder, "WORk"));
    await backend.shutdown();
  });

  it.runIf(process.platform === "linux").each(["repo/WORK", "REPO/work", "repo/unrelated"])("keeps a private worktree on Linux when an ordinary thread's is a symlink to it (%s)", async name => {
    const { backend, store, repo, project } = await makeProject();
    const { worktreesDir } = backend.getSettings();
    const [path, alias] = [join(worktreesDir, "repo", "work"), join(worktreesDir, name)];
    sh(repo, "worktree", "add", "-q", "-b", "test/private", path);
    mkdirSync(dirname(alias), { recursive: true });
    symlinkSync(path, alias, "dir");
    store.insertThread({ ...row, id: "hidden", privacy: "private", projectId: project.id, workspace: "worktree", cwd: path, worktreePath: path });
    store.insertThread({ ...row, projectId: project.id, workspace: "worktree", cwd: alias, worktreePath: alias });
    await expect(backend.deleteThread(row.id, true)).rejects.toThrow(/in use/);
    expect(existsSync(join(path, "README.md"))).toBe(true);
  });

  it("cleans up after worktrees whose paths can't be followed, unless a private folder could be there", async () => {
    const { backend, store, repo, project } = await makeProject();
    const { worktreesDir } = backend.getSettings();
    const add = (name: string, thread: boolean) => {
      const path = join(worktreesDir, name, "work");
      sh(repo, "worktree", "add", "-q", "-b", "test/" + name, path);
      if (thread) store.insertThread({ ...row, id: name, title: name, projectId: project.id, workspace: "worktree", cwd: path, worktreePath: path });
      // Its folder is now a file, so looking inside fails with more than "not found".
      rmSync(dirname(path), { recursive: true });
      writeFileSync(dirname(path), "");
    };
    const branches = async () => (await backend.listDiskWorktrees()).map(w => w.branch).sort();
    add("first", true);
    add("loose", false);
    expect(await branches()).toEqual(["test/first", "test/loose"]);
    await backend.deleteThread("first", true);
    expect(store.getThread("first")).toBeUndefined();
    add("second", true);
    add("other", false);
    store.insertThread({ ...row, id: "hidden", privacy: "private", projectId: project.id, cwd: join(worktreesDir, "hidden") });
    const linux = process.platform === "linux";
    expect(await branches()).toEqual(linux ? ["test/second"] : ["test/other", "test/second"]);
    if (!linux) return;
    await expect(backend.deleteThread("second", true)).rejects.toThrow(/in use/);
    expect(await backend.pruneMissingWorktrees()).toMatchObject({ pruned: 0 });
    expect(sh(repo, "worktree", "list", "--porcelain")).toContain("refs/heads/test/other");
  });

  it("doesn't report checkouts inside a private folder as orphans", async () => {
    const { backend, store, repo, project } = await makeProject();
    const folder = join(backend.getSettings().worktreesDir, "repo");
    sh(repo, "worktree", "add", "-q", "-b", "test/inner", join(folder, "inner"));
    const hasOrphans = () => backend.getStorage({ all: true }).buckets.some(b => b.id === "orphans");
    expect(hasOrphans()).toBe(true);
    store.insertThread({ ...row, privacy: "private", projectId: project.id, cwd: guardsTellCaseApart ? folder : folder.slice(0, -4) + "REPO" });
    expect(hasOrphans()).toBe(false);
  });

  it("protects private worktrees from orphan cleanup and refuses removal of mixed projects", async () => {
    const { backend, store, repo, project, dir } = await makeProject();
    const path = join(backend.getSettings().worktreesDir, "repo", secret);
    sh(repo, "worktree", "add", "-q", "-b", "test/private", path);
    const alias = join(dir, "checkout");
    symlinkSync(path, alias, "dir");
    store.insertThread({ ...row, privacy: "private", projectId: project.id, workspace: "worktree", cwd: alias, worktreePath: alias });
    store.insertThread({ ...row, projectId: project.id, id: "visible" });
    await expect(backend.removeProject(project.id)).rejects.toThrow();
    expect(store.getThread("visible")).toBeDefined();
    expect(store.getThread(row.id)?.worktreePath).toBe(alias);
    expect(await backend.listDiskWorktrees()).toEqual([]);
    await expect(backend.removeDiskWorktree(path)).rejects.toThrow();
    expect(existsSync(path)).toBe(true);
    const outer = join(backend.getSettings().worktreesDir, "repo", "outer");
    sh(repo, "worktree", "add", "-q", "-b", "test/outer", outer);
    store.insertThread({ ...row, projectId: project.id, id: "outer", workspace: "worktree", cwd: outer, worktreePath: outer });
    mkdirSync(join(outer, "inner"));
    store.insertThread({ ...row, projectId: project.id, id: "inner", privacy: "private", cwd: join(outer, "inner") });
    await expect(backend.deleteThread("outer", true)).rejects.toThrow(/in use/);
    expect(existsSync(outer)).toBe(true);
    store.insertProject({ id: "home", name: secret, path: join(dir, "home"), assistant: true, setupScript: "", createdAt: 0 });
    store.insertThread({ ...row, id: "assistant", assistant: true, projectId: "home", privacy: "private" });
    expect(localEvent({ type: "project-collapse-changed", projectId: "home", collapsed: true }, store)).toBe(true);
  });

  it.each([true, false])("gives the window the private queue and blocks private MCP callers (assistant %s)", async assistant => {
    const { store, backend, project, dir } = await makeProject();
    const home = assistant ? store.insertProject({ id: "home", name: secret, path: join(dir, "home"), assistant, setupScript: "", createdAt: 0 }) : project;
    const t = store.insertThread({ ...row, id: "hidden", projectId: home.id, assistant, privacy: "private" });
    const ordinary = store.insertThread({ ...row, projectId: project.id });
    store.enqueue({ id: "draft", threadId: t.id, text: secret, fromUser: true, attachments: [], createdAt: 1 });
    store.setViewed(t.id, secret, "snapshot");
    store.setViewed(ordinary.id, "visible.ts", "snapshot");
    // This Mac's window reads and edits a private thread like any other; tools and paired devices can't.
    expect(backend.viewedPaths(t.id)).toEqual([secret]);
    expect(backend.viewedPaths(ordinary.id)).toEqual(["visible.ts"]);
    expect(backend.getQueue(t.id).items.map(m => m.text)).toEqual([secret]);
    for (const name of ["get_queue", "remove_queued"] as const) {
      const result = await nimisMcp(backend, ordinary.id).call(name, { threadId: t.id, messageId: "draft", revision: "x" });
      expect(result).toMatchObject({ isError: true, content: [{ text: name === "get_queue" ? THREAD_UNAVAILABLE : "Thread unavailable." }] });
      // The reason reads the same as for no thread at all.
      if (name === "get_queue") expect(await nimisMcp(backend, ordinary.id).call(name, { threadId: "missing" })).toEqual(result);
    }
    expect(store.getQueued("draft")?.text).toBe(secret);
    backend.removeQueuedMessage("draft");
    expect(store.getQueued("draft")).toBeUndefined();
    for (const caller of [ordinary, t]) {
      const tools = nimisMcp(backend, caller.id);
      const list = tools.server().tools.find(x => x.name === "list_projects")!;
      for (const result of [await tools.call("list_projects", {}), await list.run({})]) {
        expect(!!result.isError).toBe(caller === t);
        expect(JSON.stringify(result)).not.toContain(secret);
        if (caller === ordinary) expect(JSON.stringify(result)).toContain(project.id);
      }
    }
  });

  it.each([true, false])("keeps both MCP dispatch paths and desktop reads and controls outside the private conversation (assistant %s)", async assistant => {
    const { store, backend, project } = await makeProject();
    const self = store.insertThread({ ...row, projectId: project.id, assistant });
    const t = store.insertThread({ ...self, assistant: false, id: "hidden", title: secret, privacy: "private" });
    const event = store.appendEvent(t.id, { kind: "user", text: secret });
    expect(localEvent({ type: "thread-event", event }, store)).toBe(true);
    const tools = nimisMcp(backend, self.id);
    const create = tools.server().tools.find(x => x.name === "create_thread")!;
    for (const privacy of ["private", "incognito", "unknown", null]) {
      const args = { privacy, prompt: secret, project: project.id, watch: [], workspace: "local" };
      expect((await tools.call("create_thread", args)).isError).toBe(true);
      expect((await create.run(args)).isError).toBe(true);
      expect(store.listThreads().map(thread => thread.id)).toEqual([self.id]);
    }
    const listed = await tools.call("list_threads", {});
    expect(listed.isError).toBeFalsy();
    expect(JSON.stringify(listed)).toContain(self.id);
    expect(JSON.stringify(listed)).not.toContain(secret);
    for (const name of ["get_thread", "get_events", "send_message", "watch_thread"] as const) {
      const args = { threadId: t.id, text: "hello", events: ["finished"] };
      for (const result of [await tools.call(name, args), await tools.server().tools.find(x => x.name === name)!.run(args)]) {
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain(secret);
      }
    }
    const hidden = nimisMcp(backend, t.id);
    const input = { threadId: self.id, text: secret };
    expect((await hidden.call("send_message", input)).isError).toBe(true);
    expect((await hidden.server().tools.find(x => x.name === "send_message")!.run(input)).isError).toBe(true);
    expect(backend.getEvents(self.id)).toEqual([]);
    expect(store.watchersOf(t.id)).toEqual([]);
    for (const control of [true, false]) {
      const peer = new PairedThreads(backend, store, control);
      await expect(peer.handle({ kind: "send", id: t.id, operation: randomUUID(), revision: "", text: "hello" }, () => {})).rejects.toThrow(control ? /unavailable/ : /view only/i);
      expect(store.listQueue(t.id)).toEqual([]);
      expect(store.listEvents(t.id)).toEqual([event]);
      expect(peer.directory().threads.map(t => t.id)).toEqual([self.id]);
      expect(await peer.handle({ kind: "read", id: t.id, after: 0 }, () => {})).toEqual({ missingThread: true });
      await expect(peer.handle({ kind: "changes", id: t.id }, () => {})).rejects.toThrow(/unavailable/);
    }
  });
});

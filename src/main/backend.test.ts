import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Thread } from "@shared/types";
import { commit, makeBackend, makeRepo, sh, tempDir, waitFor } from "../test/helpers";
import { Backend } from "./backend";
import { MIGRATIONS, Store } from "./db";

describe("worktree threads", () => {
  it("won't run a worktree thread whose worktree was never created", async () => {
    const dir = tempDir();
    // A repository with no commits has no base to branch from, so creating the worktree fails.
    const repo = join(dir, "empty");
    sh(dir, "init", "-q", "-b", "main", repo);
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });

    await waitFor(() => t.statusOf(thread.id) === "error", "the worktree to fail");
    expect(() => t.backend.sendMessage(thread.id, "try again")).toThrow(/never created/);
    expect(t.runnersCreated()).toBe(0);
  });

  it("deleting a thread during its setup script stops the script and removes the worktree", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    t.backend.updateProject(project.id, { setupScript: "echo starting; sleep 30" });
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "setting-up", "setup to start");
    const { worktreePath, branch } = t.thread(thread.id)!;

    const result = await t.backend.deleteThread(thread.id, true);

    expect(result.keptBranch).toBeNull();
    expect(t.thread(thread.id)).toBeUndefined();
    expect(existsSync(worktreePath!)).toBe(false);
    expect(sh(repo, "branch", "--list", branch!)).toBe("");
    // Nothing more arrives for the deleted thread, and no session was ever started.
    const eventsAfter = t.events.length;
    await new Promise((r) => setTimeout(r, 200));
    expect(t.events.length).toBe(eventsAfter);
    expect(t.runnersCreated()).toBe(0);
  });

  it("deleting a thread keeps a branch that has commits of its own and says so", async () => {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    const thread = await t.backend.createThread({ projectId: project.id, prompt: "hello", workspace: "worktree" });
    await waitFor(() => t.statusOf(thread.id) === "idle", "the first turn");
    const { worktreePath, branch } = t.thread(thread.id)!;
    commit(worktreePath!, "work.txt", "work\n");

    const result = await t.backend.deleteThread(thread.id, true);

    expect(result.keptBranch).toBe(branch);
    expect(existsSync(worktreePath!)).toBe(false);
    expect(sh(repo, "branch", "--list", branch!)).toContain(branch!);
  });
});

describe("turns", () => {
  async function localThread(prompt = "hello") {
    const dir = tempDir();
    const repo = makeRepo(join(dir, "repo"));
    const t = await makeBackend(dir);
    const project = await t.backend.addProject(repo);
    const created = await t.backend.createThread({ projectId: project.id, prompt, workspace: "local" });
    return { ...t, created };
  }

  it("a Stop while idle doesn't make the next failed turn look stopped", async () => {
    const t = await localThread();
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the first turn");
    await t.backend.interruptThread(t.created.id);
    t.backend.sendMessage(t.created.id, "please fail");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    expect(t.backend.getEvents(t.created.id).some((e) => e.event.kind === "interrupted")).toBe(false);
  });

  it("a Stop during a turn leaves the thread ready and records the stop", async () => {
    const t = await localThread("slow please");
    await waitFor(() => t.statusOf(t.created.id) === "running", "the turn to start");
    await t.backend.interruptThread(t.created.id);
    await waitFor(() => t.backend.getEvents(t.created.id).some((e) => e.event.kind === "sdk" && (e.event.message as { type: string }).type === "result"), "the result");
    expect(t.statusOf(t.created.id)).toBe("idle");
    expect(t.backend.getEvents(t.created.id).some((e) => e.event.kind === "interrupted")).toBe(true);
  });

  it("a follow-up queued during a turn keeps the thread busy until it's answered", async () => {
    const t = await localThread("slow one");
    t.backend.sendMessage(t.created.id, "two");
    await waitFor(() => t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "sdk" && (e.event.message as { type: string }).type === "result").length === 2, "both results");
    const statuses = t.events.flatMap((e) => (e.type === "thread-updated" && e.thread.id === t.created.id ? [e.thread.status] : []));
    // Once the first turn starts, the thread only goes idle once, after the second answer.
    const afterStart = statuses.slice(statuses.indexOf("running"));
    expect(afterStart.filter((s) => s === "idle")).toHaveLength(1);
    expect(afterStart.at(-1)).toBe("idle");
  });

  it("a turn that ends on an API error marks the thread as failed", async () => {
    const t = await localThread("apierror");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the failed turn");
    expect(t.thread(t.created.id)!.error).toMatch(/529/);
  });

  it("denying a tool call with a reason records the denial", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, false, "use rg instead");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    const denials = t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "denied");
    expect(denials.map((e) => e.event)).toEqual([{ kind: "denied", toolUseId: request.toolUseId }]);
  });

  it("an approval answered twice only counts once", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    const [request] = t.backend.pendingApprovals();
    t.backend.resolveApproval(request.id, false);
    t.backend.resolveApproval(request.id, true);
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the turn to finish");
    expect(t.backend.getEvents(t.created.id).filter((e) => e.event.kind === "denied")).toHaveLength(1);
  });

  it("a session that crashes puts the thread in error, and the next message starts a new session", async () => {
    const t = await localThread("crash");
    await waitFor(() => t.statusOf(t.created.id) === "error", "the crash");
    t.backend.sendMessage(t.created.id, "hello again");
    await waitFor(() => t.statusOf(t.created.id) === "idle", "the next turn");
    expect(t.runnersCreated()).toBe(2);
  });

  it("deleting a thread mid-turn ends its session and resolves its pending approval", async () => {
    const t = await localThread("use a tool");
    await waitFor(() => t.backend.pendingApprovals().length === 1, "the approval request");
    await t.backend.deleteThread(t.created.id, false);
    expect(t.backend.pendingApprovals()).toHaveLength(0);
    expect(t.thread(t.created.id)).toBeUndefined();
  });
});

describe("restarts", () => {
  it("resets threads that were mid-flight when nimis quit", () => {
    const dir = tempDir();
    const store = new Store(join(dir, "nimis.db"));
    store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
    const base: Omit<Thread, "id" | "status"> = {
      projectId: "p",
      title: "t",
      workspace: "local",
      cwd: dir,
      worktreePath: null,
      branch: null,
      sessionId: "s",
      model: null,
      permissionMode: "default",
      costUsd: 0,
      error: null,
      createdAt: 0,
      updatedAt: 0,
    };
    for (const status of ["running", "awaiting-approval", "creating", "setting-up", "idle", "error"] as const) {
      store.insertThread({ ...base, id: status, status });
    }

    const backend = new Backend(store, () => {});
    const status = (id: string) => backend.listThreads().find((t) => t.id === id)!.status;

    expect(status("running")).toBe("idle");
    expect(status("awaiting-approval")).toBe("idle");
    expect(status("creating")).toBe("error");
    expect(status("setting-up")).toBe("error");
    expect(status("idle")).toBe("idle");
    expect(status("error")).toBe("error");
    // The session id survives, so the next message resumes the same session.
    expect(backend.listThreads().find((t) => t.id === "running")!.sessionId).toBe("s");
  });

  it("migrates a version 1 database, marking the threads that have a worktree", () => {
    const dir = tempDir();
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    old.exec(MIGRATIONS[0]);
    old.exec("PRAGMA user_version = 1");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/tmp', 0)");
    const insert = old.prepare(
      "INSERT INTO threads (id, project_id, title, status, cwd, worktree_path, permission_mode, created_at, updated_at) VALUES (?, 'p', 't', 'idle', ?, ?, 'default', 0, 0)",
    );
    insert.run("with-worktree", "/tmp/wt", "/tmp/wt");
    insert.run("local", "/tmp", null);
    old.close();

    const store = new Store(file);

    expect(store.getThread("with-worktree")!.workspace).toBe("worktree");
    expect(store.getThread("local")!.workspace).toBe("local");
    // Opening it again doesn't run anything twice.
    expect(new Store(file).listThreads()).toHaveLength(2);
  });
});

describe("settings", () => {
  it("rejects a branch prefix git can't use", async () => {
    const t = await makeBackend(tempDir());
    await expect(t.backend.updateSettings({ branchPrefix: "bad prefix/" })).rejects.toThrow(/branch name/);
    expect(t.backend.getSettings().branchPrefix).toBe("test/");
  });
});

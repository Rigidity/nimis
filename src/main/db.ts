import { DatabaseSync } from "node:sqlite";
import type { EffortLevel, PermissionMode, Project, Settings, StoredEvent, Thread, ThreadEvent, ThreadStatus, Workspace } from "@shared/types";

/** Schema migrations, in order. Append new ones; never edit one that has shipped. */
export const MIGRATIONS = [
  `CREATE TABLE projects (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     path TEXT NOT NULL UNIQUE,
     setup_script TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL
   );
   CREATE TABLE threads (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     title TEXT NOT NULL,
     status TEXT NOT NULL,
     cwd TEXT NOT NULL,
     worktree_path TEXT,
     branch TEXT,
     session_id TEXT,
     model TEXT,
     permission_mode TEXT NOT NULL,
     cost_usd REAL NOT NULL DEFAULT 0,
     error TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX threads_project ON threads(project_id, updated_at DESC);
   CREATE TABLE events (
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     at INTEGER NOT NULL,
     json TEXT NOT NULL,
     PRIMARY KEY (thread_id, seq)
   );
   CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);`,
  // Record which workspace the user chose, so a thread whose worktree failed isn't run in the project root.
  `ALTER TABLE threads ADD COLUMN workspace TEXT NOT NULL DEFAULT 'local';
   UPDATE threads SET workspace = 'worktree' WHERE worktree_path IS NOT NULL;`,
  // Per-thread reasoning effort. Existing threads get Medium, the new default.
  `ALTER TABLE threads ADD COLUMN effort TEXT NOT NULL DEFAULT 'medium';`,
];

type Row = Record<string, unknown>;

function toProject(r: Row): Project {
  return {
    id: r.id as string,
    name: r.name as string,
    path: r.path as string,
    setupScript: r.setup_script as string,
    createdAt: r.created_at as number,
  };
}

function toThread(r: Row): Thread {
  return {
    id: r.id as string,
    projectId: r.project_id as string,
    title: r.title as string,
    status: r.status as ThreadStatus,
    workspace: r.workspace as Workspace,
    cwd: r.cwd as string,
    worktreePath: (r.worktree_path as string | null) ?? null,
    branch: (r.branch as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null,
    model: (r.model as string | null) ?? null,
    permissionMode: r.permission_mode as PermissionMode,
    effort: r.effort as EffortLevel,
    costUsd: r.cost_usd as number,
    error: (r.error as string | null) ?? null,
    createdAt: r.created_at as number,
    updatedAt: r.updated_at as number,
  };
}

const THREAD_COLUMNS: Record<keyof Omit<Thread, "id" | "projectId" | "workspace" | "createdAt">, string> = {
  title: "title",
  status: "status",
  cwd: "cwd",
  worktreePath: "worktree_path",
  branch: "branch",
  sessionId: "session_id",
  model: "model",
  permissionMode: "permission_mode",
  effort: "effort",
  costUsd: "cost_usd",
  error: "error",
  updatedAt: "updated_at",
};

export class Store {
  private db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    const version = (this.db.prepare("PRAGMA user_version").get() as Row).user_version as number;
    for (let i = version; i < MIGRATIONS.length; i++) {
      this.db.exec("BEGIN");
      this.db.exec(MIGRATIONS[i]);
      this.db.exec(`PRAGMA user_version = ${i + 1}`);
      this.db.exec("COMMIT");
    }
  }

  // Projects

  listProjects(): Project[] {
    return this.db.prepare("SELECT * FROM projects ORDER BY name COLLATE NOCASE").all().map((r) => toProject(r as Row));
  }

  getProject(id: string): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id);
    return r ? toProject(r as Row) : undefined;
  }

  findProjectByPath(path: string): Project | undefined {
    const r = this.db.prepare("SELECT * FROM projects WHERE path = ?").get(path);
    return r ? toProject(r as Row) : undefined;
  }

  insertProject(p: Project): void {
    this.db
      .prepare("INSERT INTO projects (id, name, path, setup_script, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(p.id, p.name, p.path, p.setupScript, p.createdAt);
  }

  updateProject(id: string, patch: Partial<Pick<Project, "name" | "setupScript">>): void {
    if (patch.name !== undefined) this.db.prepare("UPDATE projects SET name = ? WHERE id = ?").run(patch.name, id);
    if (patch.setupScript !== undefined)
      this.db.prepare("UPDATE projects SET setup_script = ? WHERE id = ?").run(patch.setupScript, id);
  }

  deleteProject(id: string): void {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  // Threads

  listThreads(projectId?: string): Thread[] {
    const rows = projectId
      ? this.db.prepare("SELECT * FROM threads WHERE project_id = ? ORDER BY updated_at DESC").all(projectId)
      : this.db.prepare("SELECT * FROM threads ORDER BY updated_at DESC").all();
    return rows.map((r) => toThread(r as Row));
  }

  getThread(id: string): Thread | undefined {
    const r = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id);
    return r ? toThread(r as Row) : undefined;
  }

  insertThread(t: Thread): void {
    this.db
      .prepare(
        `INSERT INTO threads (id, project_id, title, status, workspace, cwd, worktree_path, branch, session_id, model,
           permission_mode, effort, cost_usd, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id, t.projectId, t.title, t.status, t.workspace, t.cwd, t.worktreePath, t.branch, t.sessionId, t.model,
        t.permissionMode, t.effort, t.costUsd, t.error, t.createdAt, t.updatedAt,
      );
  }

  /** Returns the updated thread, or undefined if it no longer exists. */
  updateThread(id: string, patch: Partial<Thread>): Thread | undefined {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const full = { ...patch, updatedAt: patch.updatedAt ?? Date.now() };
    for (const [key, column] of Object.entries(THREAD_COLUMNS)) {
      if (key in full) {
        sets.push(`${column} = ?`);
        values.push((full as Record<string, string | number | null>)[key] ?? null);
      }
    }
    this.db.prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.getThread(id);
  }

  deleteThread(id: string): void {
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
  }

  // Events

  appendEvent(threadId: string, event: ThreadEvent): StoredEvent {
    const at = Date.now();
    const next = this.db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE thread_id = ?").get(threadId) as Row;
    const seq = next.seq as number;
    this.db.prepare("INSERT INTO events (thread_id, seq, at, json) VALUES (?, ?, ?, ?)").run(threadId, seq, at, JSON.stringify(event));
    return { threadId, seq, at, event };
  }

  listEvents(threadId: string): StoredEvent[] {
    return this.db
      .prepare("SELECT seq, at, json FROM events WHERE thread_id = ? ORDER BY seq")
      .all(threadId)
      .map((r) => {
        const row = r as Row;
        return { threadId, seq: row.seq as number, at: row.at as number, event: JSON.parse(row.json as string) };
      });
  }

  // Settings

  getSettings(defaults: Settings): Settings {
    const out = { ...defaults } as Record<string, unknown>;
    for (const r of this.db.prepare("SELECT key, value FROM settings").all()) {
      const row = r as Row;
      if ((row.key as string) in out) out[row.key as string] = JSON.parse(row.value as string);
    }
    return out as unknown as Settings;
  }

  setSetting(key: string, value: unknown): void {
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  }
}

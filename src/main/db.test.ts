import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ThreadEvent } from "@shared/types";
import { MIGRATIONS, Store } from "./db";

describe("Store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("commits without waiting on an fsync each time", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    // The connection's own settings: synchronous is per connection, not stored in the file.
    const db = (new Store(join(dir, "nimis.db")) as unknown as { db: DatabaseSync }).db;
    expect(db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    // 1 is NORMAL: with WAL, a sync only at checkpoints. FULL (2) blocked the main thread on every write.
    expect(db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
  });

  it("adds threads' parents to an existing database, and forgets a parent when it's deleted", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    const before = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN parent_id"));
    for (const m of MIGRATIONS.slice(0, before)) old.exec(m);
    old.exec(`PRAGMA user_version = ${before}`);
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();

    const store = new Store(file);
    expect(store.getThread("t")!.parentId).toBeNull();
    const child = store.insertThread({ ...store.getThread("t")!, id: "c", parentId: "t" });
    expect(child.parentId).toBe("t");
    expect(store.childThreadIds("t")).toEqual(["c"]);
    store.deleteThread("t");
    expect(store.getThread("c")!.parentId).toBeNull();
  });

  describe("usage history", () => {
    function makeStore(migrations?: readonly string[]) {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      return { file, store: new Store(file, migrations) };
    }
    function addThread(store: Store, id: string, title: string) {
      if (!store.getProject("p1")) store.insertProject({ id: "p1", name: "Project", path: "/tmp/p1", setupScript: "", createdAt: 1 });
      store.insertThread({
        id, projectId: "p1", title, titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
        branch: null, sessionId: null, model: null, permissionMode: "default", effort: "medium", costUsd: 0, error: null, createdAt: 1, updatedAt: 1,
      });
    }
    const result = (message: Record<string, unknown>): ThreadEvent => ({ kind: "sdk", message: { type: "result", subtype: "success", is_error: false, ...message } });
    const usage = (shares?: Record<string, number>): ThreadEvent => ({ kind: "usage", usage: { windows: [], at: 1 }, ...(shares ? { shares } : {}) });

    it("fills in the turns stored before it existed, from their results and usage events", () => {
      // Everything before the usage history's migration, wherever later ones put it.
      const { file, store: before } = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE turn_usage"))));
      // On a plan with a recent CLI, which reports each turn's own cost.
      addThread(before, "plan", "On a plan");
      before.appendEvent("plan", { kind: "user", text: "hi" });
      before.appendEvent("plan", usage({ five_hour: 0.02 }));
      before.appendEvent("plan", result({ total_cost_usd: 0.5, model_usage_since_last_result: { a: { costUSD: 0.2 }, b: { costUSD: 0.3 } } }));
      // A stopped turn, and a usage event from the version that left out empty shares.
      before.appendEvent("plan", usage());
      before.appendEvent("plan", { kind: "interrupted" });
      before.appendEvent("plan", result({ total_cost_usd: 0.8, model_usage_since_last_result: { a: { costUSD: 0.3 } } }));
      // A new session that hasn't reported usage yet: no shares of its own, nor the turn's before it.
      // Its turn-cost report is missing a model's cost, so the cost is the rise in the running total.
      before.appendEvent("plan", { kind: "user", text: "next" });
      before.appendEvent("plan", result({ total_cost_usd: 1.2, model_usage_since_last_result: { a: { costUSD: 0.1 }, b: {} } }));
      // On an API key with an older CLI: only the session's running total, which a crash starts again.
      addThread(before, "key", "On a key");
      before.appendEvent("key", result({ total_cost_usd: 1 }));
      before.appendEvent("key", { kind: "user", text: "more" });
      before.appendEvent("key", result({ total_cost_usd: 1.5 }));
      before.appendEvent("key", result({ total_cost_usd: 0.2 }));
      before.appendEvent("key", result({ total_cost_usd: 0.5 }));
      const after = new Store(file);
      const turns = after.listTurnUsage(0);
      expect(turns.map(({ threadId, shares, threadTitle, projectName }) => ({ threadId, shares, threadTitle, projectName }))).toEqual([
        { threadId: "plan", shares: { five_hour: 0.02 }, threadTitle: "On a plan", projectName: "Project" },
        { threadId: "plan", shares: {}, threadTitle: "On a plan", projectName: "Project" },
        { threadId: "plan", shares: null, threadTitle: "On a plan", projectName: "Project" },
        { threadId: "key", shares: null, threadTitle: "On a key", projectName: "Project" },
        { threadId: "key", shares: null, threadTitle: "On a key", projectName: "Project" },
        { threadId: "key", shares: null, threadTitle: "On a key", projectName: "Project" },
      ]);
      expect(turns.map((u) => u.costUsd)).toEqual([0.5, 0.3, expect.closeTo(0.4), 1, 0.5, expect.closeTo(0.3)]);
    });

    it("keeps a turn after its thread and project are gone, under the thread's final title", () => {
      const { store } = makeStore();
      addThread(store, "t1", "Old title");
      addThread(store, "t2", "Other");
      store.insertTurnUsage({ threadId: "t1", projectId: "p1", threadTitle: "Old title", at: 5, costUsd: 0.1, shares: { seven_day: 0.01 } });
      store.insertTurnUsage({ threadId: "t2", projectId: "p1", threadTitle: "Other", at: 6, costUsd: 0.2, shares: null });
      // Renamed after its last turn, as naming does once a turn ends.
      store.updateThread("t1", { title: "New title" });
      store.updateThread("t2", { title: "Other, renamed" });
      expect(store.listTurnUsage(0)).toMatchObject([{ threadTitle: "New title", threadExists: true }, { threadTitle: "Other, renamed" }]);
      expect(store.listTurnUsage(6).map((u) => u.threadId)).toEqual(["t2"]);
      store.deleteThread("t1");
      // Its project's removal deletes t2 along with it.
      store.deleteProject("p1");
      expect(store.listTurnUsage(0)).toEqual([
        { threadId: "t1", projectId: "p1", threadTitle: "New title", threadExists: false, projectName: null, at: 5, costUsd: 0.1, shares: { seven_day: 0.01 } },
        { threadId: "t2", projectId: "p1", threadTitle: "Other, renamed", threadExists: false, projectName: null, at: 6, costUsd: 0.2, shares: null },
      ]);
    });
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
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
});

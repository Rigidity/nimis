import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "./db";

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
});

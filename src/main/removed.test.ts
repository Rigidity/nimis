// What an update says about a feature it removed, and to whom.
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeBackend, tempDir } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";

/** A database from just before the migration that contains `sql`, filled by `fill`, then opened by today's Nimis. */
async function upgraded(sql: string, fill: (db: Store["db"]) => void) {
  const dir = tempDir();
  const old = new Store(join(dir, "nimis.db"), MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes(sql))));
  fill(old["db"]);
  old["db"].close();
  return makeBackend(dir);
}

const project = (db: Store["db"], id: string, beads: string, position: number) =>
  db.prepare("INSERT INTO projects (id, name, path, created_at, beads, position) VALUES (?, ?, ?, 1, ?, ?)").run(id, id, `/tmp/${id}`, beads, position);

it("tells whoever had Beads on that it's gone, once, and keeps their links", async () => {
  const t = await upgraded("'removed:beads'", (db) => {
    project(db, "second", "read", 2);
    project(db, "first", "write", 1);
    project(db, "without", "off", 3);
    const thread = db.prepare(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, bead_id)
      VALUES (?, ?, 't', 'idle', '/tmp', 'auto', 1, 1, ?)`);
    thread.run("linked", "first", "first-1");
    thread.run("unlinked", "first", null);
    thread.run("off", "without", "without-1");
    thread.run("private", "first", "first-2");
    db.exec("UPDATE threads SET title = id, updated_at = (id = 'linked')");
    db.exec("UPDATE threads SET privacy = 'private' WHERE id = 'private'");
  });
  expect(t.backend.removedFeatures()).toEqual([{ feature: "beads", projects: ["first", "second"],
    links: [{ thread: "linked", task: "first-1" }, { thread: "off", task: "without-1" }] }]);
  expect(t.store["db"].prepare("SELECT bead_id FROM threads WHERE id = 'linked'").get()).toEqual({ bead_id: "first-1" });
  t.backend.dismissRemovedFeatures(["beads"]);
  expect(t.backend.removedFeatures()).toEqual([]);
  t.backend.shutdown();
});

it("says nothing about Beads to anyone who never turned it on", async () => {
  const t = await upgraded("'removed:beads'", (db) => project(db, "demo", "off", 1));
  expect(t.backend.removedFeatures()).toEqual([]);
  t.backend.shutdown();
});

it("tells someone who turned Beads off but still had a thread linked to a task", async () => {
  const t = await upgraded("'removed:beads'", (db) => {
    project(db, "demo", "off", 1);
    db.exec(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at, bead_id)
      VALUES ('t', 'demo', 'Login', 'idle', '/tmp', 'auto', 1, 1, 'demo-1')`);
  });
  expect(t.backend.removedFeatures()).toEqual([{ feature: "beads", projects: [], links: [{ thread: "Login", task: "demo-1" }] }]);
  t.backend.shutdown();
});

it("deletes nothing but notices", async () => {
  const t = await makeBackend(tempDir());
  t.store.setSetting("branchPrefix", "mine/");
  t.backend.dismissRemovedFeatures(["branchPrefix", "", "beads"]);
  expect(t.backend.getSettings().branchPrefix).toBe("mine/");
  t.backend.shutdown();
});

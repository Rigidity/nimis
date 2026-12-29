import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { withSenderNote } from "@shared/threadRefs";
import type { ThreadEvent } from "@shared/types";
import { insertLegacyEvent } from "../test/legacyEvents";
import { APPLIED_MIGRATIONS_KEY, migrationHash, MIGRATIONS, Store } from "./db";
import type { LinkRecord } from "./links";
import { DEFAULT_SETTINGS } from "./backend";

// Seed the shipped schema without relying on the current scheduler's write format.
function insertLegacySchedule(store: Store, id: "timed" | "delegated" | "follow-up") {
  const idle = id === "follow-up";
  store["db"].prepare(`INSERT INTO schedules (id, project_id, thread_id, name, prompt, run_at, workspace, model, permission_mode,
    effort, paused, next_run_at, delegated_next_run_at, idle_check_at, briefing, created_at, updated_at)
    VALUES (?, 'repo', ?, 'Check', 'Check progress', ?, 'local', 'sonnet', ?, 'medium', 0, ?, ?, ?, 0, 1, 1)`)
    .run(id, idle ? "worker" : null, idle ? null : 60_000, idle ? "plan" : "auto",
      id === "timed" ? 60_000 : null, id === "delegated" ? 60_000 : null, idle ? 60_000 : null);
}

describe("Store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it.each([["reject", "assistant", "approve"], ["ask", "never", "never"], ["approve", "ask", "ask"]])(
    "preserves safety %s and migrates relaunch %s", (safety, policy, nextPolicy) => {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("relaunchPolicy"))));
      old.setSetting("bypassAsks", safety);
      old.setSetting("relaunchPolicy", policy);
      old["db"].close();
      const store = new Store(file);
      expect(store.getValue("bypassAsks")).toBe(safety);
      expect(store.getValue("relaunchPolicy")).toBe(nextPolicy);
      store["db"].close();
    });

  describe("with fewer settings", () => {
    const before = MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("cleanUpAfterHours")));
    /** A database from before the migration with these settings saved, then upgraded. */
    function upgrade(saved: Record<string, unknown>, migrations = MIGRATIONS) {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      const old = new Store(file, before);
      for (const [key, value] of Object.entries(saved)) old.setSetting(key, value);
      old["db"].close();
      const store = new Store(file, migrations);
      const settings = store.getSettings(DEFAULT_SETTINGS);
      const updates = store.getValue<{ assistantId?: string; projects: Record<string, object> }>("assistantUpdates");
      const rows = store["db"].prepare("SELECT key FROM settings").all().map(row => String(row.key));
      store["db"].close();
      return { settings, updates, rows };
    }
    /** What the GitHub choices became, before a later migration took them out. */
    const updates = (saved: object) => upgrade({ assistantUpdates: saved }, MIGRATIONS.slice(0, before.length + 1)).updates!;
    const legacy = { enabled: true, intervalMinutes: 15, quietHours: "hold", ci: true, issues: true, assigned: true, reviewRequests: true, newPrs: true, prCommits: "reviewing" };

    it("leaves defaults as defaults", () => {
      const { settings, rows } = upgrade({});
      expect(settings).toEqual(DEFAULT_SETTINGS);
      expect(rows).toEqual([APPLIED_MIGRATIONS_KEY]);
    });

    it("gives each watched project what it took from the app-wide GitHub choices", () => {
      const inherited = { enabled: true, ci: true, issues: true, assigned: false, reviewRequests: true, newPrs: false, prCommits: "off" };
      expect(updates({
        ...legacy, assistantId: "home", assigned: false, newPrs: false, prCommits: "off",
        projects: { inherits: {}, own: { enabled: false, ci: false, assigned: true, prCommits: "all" } },
      })).toEqual({
        assistantId: "home", intervalMinutes: 15,
        projects: { inherits: inherited, own: { ...inherited, enabled: false, ci: false, assigned: true, prCommits: "all" } },
      });
    });

    it("keeps paused legacy watches off, and a hidden destination hidden", () => {
      const paused = updates({ ...legacy, enabled: false, assistantId: "", projects: { a: {}, b: { enabled: true } } });
      expect(paused.assistantId).toBe("");
      expect(paused.projects).toMatchObject({ a: { enabled: false }, b: { enabled: true } });
      expect(updates({ ...legacy, projects: {} })).toEqual({ intervalMinutes: 15, projects: {} });
    });

    it.each([
      ["off", false, "off"],
      ["new", true, "off"],
      ["reviewing", true, "reviewing"],
      ["all", true, "all"],
    ])("splits the older %s choice for PRs at either scope", (prs, newPrs, prCommits) => {
      const { newPrs: _new, prCommits: _commits, ...older } = legacy;
      const projects = (saved: object) => updates(saved).projects;
      expect(projects({ ...older, prs, projects: { a: {} } }).a).toMatchObject({ newPrs, prCommits });
      expect(projects({ ...older, prs: prs === "all" ? "off" : "all", projects: { a: { prs } } }).a).toMatchObject({ newPrs, prCommits });
    });

    it.each([
      [{ cleanUpSettled: false }, null],
      [{ cleanUpSettled: false, cleanUpSettledAfterHours: 24 }, null],
      [{ cleanUpSettled: true, cleanUpSettledAfterHours: 24 }, 24],
      [{ cleanUpSettledAfterHours: 5 }, 5],
      [{ cleanUpSettled: true }, 72],
    ])("combines cleanup %o into %s, keeping what an older Nimis reads", (saved, hours) => {
      const { settings, rows } = upgrade(saved);
      expect(settings.cleanUpAfterHours).toBe(hours);
      expect(rows).toEqual(expect.arrayContaining(Object.keys(saved)));
    });

    it.each([
      [{ alertBounce: true }, true],
      [{ alertBounce: true, alertNotify: false }, true],
      [{ alertBounce: false, alertNotify: true }, true],
      [{ alertBounce: false, alertNotify: false }, false],
    ])("combines desktop alerts %o into %s", (saved, on) => {
      expect(upgrade(saved).settings.alertNotify).toBe(on);
    });

    it("keeps each assistant's routine choice from Normal, and leaves the settings that are fixed now for an older Nimis", () => {
      const rules = (routine: string) => ({ normal: { routine, decision: "silent" }, focus: { routine: "immediate", decision: "inbox" } });
      const { settings, rows } = upgrade({
        attentionRules: { a: rules("immediate"), b: rules("digest"), c: rules("inbox"), d: rules("silent") },
        titleMaxWords: 9, resizeImages: false, modelHeadlines: false,
      });
      expect(settings.routineUpdates).toEqual({ a: "alert", b: "highlight", c: "highlight", d: "silent" });
      expect(rows.sort()).toEqual([APPLIED_MIGRATIONS_KEY, "routineUpdates", "attentionRules", "titleMaxWords", "resizeImages", "modelHeadlines"].sort());
      expect(Object.keys(settings).sort()).toEqual(Object.keys(DEFAULT_SETTINGS).sort());
    });
  });

  it.each(["default", "acceptEdits"])("upgrades %s once, including saved delegation limits", mode => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("askNimisTools"))));
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    old.setSetting("defaultPermissionMode", mode);
    old.setSetting("askNimisTools", false);
    old.setSetting("pairedDesktops.v1", { jobs: [{ owner: "worker", queue: [{ ceiling: "acceptEdits", instruction: 7 }] }],
      receipts: { pending: { thread: "worker", ceiling: "default" } } });
    insertLegacySchedule(old, "delegated");
    old["db"].prepare("UPDATE projects SET thread_defaults=?").run(JSON.stringify({ permissionMode: mode, effort: "high" }));
    old["db"].prepare("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('worker','repo','Work','idle','/repo',?,0,1)").run(mode);
    old["db"].prepare("INSERT INTO templates (id, kind, name, text, permission_mode, created_at, updated_at) VALUES ('role','role','Role','Work',?,0,1)").run(mode);
    old["db"].prepare("UPDATE schedules SET permission_mode=?, assistant_target_mode=?").run(mode, mode);
    old.delegateSchedule("delegated", "worker", mode as never, "request");
    old["db"].close();
    const store = new Store(file);
    expect(store.getValue("defaultPermissionMode")).toBe("auto");
    expect(store.getValue("askNimisTools")).toBeNull();
    expect(store.getValue("pairedDesktops.v1")).toEqual({
      jobs: [{ owner: "worker", queue: [{ ceiling: "auto", priorCeiling: "acceptEdits", ...(mode === "acceptEdits" && { instruction: 7 }) }] }],
      receipts: { pending: { thread: "worker", ceiling: "auto", priorWorkerMode: mode, ...(mode === "acceptEdits" && { permissionsChanged: true }) } },
    });
    expect(store.getProject("repo")?.defaults).toEqual({ permissionMode: "auto", effort: "high" });
    expect(store.getThread("worker")?.permissionMode).toBe("auto");
    expect(store.getTemplate("role")?.permissionMode).toBe("auto");
    expect(store["db"].prepare("SELECT permission_mode, assistant_target_mode FROM schedules").get())
      .toMatchObject({ permission_mode: "auto", assistant_target_mode: "auto" });
    expect(store["db"].prepare("SELECT ceiling FROM schedule_delegations").get()).toMatchObject({ ceiling: "auto" });
    store.setSetting("defaultPermissionMode", "plan");
    const journal = store.getValue("pairedDesktops.v1");
    store.updateThread("worker", { permissionMode: "bypassPermissions" });
    store["db"].close();
    const reopened = new Store(file);
    expect(reopened.getValue("pairedDesktops.v1")).toEqual(journal);
    expect(reopened.getValue("defaultPermissionMode")).toBe("plan");
    expect(reopened.getThread("worker")?.permissionMode).toBe("bypassPermissions");
    reopened["db"].close();
  });

  it("keeps automatic conflict repair paused only where the upgrade would lift the parent limit", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("askNimisTools"))));
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    const db = old["db"];
    const thread = db.prepare(`INSERT INTO threads (id, parent_id, project_id, title, status, cwd, permission_mode, created_at, updated_at)
      VALUES (?, ?, 'repo', 'Work', 'idle', '/repo', ?, 0, 1)`);
    thread.run("parent", null, "default");
    for (const [id, mode] of [["1", "auto"], ["2", "acceptEdits"], ["3", "default"]]) {
      thread.run(id, "parent", mode);
      db.prepare(`INSERT INTO thread_links(id, thread_id, kind, ref, role, source, state, created_at, updated_at)
        VALUES (?, ?, 'github-pr', ?, 'implementing', 'manual', 'open', 0, 1)`).run(id, id, "org/repo#" + id);
    }
    db.exec("INSERT INTO conflict_resolution(pr, attempts, blocked) VALUES (pr_key('org/repo#1'), 2, 1)");
    db.close();
    const store = new Store(file);
    expect(store["db"].prepare("SELECT paused, attempts, blocked FROM conflict_resolution ORDER BY pr").all()).toEqual([
      { paused: 1, attempts: 2, blocked: 1 }, { paused: 1, attempts: 0, blocked: 0 },
    ]);
    expect(store.getThread("3")?.links[0].conflictResolution).toBeFalsy();
    store["db"].close();
  });

  it.each([
    ["valid delegation", "default", "acceptEdits", "auto", false],
    ["wider target", "auto", "acceptEdits", "auto", true],
    ["lower creator", "default", "auto", "acceptEdits", true],
    ["lower ceiling", "default", "auto", "auto", true],
    ["valid follow-up", "default", "auto", "auto", false],
    ["changed target pin", "acceptEdits", "auto", "auto", true],
    ["changed assistant", "default", "acceptEdits", "auto", true],
    ["lower role", "default", "auto", "auto", true],
  ] as const)("preserves the schedule check for %s across the upgrade", (reason, target, mode, owner, paused) => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("askNimisTools"))));
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    const db = old["db"];
    const insert = db.prepare("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES (?,'repo','Work','idle','/repo',?,0,1)");
    insert.run("worker", target);
    insert.run("owner", owner);
    insert.run("assistant", owner);
    insertLegacySchedule(old, "delegated");
    db.prepare("UPDATE schedules SET thread_id='worker', permission_mode=?").run(mode);
    old.delegateSchedule("delegated", "owner", reason === "lower ceiling" ? "default" as never : "auto", "request");
    if (["valid follow-up", "changed target pin", "changed assistant", "lower role"].includes(reason)) {
      db.exec(`UPDATE schedules SET assistant_home='home', assistant_primary='assistant', assistant_delivery='thread',
        assistant_condition='ready', assistant_provider='claude', assistant_access_revision='0:3:alternate',
        assistant_target_mode='default', delegated_check_at=delegated_next_run_at, delegated_next_run_at=NULL`);
      if (reason === "lower role") db.exec(`INSERT INTO templates (id, kind, name, text, permission_mode, created_at, updated_at)
        VALUES ('role','role','Role','Work','default',0,1);
        UPDATE schedules SET assistant_delivery='worker', assistant_role_id='role'`);
    }
    db.close();
    const store = new Store(file);
    expect(store.getSchedule("delegated")).toMatchObject({ permissionMode: "auto", paused, updatedAt: paused ? 2 : 1,
      nextRunAt: paused ? null : 60_000, lastError: paused ? expect.stringMatching(/Review this schedule/) : null });
    store["db"].close();
  });

  it("preserves existing assistant delivery and browser bindings when adding role targets", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const index = MIGRATIONS.findIndex(m => m.includes("ADD COLUMN assistant_role_id"));
    expect(index).toBe(MIGRATIONS.findIndex(m => m.includes("ADD COLUMN assistant_check_at")) + 1);
    const old = new Store(file, MIGRATIONS.slice(0, index));
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    insertLegacySchedule(old, "timed");
    old["db"].exec(`UPDATE schedules SET assistant_home='home', assistant_primary='primary', assistant_delivery='assistant',
      assistant_condition='ready', assistant_provider='claude', assistant_access_revision='0:3:alternate',
      assistant_check_at=next_run_at, next_run_at=NULL`);
    old["db"].close();
    const store = new Store(file);
    const s = store.getSchedule("timed")!;
    expect(s).toMatchObject({ nextRunAt: 60_000, route: { assistantId: "home", primaryId: "primary", delivery: "assistant", accessRevision: "0:3:alternate" } });
    expect(s.route?.roleId).toBeUndefined();
    store.saveSchedule(s);
    store["db"].close();
    const reopened = new Store(file);
    expect(reopened.getSchedule("timed")).toEqual(s);
    reopened["db"].close();
  });

  it("keeps existing projects on the global defaults and stores only known project defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("thread_defaults"))));
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    old["db"].close();
    const store = new Store(file);
    expect(store.getProject("repo")!.defaults).toBeUndefined();
    store.updateProject("repo", { defaults: { model: " claude-haiku-5-5 ", effort: "loud", permissionMode: "plan", workspace: "local", extra: 1 } as never });
    store["db"].close();
    const reopened = new Store(file);
    expect(reopened.getProject("repo")!.defaults).toEqual({ model: "claude-haiku-5-5", permissionMode: "plan", workspace: "local" });
    // Updating other fields leaves them; an empty object clears them.
    reopened.updateProject("repo", { name: "Renamed" });
    expect(reopened.getProject("repo")!.defaults).toEqual({ model: "claude-haiku-5-5", permissionMode: "plan", workspace: "local" });
    reopened.updateProject("repo", { defaults: {} });
    expect(reopened.getProject("repo")!.defaults).toBeUndefined();
    reopened["db"].close();
  });

  it("upgrades timed and delegated rows after privacy without assigning an assistant", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const index = MIGRATIONS.findIndex(m => m.includes("ADD COLUMN assistant_check_at"));
    expect(index).toBeGreaterThan(MIGRATIONS.findIndex(m => m.includes("ADD COLUMN private_home")));
    const old = new Store(file, MIGRATIONS.slice(0, index));
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    old.delegateSchedule("delegated", "worker", "auto", "request");
    insertLegacySchedule(old, "timed");
    insertLegacySchedule(old, "delegated");
    old["db"].close();
    const store = new Store(file);
    const schedules = store.listSchedules();
    expect(schedules).toHaveLength(2);
    for (const s of schedules) {
      expect(s.route).toBeUndefined();
      expect(s.creatorId).toBe(s.id === "delegated" ? "worker" : undefined);
      expect(s.nextRunAt).toBe(60_000);
      store.saveSchedule(s);
    }
    expect(store.listSchedules()).toEqual(schedules);
    store["db"].close();
  });

  it("retains an empty default home even if another assistant has a primary", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN default_assistant"))));
    old.insertProject({ id: "old", name: "Old", path: "/old", setupScript: "", createdAt: 0, assistant: true });
    // Idle schedules shipped before assistant identities. Exercise that schema
    // before upgrading, so reversing the migration order fails this fixture.
    old.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
    old.insertThread({
      id: "worker", projectId: "repo", title: "Worker", titleSource: "user", titledAtTurn: 0, status: "idle",
      workspace: "local", cwd: "/repo", worktreePath: null, branch: null, sessionId: null, provider: "claude",
      model: "sonnet", permissionMode: "plan", effort: "medium", costUsd: 0, error: null, createdAt: 1, updatedAt: 1,
    });
    insertLegacySchedule(old, "follow-up");
    old["db"].close();
    const store = new Store(file);
    expect(store.getSchedule("follow-up")).toMatchObject({ threadId: "worker", when: { kind: "idle" }, nextRunAt: 60_000 });
    store.insertProject({ id: "new", name: "New", path: "/new", setupScript: "", createdAt: 1, assistant: true });
    store.insertThread({
      id: "new-primary", projectId: "new", assistant: true, title: "New", titleSource: "user", titledAtTurn: 0, status: "idle",
      workspace: "local", cwd: "/new", worktreePath: null, branch: null, sessionId: null, provider: "claude",
      model: "sonnet", permissionMode: "plan", effort: "medium", costUsd: 0, error: null, createdAt: 1, updatedAt: 1,
    });
    expect(store.getAssistantHome()?.id).toBe("old");
    expect(store.getAssistantThread()).toBeUndefined();
    expect(store.getAssistantThread("new")?.id).toBe("new-primary");
    store["db"].close();
  });

  it("adopts the existing assistant home, primary, history and handoff without copying them", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN default_assistant"))));
    const home = { id: "original", name: "Original", path: "/original", setupScript: "", createdAt: 0, assistant: true };
    old.insertProject(home);
    old.insertThread({
      id: "primary", projectId: home.id, title: "Original", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: home.path,
      worktreePath: null, branch: null, sessionId: "session", provider: "claude", model: "sonnet", permissionMode: "plan", effort: "medium",
      costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
    });
    old["db"].exec("UPDATE threads SET assistant = 1 WHERE id = 'primary'");
    old.setSetting("assistantDisabled", true);
    old.setSetting("assistantPreferences", { revision: 1, items: ["Short replies"] });
    const event = old.appendEvent("primary", { kind: "error", text: "history" });
    old.noteAfterCompaction("primary", event.seq, "handoff", true);
    const seed = old.continuity("primary");
    old["db"].close();

    const store = new Store(file);
    expect(store.getAssistantHome()).toMatchObject(home);
    expect(store.getAssistantThread()).toMatchObject({
      assistantId: home.id, id: "primary", sessionId: "session", model: "sonnet", permissionMode: "plan", assistantDisabled: true,
    });
    expect(store.listEvents("primary")).toEqual([event]);
    expect(store.continuity("primary")).toEqual(seed);
    expect(store.getValue(store.assistantKey("assistantPreferences", home.id))).toEqual({ revision: 1, items: ["Short replies"] });
    const primary = store.getAssistantThread(home.id)!;
    expect(() => store.insertThread({ ...primary, id: "duplicate" })).toThrow(/unique/i);
    const next = store.replaceAssistant(primary, "/moved", true, () => {});
    expect(next?.id).not.toBe(primary.id);
    expect(store.getAssistantThread()).toMatchObject({ id: next!.id, assistantId: home.id, cwd: "/moved", title: home.name });
    store["db"].close();
  });

  it.each([false, true])("has no active shipping state on clean install or upgrade (upgrade %s)", upgrade => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    if (upgrade) {
      const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("DROP TABLE shipping_cutoffs"))));
      old.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
      old.insertThread({
        id: "t", projectId: "p", title: "t", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
        branch: null, sessionId: null, provider: "claude", model: "claude-opus-5-5", permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
      });
      old.setSetting("decisionShip:x", "old");
      old.setSetting("decisionFeedback:x", "keep");
      old.deferWorkNotice("t", "From Nimis: The user put acme/app#1 on hold in Decisions. Withdraw delegated shipping and stop automatic follow-up. Wait for fresh direct authorization.");
      old.deferWorkNotice("t", "Keep this instruction.");
      old.enqueue({ id: "q", threadId: "t", text: "stop shipping", fromUser: true, attachments: [], createdAt: 1 });
      old["db"].exec("INSERT INTO shipping_cutoffs VALUES ('t','acme/app#1', 42); UPDATE queued_messages SET blocked_grant = 'all'");
      old["db"].close();
    }
    const store = new Store(file);
    expect(store["db"].prepare("SELECT name FROM sqlite_master WHERE name IN ('shipping_cutoffs','work_grants','work_withdrawals')").all()).toEqual([]);
    expect(store.getValue("decisionShip:x")).toBeFalsy();
    if (upgrade) {
      expect(store.getValue("decisionFeedback:x")).toBe("keep");
      expect(store.workNotice("t")).toBe("Keep this instruction.\n\n");
      expect(store.getQueued("q")).toMatchObject({ text: "stop shipping", fromUser: true });
    }
    store["db"].close();
  });

  it("migrates parent holds, Hold answers without grants, dropped workers and revoked PRs", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("CREATE TABLE conflict_resolution"))));
    old.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
    const parent = old.insertThread({
      id: "t", projectId: "p", title: "t", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
      branch: null, sessionId: null, provider: "claude", model: "claude-opus-5-5", permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
    });
    old.insertThread({ ...parent, id: "child", parentId: "t" });
    old.insertThread({ ...parent, id: "later", parentId: "t", createdAt: Date.now() + 60_000 });
    old.insertThread({ ...parent, id: "dropped" });
    old.insertThread({ ...parent, id: "direct" });
    old.insertThread({ ...parent, id: "reused" });
    old.insertThread({ ...parent, id: "replacement", createdAt: Date.now() + 60_000 });
    old.appendEvent("direct", { kind: "user", text: "do not push" });
    old.appendEvent("t", { kind: "user", text: withSenderNote("hold shipping", "sender") });
    old.appendEvent("t", { kind: "user-answer", uuid: "u", choices: [{ question: "Ship A/B#02?", answer: "Hold A/B#02" }] });
    old.saveLink({ id: "l", threadId: "child", kind: "github-pr", ref: "a/b#1", role: "implementing", source: "user",
      title: null, url: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false });
    const sql = new DatabaseSync(file);
    sql.exec(`UPDATE threads SET assistant = 1 WHERE id = 't';
      INSERT INTO tracked_work(id,title,thread_ids,status,pr,created_at,updated_at,progress_at)
      VALUES ('replaced','replaced','["replacement"]','open',NULL,1,1,1), ('r','r','["reused"]','open',NULL,1,1,1), ('o','o','[]','open','a/b#8',1,1,1);
      INSERT INTO tracked_work(id,title,thread_ids,status,pr,created_at,updated_at,progress_at)
      VALUES ('d','d','["dropped"]','dropped',NULL,1,1,1), ('w','w','[]','open','a/b#4',1,1,1);
      INSERT INTO work_grants(id,work_id,mode,thread_id,message_id,message_seq,quote,granted_at,ended_at,end_reason)
      VALUES ('ended','replaced','ship','direct','older',1,'',1,2,'the user ended it in Settings'),
        ('g','w','ship','t','u',1,'',1,2,'the user ended it in Settings');`);
    sql.close();
    const db = new Store(file);
    db.inheritConflictHold("dropped", "a/b#3");
    db.pauseConflict("a/b#5", false);
    db.inheritConflictHold("child", "a/b#5");
    db.inheritConflictHold("direct", "a/b#7");
    db.inheritConflictHold("reused", "a/b#9");
    for (const number of [1, 2, 3, 4, 5, 7, 8, 9]) expect(db.claimConflict("a/b#" + number, "child")).toBe(false);
    db.inheritConflictHold("replacement", "a/b#10");
    expect(db.claimConflict("a/b#10", "replacement")).toBe(true);
    db.inheritConflictHold("later", "a/b#6");
    expect(db.claimConflict("a/b#6", "later")).toBe(true);
  });

  it("lifts only the stops a message answers, never older pauses", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("CREATE TABLE conflict_stops"))));
    old.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
    for (const id of ["old", "a", "b"]) old.insertThread({
      id, projectId: "p", title: id, titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
      branch: null, sessionId: null, provider: "claude", model: "claude-opus-5-5", permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
    });
    old["db"].exec("INSERT INTO conflict_holds VALUES ('old'); INSERT INTO conflict_resolution(pr, paused) VALUES (pr_key('a/b#1'), 1)");
    old["db"].close();
    const db = new Store(file);
    const link = (threadId: string, number: number, role: "implementing" | "reviewing" = "implementing") => db.saveLink({ id: `${threadId}${number}`, threadId, kind: "github-pr", ref: `A/b#${number}`, role, source: "user",
      title: null, url: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false });
    const paused = (number: number) => !!db["db"].prepare("SELECT paused FROM conflict_resolution WHERE pr = pr_key(?)").get("a/b#" + number)?.paused;
    link("old", 1);
    // A stop now doesn't tell why it was paused or held before.
    db.holdConflictLinks("old", { by: "old", at: 10 });
    db.pauseConflict("a/b#1", true, 10);
    db.inheritConflictHold("old", "a/b#2");
    link("old", 2);
    expect(db.resumeStoppedConflicts("old", 20)).toEqual([]);
    expect([paused(1), paused(2)]).toEqual([true, true]);
    // Resumed by hand, a PR of a thread held back then follows later stops as any other.
    db.pauseConflict("a/b#1", false);
    db.holdConflictLinks("old", { by: "old", at: 30 });
    db.pauseConflict("a/b#1", true, 30);
    // The latest of several stops counts, for PRs it takes on later too.
    db.holdConflictLinks("old", { by: "old", at: 20 });
    expect(db.resumeStoppedConflicts("old", 25)).toEqual([]);
    expect(db.conflictStoppedAt("old")).toBe(30);
    expect(db.resumeStoppedConflicts("old", 40)).toEqual(["a/b#1"]);

    for (const number of [4, 5]) link("a", number);
    link("a", 6, "reviewing");
    link("b", 5);
    // b is also held by a's stop, which a message to a lifts, unlike its own.
    db.holdConflictLinks("a", { by: "a", at: 10 });
    for (const by of ["a", "b"]) db.holdConflictLinks("b", { by, at: 10 });
    db.inheritConflictHold("a", "a/b#4");
    for (const number of [5, 6]) db.pauseConflict("a/b#" + number, true, 10);
    db["db"].exec("UPDATE conflict_resolution SET attempts = 2, blocked = 1 WHERE pr = pr_key('a/b#4')");
    expect(db.resumeStoppedConflicts("a", 10)).toEqual([]);
    expect(db.resumeStoppedConflicts("a", 11)).toEqual(["a/b#4"]);
    expect([paused(4), paused(5), paused(6)]).toEqual([false, true, true]);
    expect(db.getThread("a")!.links.find(l => l.ref === "A/b#4")!.conflictResolution).toEqual({ paused: false, attempts: 2, blocked: true });
    expect(db["db"].prepare("SELECT * FROM conflict_stops").all()).toEqual([{ thread_id: "b", stopped_by: "b", stopped_at: 10 }]);
    db.inheritConflictHold("a", "a/b#7");
    expect(paused(7)).toBe(false);
    db.updateThread("b", { settledAt: 12 });
    expect(db.resumeStoppedConflicts("a", 13)).toEqual(["a/b#5"]);
    db["db"].close();
  });

  it("preserves explicit opt-outs and bounds a conflict across restarts and pauses", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("CREATE TABLE conflict_resolution"))));
    old.setSetting("notifyPrActivity", false);
    const ref = "acme/app#12";
    const db = new Store(file);
    expect(db.getValue("resolveConflicts")).toBe(false);
    for (let n = 0; n < 3; n++) {
      const session = new Store(file);
      expect(session.claimConflict(ref, "worker")).toBe(true);
      expect(session.claimConflict(ref.toUpperCase(), "other")).toBe(false);
      expect(session.finishConflict("worker", true)).toBe(true);
      session.pauseConflict("ACME/app#0012", true);
      expect(db.claimConflict(ref, "worker")).toBe(false);
      db.pauseConflict(ref, false);
    }
    expect(db.claimConflict(ref, "worker")).toBe(false);
    db.resetConflict(ref);
    expect(db.claimConflict(ref, "worker")).toBe(true);
    db.finishConflict("worker", false);
    expect(db.claimConflict(ref, "worker")).toBe(false);
  });

  it("migrates projects expanded and remembers collapse only for the lifetime of each project", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const before = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN collapsed"));
    const old = new Store(file, MIGRATIONS.slice(0, before));
    const project = { id: "p", name: "demo", path: "/demo", setupScript: "", createdAt: 1 };
    old.insertProject(project);

    const store = new Store(file);
    expect(store.getProject("p")).toMatchObject({ ...project, collapsed: false });
    store.toggleProjectCollapsed("p");
    store.insertProject({ ...project, id: "q", path: "/other" });
    store.reorderProjects(["q", "p"]);

    const reopened = new Store(file);
    expect(reopened.listProjects().map(p => [p.id, p.collapsed])).toEqual([["q", false], ["p", true]]);
    reopened.deleteProject("p");
    expect(reopened.insertProject({ ...project, id: "new" }).collapsed).toBe(false);
  });

  it("upgrades existing threads, preserves snapshots across restart and removes them on deletion", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const before = MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE viewed_files"));
    const previous = new Store(file, MIGRATIONS.slice(0, before));
    const old = (previous as unknown as { db: DatabaseSync }).db;
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec(
      "INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 42)",
    );
    old.close();
    const first = new Store(file);
    expect(first.getValue(APPLIED_MIGRATIONS_KEY)).toEqual(MIGRATIONS.map(migrationHash));
    expect(first.getThread("t")?.title).toBe("t");
    expect(first.getThread("t")?.activityAt).toBe(42);
    expect(first.updateThread("t", { title: "Renamed" })?.activityAt).toBe(42);
    first.setViewed("t", "file", "old");
    first.setViewed("t", "file", "");
    first.setViewed("t", "other", "code\n");
    (first as unknown as { db: DatabaseSync }).db.close();
    const store = new Store(file);
    expect(store.viewedText("t", "file")).toBe("");
    expect(store.viewedText("t", "other")).toBe("code\n");
    store.setViewed("t", "other", null);
    expect(store.viewedPaths("t")).toEqual(["file"]);
    store.deleteThread("t");
    expect(store.viewedPaths("t")).toEqual([]);
    (store as unknown as { db: DatabaseSync }).db.close();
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

  it("adds hiding from other computers to an existing database, and remembers deleted threads that were hidden", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const before = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN hide_from_computers"));
    // After every migration that shipped before it.
    for (const shipped of ["CREATE TABLE turn_snapshots", "ADD COLUMN switched_from"]) expect(before).toBeGreaterThan(MIGRATIONS.findIndex((m) => m.includes(shipped)));
    const old = new Store(file, MIGRATIONS.slice(0, before))["db"];
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0), ('q', 'q', '/q', 0)");
    for (const [id, project] of [["t", "p"], ["u", "p"], ["v", "q"], ["w", "p"], ["x", "p"]])
      old.exec(`INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('${id}', '${project}', 't', 'idle', '/tmp', 'auto', 0, 0)`);
    old.exec(`INSERT INTO settings (key, value) VALUES ('pairedLead:w', '{"device":"other","owner":"lead"}'),
      ('pairedDesktops.v1', '{"receipts":{"other/job":{"thread":"x","owner":"lead"},"other/odd":"y","other/none":null}}')`);
    old.close();

    let store = new Store(file);
    expect(store.getThread("t")!.hideFromComputers).toBeNull();
    // Another computer's thread started one and assigned work to the other, and still needs them when the setting goes on.
    for (const id of ["w", "x"]) expect(store.getThread(id)!.hideFromComputers).toBe(false);
    expect(store.hasHiddenThreads()).toBe(false);
    // One that isn't hidden leaves nothing behind. One hidden by the setting does, also when its project goes.
    store.deleteThread("t");
    store.setSetting("hideFromComputers", true);
    store.deleteThread("u");
    store.deleteProject("q");
    expect(store.isHiddenFromComputers("w")).toBe(false);
    store.setSetting("hideFromComputers", false);
    store["db"].close();
    store = new Store(file);
    expect(["t", "u", "v"].map((id) => store.isHiddenFromComputers(id))).toEqual([false, true, true]);
  });

  it("gives threads from before headlines none, and reads a damaged one as none", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    const before = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN headline"));
    for (const m of MIGRATIONS.slice(0, before)) old.exec(m);
    old.exec(`PRAGMA user_version = ${before}`);
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();

    const store = new Store(file);
    expect(store.getThread("t")).toMatchObject({ title: "t", status: "idle", headline: null });
    expect(store.setHeadline("t", { seq: 3, text: "Merged.", source: "rule" })).toBe(true);
    expect(store.getThread("t")!.headline).toEqual({ seq: 3, text: "Merged.", source: "rule" });

    const damaged = new DatabaseSync(file);
    damaged.exec(`UPDATE threads SET headline = '{"seq":' WHERE id = 't'`);
    damaged.close();
    const reopened = new Store(file);
    expect(reopened.getThread("t")!.headline).toBeNull();
    expect(reopened.setHeadline("t", { seq: 1, text: "Again.", source: "rule" })).toBe(true);
    expect(reopened.getThread("t")!.headline).toEqual({ seq: 1, text: "Again.", source: "rule" });
  });

  it("keeps what a thread's session was last told, unknown for one from before", () => {
    const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
    dirs.push(dir);
    const file = join(dir, "nimis.db");
    const old = new DatabaseSync(file);
    const before = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN session_instructions"));
    for (const m of MIGRATIONS.slice(0, before)) old.exec(m);
    old.exec(`PRAGMA user_version = ${before}`);
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.exec("INSERT INTO threads (id, project_id, title, status, cwd, permission_mode, created_at, updated_at) VALUES ('t', 'p', 't', 'idle', '/tmp', 'default', 0, 0)");
    old.close();

    const store = new Store(file);
    expect(store.sessionInstructions("t")).toBeNull();
    store.setSessionInstructions("t", "abc123");
    expect(store.sessionInstructions("t")).toBe("abc123");
    expect(store.sessionInstructions("missing")).toBeNull();
  });

  describe("provider-neutral events", () => {
    const neutral = MIGRATIONS.findIndex((m) => m.includes("Provider-neutral events, v1"));

    /** A database from before the migration, holding Claude Code's messages as nimis stored them. */
    function oldDatabase() {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      const before = new Store(file, MIGRATIONS.slice(0, neutral));
      before.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
      before.insertThread({
        id: "t", projectId: "p", title: "t", titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
        branch: null, sessionId: "s", provider: "claude", model: "claude-opus-5-5", permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
      });
      const sdk = (message: Record<string, unknown>) => before.appendEvent("t", { kind: "sdk", message: { parent_tool_use_id: null, ...message } } as unknown as ThreadEvent);
      insertLegacyEvent(before, "t", { kind: "user", text: "hi there" });
      sdk({ type: "system", subtype: "init", session_id: "s", model: "claude-opus-5-5" });
      sdk({ type: "assistant", uuid: "a1", session_id: "s", message: { content: [{ type: "text", text: "Hello from the session" }, { type: "tool_use", id: "x", name: "Bash", input: { command: "ls" } }] } });
      // Nothing worth keeping: a status message.
      sdk({ type: "system", subtype: "status", status: null });
      sdk({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "x", content: "file.txt" }] } });
      sdk({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.5, duration_ms: 10, num_turns: 1 });
      before.appendEvent("t", { kind: "resumed", uuid: "n", covers: [], lostTasks: [{ id: "b1", type: "local_bash", description: "Watch CI" }], turnEnded: true } as unknown as ThreadEvent);
      before.setSetting("backgroundTasks", { t: { tasks: [{ id: "a1", type: "local_agent", description: "Review" }] } });
      return file;
    }

    it("rewrites Claude Code's stored messages as nimis's own events, keeping their places", () => {
      const file = oldDatabase();
      const store = new Store(file);
      expect(store.listEvents("t").map(({ seq, event }) => ({ seq, kind: event.kind }))).toEqual([
        { seq: 1, kind: "user" },
        { seq: 2, kind: "session" },
        { seq: 3, kind: "reply" },
        // The status message (seq 4) is gone.
        { seq: 5, kind: "tool-results" },
        { seq: 6, kind: "turn-end" },
        { seq: 7, kind: "resumed" },
      ]);
      const events = store.listEvents("t").map((e) => e.event);
      expect(events[2]).toEqual({
        kind: "reply",
        id: "a1",
        sessionId: "s",
        blocks: [{ type: "text", text: "Hello from the session" }, { type: "tool", id: "x", name: "Bash", input: { command: "ls" } }],
      });
      expect(events[3]).toMatchObject({ kind: "tool-results", results: [{ toolId: "x", text: "file.txt", isError: false }] });
      expect(events[4]).toMatchObject({ kind: "turn-end", ok: true, sessionCostUsd: 0.5 });
      expect(events[5]).toMatchObject({ lostTasks: [{ id: "b1", type: "command" }] });
      expect(store.getValue("backgroundTasks")).toEqual({ t: { tasks: [{ id: "a1", type: "agent", description: "Review" }] } });
      expect(store.getThread("t")!.provider).toBe("claude");
      // Search still finds the reply, and new replies are indexed as they're stored.
      expect(store.search("session")[0].hitCount).toBe(1);
      store.appendEvent("t", { kind: "reply", blocks: [{ type: "text", text: "another session reply" }] });
      expect(store.search("session")[0].hitCount).toBe(2);
    });

    it("keeps a copy of the database as it was before the rewrite", () => {
      const file = oldDatabase();
      new Store(file);
      const copy = `${file}.before-migration-${neutral + 1}`;
      expect(existsSync(copy)).toBe(true);
      const db = new DatabaseSync(copy);
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE json_extract(json, '$.kind') = 'sdk'").get()).toEqual({ n: 5 });
      db.close();
    });

    it("rewrites a message nested deeper than SQLite's JSON functions read", () => {
      const file = oldDatabase();
      const before = new Store(file, MIGRATIONS.slice(0, neutral));
      let deep: unknown = "z";
      for (let i = 0; i < 1100; i++) deep = [deep];
      const message = { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "d", name: "Bash", input: { deep } }] } };
      before.appendEvent("t", { kind: "sdk", message } as unknown as ThreadEvent);
      const store = new Store(file);
      expect(store.listEvents("t").at(-1)!.event).toMatchObject({ kind: "reply", blocks: [{ type: "tool", id: "d", name: "Bash" }] });
      expect(store.listEvents("t").some((e) => (e.event.kind as string) === "sdk")).toBe(false);
    });

    it("runs again after a failed attempt, keeping the copy that attempt made", () => {
      const file = oldDatabase();
      // The copy a failed attempt left: the next one must neither fail on it nor replace it.
      const copy = `${file}.before-migration-${neutral + 1}`;
      writeFileSync(copy, "the first attempt's copy");
      const store = new Store(file);
      expect(store.listEvents("t").map((e) => e.event.kind)).toContain("turn-end");
      expect(readFileSync(copy, "utf8")).toBe("the first attempt's copy");
    });

    it("replaces a copy an earlier attempt didn't finish writing", () => {
      const file = oldDatabase();
      const copy = `${file}.before-migration-${neutral + 1}`;
      writeFileSync(`${copy}.partial`, "cut short");
      new Store(file);
      expect(existsSync(`${copy}.partial`)).toBe(false);
      const db = new DatabaseSync(copy);
      expect(db.prepare("SELECT count(*) AS n FROM events WHERE json_extract(json, '$.kind') = 'sdk'").get()).toEqual({ n: 5 });
      db.close();
    });

    it("leaves nothing of a copy that fails partway, and the database as it was", () => {
      const file = oldDatabase();
      const before = new Store(file, MIGRATIONS.slice(0, neutral));
      for (let i = 0; i < 50; i++) before.appendEvent("t", { kind: "user", text: "x".repeat(20_000) });
      const db = before["db"];
      const version = db.prepare("PRAGMA user_version").get();
      const { page_size: size } = db.prepare("PRAGMA page_size").get() as { page_size: number };
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      db.close();
      // An unreadable stretch stops the copy after it has written much of it, as a full disk does.
      const damaged = readFileSync(file);
      damaged.fill(0xff, damaged.length - 20 * size, damaged.length - 10 * size);
      writeFileSync(file, damaged);
      expect(() => new Store(file)).toThrow(/malformed/);
      expect(readdirSync(dirname(file)).filter((name) => name.includes("before-migration"))).toEqual([]);
      const after = new DatabaseSync(file);
      expect(after.prepare("PRAGMA user_version").get()).toEqual(version);
      after.close();
    });

    it("makes no copy of a database with no events", () => {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      new Store(file);
      expect(existsSync(`${file}.before-migration-${neutral + 1}`)).toBe(false);
    });
  });

  describe("incidental reviewing links", () => {
    const step = MIGRATIONS.findIndex((m) => m.includes("Incidental reviewing links, v1"));
    const link = (threadId: string, ref: string, over: Partial<LinkRecord> = {}): LinkRecord => {
      const [repo, n] = ref.split("#");
      return {
        id: `${threadId} ${ref}`, threadId, kind: "github-pr", ref, url: `https://github.com/${repo}/pull/${n}`, role: "reviewing", source: "auto",
        title: null, state: "open", pr: null, createdAt: 1, updatedAt: 1, dismissed: false, ...over,
      };
    };

    /** A database from before the migration: threads whose first message is `prompts[id]` (none for null), with these links. */
    function oldDatabase(prompts: Record<string, string | null>, links: LinkRecord[]) {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      const before = new Store(file, MIGRATIONS.slice(0, step));
      before.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
      for (const [id, prompt] of Object.entries(prompts)) {
        before.insertThread({
          id, projectId: "p", title: id, titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
          branch: null, sessionId: null, provider: "claude", model: "claude-opus-5-5", permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0,
        });
        // What setup reported comes before the prompt in a thread's events; later messages don't count.
        before.appendEvent(id, { kind: "setup", stream: "info", text: "Creating worktree, see https://github.com/o/r/pull/99" });
        if (prompt !== null) before.appendEvent(id, { kind: "user", text: prompt });
        before.appendEvent(id, { kind: "user", text: "Also review https://github.com/o/r/pull/8" });
      }
      for (const l of links) before.saveLink(l);
      return file;
    }

    const live = (store: Store, threadId: string) => store.listLinks(threadId).map((l) => `${l.ref} ${l.role} ${l.source}`);

    it("removes the reviewing links nimis made on its own, keeping the one each thread was started to review", () => {
      const file = oldDatabase(
        {
          review: withSenderNote("Review https://github.com/O/R/pull/5. Compare it with https://github.com/o/r/pull/4.", "16ba5570"),
          quoted: "```\nhttps://github.com/o/r/pull/1\n```\nPlease review https://github.com/o/r/pull/2",
          ticket: "Please review the PR for https://acme.atlassian.net/browse/CLD-12: https://github.com/o/r/pull/3",
          implement: "Fix the parser. It's like o/r#6.",
          silent: null,
          inline: withSenderNote("Like the change in `https://github.com/o/r/pull/1`, please review https://github.com/o/r/pull/2.", "16ba5570"),
          spelled: "Review https://www.github.com/o/r.git/pull/05 please",
          issue: "Look over https://github.com/o/r/issues/12 and say what's missing.",
        },
        [
          link("review", "o/r#5"),
          link("review", "o/r#4", { reviewHead: "abc" }),
          link("review", "o/r#9", { role: "implementing" }),
          link("review", "o/r#7", { source: "agent" }),
          link("review", "o/r#10", { source: "user", reviewHead: "def" }),
          link("review", "o/r#12", { kind: "github-issue", url: "https://github.com/o/r/issues/12" }),
          link("quoted", "o/r#2"),
          link("quoted", "o/r#1"),
          link("ticket", "o/r#3"),
          link("implement", "o/r#6"),
          link("implement", "o/r#8"),
          link("implement", "o/r#99"),
          link("silent", "o/r#11"),
          link("inline", "o/r#2"),
          link("inline", "o/r#1"),
          link("spelled", "o/r#5"),
          link("issue", "o/r#12", { kind: "github-issue", url: "https://github.com/o/r/issues/12" }),
        ],
      );
      const store = new Store(file);
      // The prompt's URL names the repository in another case.
      expect(live(store, "review")).toEqual(["o/r#5 reviewing auto", "o/r#9 implementing auto", "o/r#7 reviewing agent", "o/r#10 reviewing user"]);
      expect(live(store, "quoted")).toEqual(["o/r#2 reviewing auto"]);
      // A ticket's URL before the PR's doesn't make the PR incidental.
      expect(live(store, "ticket")).toEqual(["o/r#3 reviewing auto"]);
      expect(live(store, "implement")).toEqual([]);
      expect(live(store, "silent")).toEqual([]);
      // A URL in inline code is an example, as the prompt fallback read it.
      expect(live(store, "inline")).toEqual(["o/r#2 reviewing auto"]);
      expect(live(store, "spelled")).toEqual(["o/r#5 reviewing auto"]);
      expect(live(store, "issue")).toEqual(["o/r#12 reviewing auto"]);
      // Removed as the user removing them would be: kept, so detection doesn't link them again, with no re-review.
      expect(store.findLink("review", "o/r#4")).toMatchObject({ dismissed: true });
      expect(store.findLink("review", "o/r#4")!.reviewHead).toBeUndefined();
      expect(store.findLink("review", "o/r#4")!.updatedAt).toBeGreaterThan(1);
      expect(store.findLink("review", "o/r#10")).toMatchObject({ dismissed: false, reviewHead: "def" });
    });

    it("reads past events it can't parse, and a first message with no text", () => {
      const file = oldDatabase({ odd: null, deep: null }, [link("odd", "o/r#4"), link("deep", "o/r#5")]);
      const db = new DatabaseSync(file);
      let deep = '"z"';
      for (let i = 0; i < 1100; i++) deep = `[${deep}]`;
      // Ahead of each thread's events, as if stored first.
      db.prepare("INSERT INTO events (thread_id, seq, at, json) VALUES (?, 0, 0, ?)").run("odd", '{"kind":"user","text":');
      db.prepare("INSERT INTO events (thread_id, seq, at, json) VALUES (?, -1, 0, ?)").run("odd", '{"kind":"user","text":{"not":"text"}}');
      db.prepare("INSERT INTO events (thread_id, seq, at, json) VALUES (?, 0, 0, ?)").run("deep", `{"kind":"user","text":"Review https://github.com/o/r/pull/5","deep":${deep}}`);
      db.close();
      const store = new Store(file);
      expect(live(store, "odd")).toEqual([]);
      // Too deep for SQLite's JSON functions: not read as the first message, so the next one counts.
      expect(live(store, "deep")).toEqual([]);
    });

    it("runs once, and keeps a copy of the database as it was", () => {
      const file = oldDatabase({ t: "Look into the parser" }, [link("t", "o/r#4")]);
      new Store(file);
      const copy = `${file}.before-migration-${step + 1}`;
      expect(existsSync(copy)).toBe(true);
      const db = new DatabaseSync(copy);
      expect(db.prepare("SELECT dismissed FROM thread_links").all()).toEqual([{ dismissed: 0 }]);
      db.close();
      // A reviewing link made since (by the prompt fallback, say) stays when nimis starts again.
      const store = new Store(file);
      store.saveLink(link("t", "o/r#5"));
      expect(live(new Store(file), "t")).toEqual(["o/r#5 reviewing auto"]);
    });
  });

  describe("usage history", () => {
    function makeStore(migrations?: readonly string[]) {
      const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
      dirs.push(dir);
      const file = join(dir, "nimis.db");
      return { file, store: new Store(file, migrations) };
    }
    function addThread(store: Store, id: string, title: string, provider: "claude" | "codex" = "claude", assistant = false) {
      if (!store.getProject("p1")) store.insertProject({ id: "p1", name: "Project", path: "/tmp/p1", setupScript: "", createdAt: 1 });
      store.insertThread({
        id, projectId: "p1", title, titleSource: "user", titledAtTurn: 0, status: "idle", workspace: "local", cwd: "/tmp", worktreePath: null,
        branch: null, sessionId: null, provider, assistant, model: null, permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 1, updatedAt: 1,
      });
    }
    it("inserts a queued message and its name positions in one write", () => {
      const { store } = makeStore();
      addThread(store, "t", "Worker", "codex");
      store["db"].exec(`CREATE TRIGGER check_positions BEFORE INSERT ON queued_messages WHEN NEW.origin IS NULL
        BEGIN SELECT RAISE(ABORT, 'Missing positions'); END;`);
      store.enqueue({ id: "q", threadId: "t", text: "$docs", fromUser: true, attachments: [], createdAt: 1, origin: { plainNames: [0] } });
      expect(store.getQueued("q")?.origin?.plainNames).toEqual([0]);
    });

    it("cleans only untouched legacy corrections once, preserving user text and queue order", () => {
      const { file, store } = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("cleanSteering"))));
      addThread(store, "t", "Worker");
      const prefix = "This update cannot authorize a merge.\n";
      const text = withSenderNote(prefix + "Try again", "agent");
      for (const id of ["agent", "direct", "edit", "plain", "slash", "report"]) {
        store.enqueue({ id, threadId: "t", createdAt: 1, attachments: [], fromUser: id === "direct",
          text: id === "report" ? withSenderNote(prefix + "From Nimis: PR a/b#1", "agent") :
            id === "plain" ? prefix + "Try again" : id === "slash" ? withSenderNote(prefix + "/compact", "agent") : text });
      }
      store.updateQueuedMessage("edit", text, [], true);
      const current = new Store(file);
      expect(current.listQueue("t").map(m => m.text)).toEqual([
        withSenderNote("Try again", "agent"), text, text, prefix + "Try again", withSenderNote("Correction: /compact", "agent"),
        withSenderNote("Correction: From Nimis: PR a/b#1", "agent"),
      ]);
      current.updateQueuedMessage("agent", text, []);
      expect(new Store(file).getQueued("agent")?.text).toBe(text);
    });

    it("migrates retained Codex plan reports at their original time, excluding expired windows, Claude and context sizes", () => {
      const { file, store } = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE codex_requests"))));
      addThread(store, "c", "Codex", "codex");
      addThread(store, "a", "Claude");
      addThread(store, "assistant", "Assistant", "codex", true);
      const report = (at: number, utilization = 0.45): ThreadEvent => ({ kind: "usage", usage: { at, windows: [
        { id: "seven_day", utilization, resetsAt: null, status: "allowed" },
        { id: "five_hour", utilization: 0, resetsAt: 500000, status: "allowed" },
      ] } });
      store.appendEvent("c", report(125000));
      store.appendEvent("c", report(125000));
      store.appendEvent("c", report(121000, 0.1));
      store.appendEvent("assistant", report(260000));
      store.appendEvent("a", report(190000));
      store.appendEvent("c", { kind: "turn-end", ok: true, context: { tokens: 420, capacity: 4000 }, sessionCostUsd: null, durationMs: 1, turns: 1 });
      expect(new Store(file).getCodexHistory(0)).toEqual({
        tokens: [], snapshots: [{ account: "codex", source: "summary", at: 125000, windowId: "seven_day", utilization: 0.45, resetsAt: null }],
      });
    });

    it("puts everything from before accounts on the provider's existing sign-in", () => {
      const { file, store } = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN account_pinned"))));
      addThread(store, "a", "Claude");
      addThread(store, "c", "Codex", "codex");
      const db = store["db"];
      // A Claude lead's Codex worker, which has a Claude fork, and threads deleted since whose suggestions are still open.
      addThread(store, "worker", "Worker", "codex");
      addThread(store, "fork", "Fork");
      db.exec(`INSERT INTO thread_leads VALUES ('worker', 'a'); UPDATE threads SET forked_from = '{"threadId":"worker"}' WHERE id = 'fork'`);
      // Codex turns are only in codex_requests. One of those left behind by a lead that has moved to Claude since, with a worker.
      addThread(store, "moved", "Moved");
      addThread(store, "helper", "Helper");
      db.exec("INSERT INTO thread_leads VALUES ('helper', 'moved')");
      for (const id of ["gone", "moved"]) db.exec(`INSERT INTO codex_requests (thread_id, turn_id, cumulative, at, input, output) VALUES ('${id}', 't', 30, 5, 27, 3)`);
      for (const id of ["gone", "deleted"]) db.exec(`INSERT INTO dashboard_items (id, state, thread_id, thread_title, project_name, body, created_at, updated_at) VALUES ('${id}', 'open', '${id}', 'Gone', 'P', '{}', 1, 1)`);
      store.insertProject({ id: "repo", name: "Repo", path: "/repo", setupScript: "", createdAt: 0 });
      insertLegacySchedule(store, "timed");
      db.exec("INSERT INTO codex_snapshots (minute, window_id, at, utilization, resets_at, source) VALUES (2, 'seven_day', 125000, 0.45, NULL, 'report')");
      db.exec("INSERT INTO turn_usage (thread_id, project_id, thread_title, provider, at, cost_usd, shares, started_at) VALUES ('deleted', 'p1', 'Gone', 'claude', 5, 0.1, NULL, 5)");
      db.close();
      const upgraded = new Store(file);
      for (const id of ["a", "c"]) {
        expect(upgraded.getThread(id)).not.toHaveProperty("account");
        expect(upgraded.getThread(id)).not.toHaveProperty("accountPinned");
      }
      // So was the work of whatever they come from. On a provider none of those used, nothing is settled.
      const on = (id: string) => (["claude", "codex"] as const).filter((provider) => {
        const account = upgraded.workAccount(id, provider);
        if (account) expect(account).toEqual({ key: provider, pinned: false });
        return account;
      });
      expect(Object.fromEntries(["a", "c", "worker", "fork", "gone", "deleted", "moved", "helper"].map((id) => [id, on(id)]))).toEqual({ a: ["claude"], c: ["codex"], worker: ["claude", "codex"], fork: ["claude", "codex"], gone: ["codex"], deleted: ["claude"], moved: ["claude", "codex"], helper: ["claude", "codex"] });
      addThread(upgraded, "new", "New");
      expect(upgraded.workAccount("new", "codex")).toBeUndefined();
      expect(upgraded.listSchedules()).toMatchObject([{ id: "timed" }]);
      expect(upgraded.listSchedules()[0].account).toBeUndefined();
      expect(upgraded.listTurnUsage(0)).toMatchObject([{ provider: "claude", account: "claude" }]);
      // Each account has a reading of its own from then on, in the same minute too.
      upgraded.insertCodexSnapshot({ account: "codex:work", at: 125000, windowId: "seven_day", utilization: 0.1, resetsAt: null });
      upgraded.insertCodexSnapshot({ account: "codex", at: 126000, windowId: "seven_day", utilization: 0.46, resetsAt: null });
      expect(upgraded.getCodexHistory(0).snapshots.map((s) => [s.account, s.utilization]).sort()).toEqual([["codex", 0.46], ["codex:work", 0.1]]);
      // An older build that moves a thread to the other provider leaves its account behind.
      upgraded["db"].exec("UPDATE threads SET account = 'claude:work', account_pinned = 1 WHERE id = 'c'");
      expect(upgraded.getThread("c")).toMatchObject({ provider: "codex" });
      expect(upgraded.getThread("c")).not.toHaveProperty("account");
      expect(upgraded.getThread("c")).not.toHaveProperty("accountPinned");
      // And saves its readings like this.
      upgraded["db"].exec("INSERT OR REPLACE INTO codex_snapshots VALUES (3, 'seven_day', 185000, 0.47, NULL, 'report')");
      expect(upgraded.getCodexHistory(180000).snapshots).toEqual([{ account: "codex", source: "report", at: 185000, windowId: "seven_day", utilization: 0.47, resetsAt: null }]);
    });

    it("keeps old Codex totals without guessing missing breakdowns", () => {
      const { file } = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN cached INTEGER"))));
      const db = new DatabaseSync(file);
      db.exec("INSERT INTO codex_requests VALUES ('t', 'old', 30, 100, 27, 3)");
      db.close();
      const store = new Store(file);
      store.insertCodexRequest("t", { turnId: "new", cumulative: 60, input: 26, output: 4, cached: 0, reasoning: 1 }, 101);
      expect(store.getCodexHistory(0).tokens).toMatchObject([
        { turnId: "old", input: 27, output: 3, cached: null, reasoning: null },
        { turnId: "new", input: 26, output: 4, cached: 0, reasoning: 1 },
      ]);
    });

    it("keeps incomplete subsets unknown and removes links when a Codex thread is deleted", () => {
      const { file, store } = makeStore();
      addThread(store, "t", "Search", "codex");
      const request = { turnId: "one", cumulative: 30, input: 25, output: 5, cached: 10, reasoning: 3 };
      store.insertCodexRequest("t", request, 100);
      store.insertCodexRequest("t", { ...request, cumulative: 60, cached: null }, 101);
      const totals = { input: 50, output: 10, cached: null, reasoning: 6 };
      expect(store.getCodexHistory(0).tokens).toMatchObject([{ ...totals, threadTitle: "Search", projectName: "Project" }]);
      store.deleteThread("t");
      expect(new Store(file).getCodexHistory(0).tokens).toMatchObject([{ ...totals, threadTitle: null, projectName: null }]);
    });

    it("persists request identities and independent window readings across reopens", () => {
      const { file, store } = makeStore();
      const request = { turnId: "turn", cumulative: 3000, input: 25, output: 5, cached: 20, reasoning: 2 };
      store.insertCodexRequest("t", request, 120001);
      store.insertCodexRequest("t", { ...request, cumulative: 3030 }, 120002);
      const snapshot = { account: "codex" as const, source: "report", at: 120010, windowId: "five_hour", utilization: 0.82, resetsAt: 180000 };
      store.insertCodexSnapshot({ ...snapshot, at: 120000, utilization: 0.7 });
      store.insertCodexSnapshot(snapshot);
      const weekly = { ...snapshot, at: 120012, windowId: "seven_day", resetsAt: null };
      store.insertCodexSnapshot(weekly);
      const next = { ...snapshot, at: 180001, utilization: 0, resetsAt: 190000 };
      store.insertCodexSnapshot(next);
      const reopened = new Store(file);
      reopened.insertCodexRequest("t", request, 250000);
      expect(reopened.getCodexHistory(0)).toEqual({
        tokens: [{ at: 120002, input: 50, output: 10, cached: 40, reasoning: 4, threadId: "t", turnId: "turn", threadTitle: null, projectName: null }], snapshots: [snapshot, weekly, next],
      });
      expect(reopened.getCodexHistory(180001)).toEqual({ tokens: [], snapshots: [next] });
      expect(reopened.listTurnUsage(0)).toEqual([]);
    });

    // As nimis stored a result before its events were provider-neutral.
    const result = (message: Record<string, unknown>): ThreadEvent =>
      ({ kind: "sdk", message: { type: "result", subtype: "success", is_error: false, ...message } }) as unknown as ThreadEvent;
    const usage = (shares?: Record<string, number>): ThreadEvent => ({ kind: "usage", usage: { windows: [], at: 1 }, ...(shares ? { shares } : {}) });

    it("fills in the turns stored before it existed, from their results and usage events", () => {
      // Everything before the usage history's migration, wherever later ones put it.
      const { file, store: before } = makeStore(MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("CREATE TABLE turn_usage"))));
      // On a plan with a recent CLI, which reports each turn's own cost.
      addThread(before, "plan", "On a plan");
      insertLegacyEvent(before, "plan", { kind: "user", text: "hi" });
      before.appendEvent("plan", usage({ five_hour: 0.02 }));
      before.appendEvent("plan", result({ total_cost_usd: 0.5, model_usage_since_last_result: { a: { costUSD: 0.2 }, b: { costUSD: 0.3 } } }));
      // A stopped turn, and a usage event from the version that left out empty shares.
      before.appendEvent("plan", usage());
      insertLegacyEvent(before, "plan", { kind: "interrupted" });
      before.appendEvent("plan", result({ total_cost_usd: 0.8, model_usage_since_last_result: { a: { costUSD: 0.3 } } }));
      // A new session that hasn't reported usage yet: no shares of its own, nor the turn's before it.
      // Its turn-cost report is missing a model's cost, so the cost is the rise in the running total.
      insertLegacyEvent(before, "plan", { kind: "user", text: "next" });
      before.appendEvent("plan", result({ total_cost_usd: 1.2, model_usage_since_last_result: { a: { costUSD: 0.1 }, b: {} } }));
      // On an API key with an older CLI: only the session's running total, which a crash starts again.
      addThread(before, "key", "On a key");
      before.appendEvent("key", result({ total_cost_usd: 1 }));
      insertLegacyEvent(before, "key", { kind: "user", text: "more" });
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
      store.insertTurnUsage({ threadId: "t1", projectId: "p1", threadTitle: "Old title", at: 5, costUsd: 0.1, shares: { seven_day: 0.01 }, provider: "claude", account: "claude" });
      store.insertTurnUsage({ threadId: "t2", projectId: "p1", threadTitle: "Other", at: 6, costUsd: 0.2, shares: null, provider: "claude", account: "claude" });
      // Renamed after its last turn, as naming does once a turn ends.
      store.updateThread("t1", { title: "New title" });
      store.updateThread("t2", { title: "Other, renamed" });
      expect(store.listTurnUsage(0)).toMatchObject([{ threadTitle: "New title", threadExists: true }, { threadTitle: "Other, renamed" }]);
      expect(store.listTurnUsage(6).map((u) => u.threadId)).toEqual(["t2"]);
      store.deleteThread("t1");
      // Its project's removal deletes t2 along with it.
      store.deleteProject("p1");
      expect(store.listTurnUsage(0)).toEqual([
        { threadId: "t1", projectId: "p1", threadTitle: "New title", threadExists: false, projectName: null, at: 5, costUsd: 0.1, shares: { seven_day: 0.01 }, provider: "claude", account: "claude" },
        { threadId: "t2", projectId: "p1", threadTitle: "Other, renamed", threadExists: false, projectName: null, at: 6, costUsd: 0.2, shares: null, provider: "claude", account: "claude" },
      ]);
    });
  });
});

it("keeps where an automated message came from when an interrupted turn puts it back in the queue", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
  const store = new Store(join(dir, "nimis.db"));
  store.insertProject({ id: "p", name: "P", path: "/p", setupScript: "", createdAt: 1 });
  store.insertThread({
    id: "t", projectId: "p", title: "T", titleSource: "user", titledAtTurn: 0, status: "idle",
    workspace: "local", cwd: "/p", worktreePath: null, branch: null, sessionId: null, provider: "codex",
    model: null, permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 1, updatedAt: 1,
  });
  const origin = { scheduled: { id: "s", name: "Nightly" }, fromNimis: true as const };
  const scheduled = store.appendEvent("t", { kind: "user", text: "scheduled" });
  const typed = store.appendEvent("t", { kind: "user", text: "typed" });
  const waited = store.appendEvent("t", { kind: "user", text: "$docs and $mine", sentAt: 5, plainNames: [0] });
  store.holdInterrupted("t", "Review the queue", [], [
    { seq: scheduled.seq, direct: false, report: false, text: "scheduled", origin },
    { seq: typed.seq, direct: true, report: false, text: "typed", origin },
    { seq: waited.seq, direct: true, report: false, text: "$docs and $mine", origin: { plainNames: [0] } },
  ]);
  // Direct messages keep their time and plain names without an automated origin.
  expect(store.listQueue("t").map(m => [m.text, m.origin])).toEqual([
    ["scheduled", { ...origin, sentAt: scheduled.at }],
    ["typed", { sentAt: typed.at }],
    ["$docs and $mine", { sentAt: 5, plainNames: [0] }],
  ]);
  store["db"].close();
  rmSync(dir, { recursive: true, force: true });
});

it("counts the session each thread has when importing comes, and any it gets later, as Nimis's own", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "nimis.db");
  const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex((m) => m.includes("own_sessions"))));
  const db = old["db"];
  db.exec("INSERT INTO projects (id, name, path, setup_script, created_at) VALUES ('p', 'p', '/tmp/p', '', 0)");
  for (const [id, session] of [["a", "'s1'"], ["b", "NULL"]]) {
    db.exec(`INSERT INTO threads (id, project_id, title, status, workspace, cwd, session_id, permission_mode, cost_usd, created_at, updated_at) VALUES ('${id}', 'p', 'T', 'idle', 'local', '/tmp/p', ${session}, 'auto', 0, 0, 0)`);
  }
  db.close();
  const store = new Store(file);
  expect(store.takenSessions()).toEqual(new Set(["s1"]));
  store.updateThread("b", { sessionId: "s2" });
  store.updateThread("b", { sessionId: null });
  store.deleteThread("a");
  expect(store.takenSessions()).toEqual(new Set(["s1", "s2"]));
});

it("polls the threads without reading them again until something is written", () => {
  const store = new Store(":memory:");
  store.insertProject({ id: "p", name: "p", path: "/p", setupScript: "", createdAt: 0 });
  for (const id of ["a", "b"]) store.insertThread({ id, projectId: "p", title: "T", titleSource: "auto", titledAtTurn: 1, status: "idle", workspace: "local", cwd: "/p", worktreePath: null, branch: null,
    sessionId: null, provider: "claude", model: null, permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0 } as Parameters<Store["insertThread"]>[0]);
  const first = store.pollThreads();
  expect(first).toEqual(store.listThreads());
  expect(store.pollThreads()).toBe(first);
  for (const write of [
    () => store.updateThread("a", { title: "New" }),
    () => store.deleteThread("b"),
  ]) {
    write();
    const next = store.pollThreads();
    expect(next).toEqual(store.listThreads());
    expect(next).not.toEqual(first);
  }
});

it("adds an imported thread with all its history, or nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "nimis.db"));
  store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
  const thread = (id: string) => ({ id, projectId: "p", title: "T", titleSource: "auto", titledAtTurn: 1, status: "idle", workspace: "local", cwd: dir, worktreePath: null, branch: null,
    sessionId: `copy-${id}`, provider: "claude", model: null, permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0 }) as Parameters<Store["importThread"]>[0];
  const history: Parameters<Store["importThread"]>[2] = [{ at: 1, event: { kind: "imported", message: { kind: "user", text: "fern" } } }];
  let deep: unknown = "z";
  for (let i = 0; i < 1100; i++) deep = [deep];
  history.push({ at: 2, event: { kind: "imported", message: { kind: "reply", blocks: [{ type: "tool", id: "one", name: "mcp__x__store", input: { deep } }] } } });
  store.importThread(thread("a"), "original", history);
  // SQLite can't read a row nested this deeply.
  expect(store.countUserMessages("a")).toBe(0);
  // Nor does it have to, to know which accounts the thread was on.
  expect(store.lastAccountOn("a", "codex")).toBeNull();
  expect(() => store.importThread(thread("b"), "original", history)).toThrow();
  expect(store.listThreads().map((t) => t.id)).toEqual(["a"]);
  expect([store.listEvents("a").length, store.listEvents("b").length, store.search("fern").length]).toEqual([2, 0, 1]);
  expect(store.takenSessions()).toEqual(new Set(["copy-a", "original"]));
});

it("tells whether a thread has had a message since an event, leaving out what a rollback undid", () => {
  const dir = mkdtempSync(join(tmpdir(), "nimis-db-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(join(dir, "nimis.db"));
  store.insertProject({ id: "p", name: "p", path: dir, setupScript: "", createdAt: 0 });
  store.importThread({ id: "a", projectId: "p", title: "T", titleSource: "auto", titledAtTurn: 1, status: "idle", workspace: "local", cwd: dir, worktreePath: null, branch: null,
    sessionId: "s", provider: "claude", model: null, permissionMode: "auto", effort: "medium", costUsd: 0, error: null, createdAt: 0, updatedAt: 0 } as Parameters<Store["importThread"]>[0], "original", []);
  const add = (event: ThreadEvent) => store.appendEvent("a", event).seq;
  const end = (): ThreadEvent => ({ kind: "turn-end", ok: true, durationMs: 0, turns: 1, sessionCostUsd: null });
  add({ kind: "user", text: "one", uuid: "one" });
  const first = add(end());
  expect(store.noMessageSince("a", first)).toBe(true);
  add({ kind: "user", text: "two", uuid: "two" });
  const second = add(end());
  expect([store.noMessageSince("a", first), store.noMessageSince("a", second)]).toEqual([false, true]);
  // Back at the first turn: the second message is gone, and so is whatever was held at its end.
  const back = store.rollBack("a", { to: first, prompt: "one" }, { provider: "claude", model: null, sessionId: "copy", from: "s", note: "" });
  expect([store.noMessageSince("a", first), store.noMessageSince("a", second)]).toEqual([true, false]);
  store.undoRollback("a", back.seq);
  expect([store.noMessageSince("a", first), store.noMessageSince("a", second)]).toEqual([false, true]);
  expect(store.noMessageSince("gone", first)).toBe(false);
});

import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { duplicateRole, exportRoleSettings, rolePrompt, type TemplateInput } from "@shared/templates";
import { makeProject, makeRepo, tempDir } from "../test/helpers";
import { MIGRATIONS, Store } from "./db";

const input = (patch: Partial<TemplateInput> = {}): TemplateInput => ({
  kind: "template",
  projectId: null,
  name: "Review a PR",
  text: "Review PR #{{pr}}",
  workspace: null,
  permissionMode: null,
  model: null,
  effort: null,
  ...patch,
});

describe("templates and snippets", () => {
  it("keeps roles separate and exports only portable settings", async () => {
    const t = await makeProject();
    const role = t.backend.createTemplate(input({ kind: "role", name: "Private name", text: "Literal {{task}}",
      model: "custom", workspace: "local", permissionMode: "auto", effort: "high", nimisLookupOnly: true }));
    expect(rolePrompt(role, "  Compare\n")).toBe("Literal {{task}}\n\n  Compare\n");
    expect(JSON.parse(exportRoleSettings(role))).toEqual({ kind: "role", workspace: "local", model: null, effort: "high", nimisLookupOnly: true });
    const copy = t.backend.createTemplate(duplicateRole(role));
    expect(copy).toMatchObject({ text: role.text, name: "Private name copy", permissionMode: null, nimisLookupOnly: true });
    expect(copy.id).not.toBe(role.id);
    expect(() => t.backend.updateTemplate(role.id, { nimisLookupOnly: "yes" as never })).toThrow(/coordination/);
    expect(() => t.backend.createTemplate(input({ nimisLookupOnly: true }))).toThrow(/coordination/);
    expect(() => t.backend.updateTemplate(role.id, { kind: "template" })).toThrow(/separate/);
    for (const key of ["tools", "memory", "delegation", "privacy", "credentials"]) {
      expect(() => t.backend.createTemplate({ ...role, [key]: [] })).toThrow(/Unsupported/);
    }
  });

  it("checks the assembled role prompt before launching a worker", async () => {
    const t = await makeProject();
    const workerRole = t.backend.createTemplate(input({ kind: "role", text: "/compact" }));
    await expect(t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "Review", workerRole }))
      .rejects.toThrow(/before compacting/);
  });

  it("persists independent edits from clients without resetting presets", async () => {
    const t = await makeProject();
    const made = t.backend.createTemplate(input({ projectId: t.project.id, effort: "high", workspace: "local" }));
    t.backend.updateTemplate(made.id, { text: "Edited prompt" });
    t.backend.updateTemplate(made.id, { name: "Edited name" });
    expect(() => t.backend.deleteTemplate(made.id, made.updatedAt)).toThrow(/changed/);
    const [stored] = new Store(join(t.dir, "nimis.db")).listTemplates();
    expect(stored).toMatchObject({ name: "Edited name", text: "Edited prompt", projectId: t.project.id, effort: "high", workspace: "local" });
  });

  it("are stored with their presets, survive a restart, and announce each change", async () => {
    const t = await makeProject();
    const changes = () => t.events.filter((e) => e.type === "templates-changed").length;

    const made = t.backend.createTemplate(input({ projectId: t.project.id, name: "  Review a PR  ", workspace: "local", permissionMode: "acceptEdits", model: "claude-haiku-5-5", effort: "high" }));
    expect(made).toMatchObject({ name: "Review a PR", projectId: t.project.id, workspace: "local", permissionMode: "acceptEdits", model: "claude-haiku-5-5", effort: "high" });
    expect(changes()).toBe(1);

    const updated = t.backend.updateTemplate(made.id, input({ name: "Review", text: "Look at {{pr}}" }));
    expect(updated).toMatchObject({ id: made.id, name: "Review", text: "Look at {{pr}}", projectId: null, workspace: null, createdAt: made.createdAt });
    expect(changes()).toBe(2);

    // A fresh store on the same database (as after a restart) reads it back.
    expect(new Store(join(t.dir, "nimis.db")).listTemplates()).toEqual([updated]);

    t.backend.deleteTemplate(made.id);
    expect(t.backend.listTemplates()).toEqual([]);
    expect(changes()).toBe(3);
  });

  it("keep no presets on a snippet", async () => {
    const t = await makeProject();
    const s = t.backend.createTemplate(input({ kind: "snippet", name: "Tests", text: "Run the tests", workspace: "local", effort: "max" }));
    expect(s).toMatchObject({ kind: "snippet", workspace: null, permissionMode: null, model: null, effort: null });
  });

  it("refuse what can't be used, and store nothing", async () => {
    const t = await makeProject();
    expect(() => t.backend.createTemplate(input({ name: "  " }))).toThrow(/name/);
    expect(() => t.backend.createTemplate(input({ text: "\n" }))).toThrow(/prompt/);
    expect(() => t.backend.createTemplate(input({ kind: "snippet", text: "" }))).toThrow(/message/);
    expect(() => t.backend.createTemplate(input({ kind: "other" as "template" }))).toThrow(/kind/);
    expect(() => t.backend.createTemplate(input({ projectId: "gone" }))).toThrow(/project/);
    expect(() => t.backend.createTemplate(input({ permissionMode: "yolo" as "default" }))).toThrow(/permission mode/);
    expect(() => t.backend.createTemplate(input({ effort: "huge" as "max" }))).toThrow(/effort/);
    expect(() => t.backend.createTemplate(input({ workspace: "cloud" as "local" }))).toThrow(/workspace/);
    expect(() => t.backend.createTemplate(input({ model: " " }))).toThrow(/model/);
    expect(() => t.backend.updateTemplate("missing", input())).toThrow(/no longer exists/);
    expect(t.backend.listTemplates()).toEqual([]);
  });

  it("go with their project, leaving global ones and other projects' alone", async () => {
    const t = await makeProject();
    const other = await t.backend.addProject(makeRepo(join(t.dir, "other")));
    const own = t.backend.createTemplate(input({ projectId: t.project.id, name: "own" }));
    const global = t.backend.createTemplate(input({ name: "global" }));
    const others = t.backend.createTemplate(input({ projectId: other.id, name: "others" }));
    t.events.length = 0;

    await t.backend.removeProject(t.project.id);
    expect(t.backend.listTemplates().map((x) => x.id)).toEqual([global.id, others.id]);
    expect(t.events).toContainEqual({ type: "templates-changed" });
    expect(t.backend.listTemplates().some((x) => x.id === own.id)).toBe(false);
  });

  it("are added to an existing database, and go with a project made before them", () => {
    const file = join(tempDir(), "nimis.db");
    const old = new DatabaseSync(file);
    // Every migration before the one that added templates.
    for (const m of MIGRATIONS.slice(0, 12)) old.exec(m);
    old.exec("PRAGMA user_version = 12");
    old.exec("INSERT INTO projects (id, name, path, created_at) VALUES ('p', 'p', '/p', 0)");
    old.close();

    const store = new Store(file);
    expect(store.listTemplates()).toEqual([]);
    const stored = (id: string, projectId: string | null) => ({ ...input({ projectId, name: id }), id, createdAt: 0, updatedAt: 0 });
    store.saveTemplate(stored("own", "p"));
    store.saveTemplate(stored("global", null));
    store.deleteProject("p");
    expect(store.listTemplates().map((t) => t.id)).toEqual(["global"]);
  });
});

it.each(["before schedules", "after schedules", "fresh"])("keeps role defaults and schedule bindings on a %s database", schema => {
  const file = join(tempDir(), "nimis.db");
  const before = MIGRATIONS.findIndex(m => m.includes("ADD COLUMN nimis_lookup_only"));
  const privacy = MIGRATIONS.findIndex(m => m.includes("ADD COLUMN privacy"));
  expect(privacy).toBeGreaterThan(0);
  const schedules = MIGRATIONS.findIndex(m => m.includes("ADD COLUMN assistant_check_at"));
  expect(schedules).toBeGreaterThan(privacy);
  expect(before).toBe(schedules + 1);
  const legacy = schema === "before schedules";
  const migrations = schema === "fresh" ? MIGRATIONS : MIGRATIONS.slice(0, legacy ? schedules : before);
  const old = new Store(file, migrations)["db"];
  old.exec(`INSERT INTO projects (id, name, path, created_at) VALUES ('p','demo','/demo',1);
    INSERT INTO templates (id,kind,name,text,created_at,updated_at) VALUES ('r','role','Read','Hello',1,1);
    INSERT INTO threads (id,project_id,title,status,workspace,cwd,permission_mode,effort,created_at,updated_at)
      VALUES ('t','p','Demo','idle','local','/demo','default','high',1,1);
    INSERT INTO threads (id,project_id,title,status,workspace,cwd,permission_mode,effort,created_at,updated_at,privacy)
      VALUES ('hidden','p','Demo','idle','local','/demo','default','high',1,1,'private');`);
  old.exec(`INSERT INTO schedules (id,project_id,name,prompt,run_at,next_run_at,workspace,model,permission_mode,effort,created_at,updated_at)
    VALUES ('s','p','Check','Review',60000,60000,'local','sonnet','default','high',1,1);`);
  if (!legacy) old.exec(`UPDATE schedules SET next_run_at=NULL, assistant_home='home', assistant_primary='primary',
    assistant_delivery='thread', assistant_condition='ready', assistant_access_revision='3:7:alternate',
    assistant_target_mode='plan', assistant_provider='claude', thread_id='t', assistant_check_at=60000 WHERE id='s'`);
  old.close();
  const upgraded = new Store(file);
  const schedule = upgraded.getSchedule("s")!;
  expect(schedule.nextRunAt).toBe(60000);
  expect(schedule.threadId).toBe(legacy ? null : "t");
  expect(schedule.route).toEqual(legacy ? undefined : {
    assistantId: "home", primaryId: "primary", delivery: "thread", condition: "ready",
    accessRevision: "3:7:alternate", targetMode: "plan", provider: "claude",
  });
  upgraded.saveSchedule(schedule);
  expect(upgraded.getSchedule("s")).toEqual(schedule);
  expect(upgraded.getTemplate("r")?.nimisLookupOnly).toBe(false);
  expect(upgraded.getThread("hidden")).toBeUndefined();
  expect(upgraded.getLocalThread("hidden")?.privacy).toBe("private");
  expect(upgraded.getThread("t")).toBeDefined();
  expect(upgraded.getThread("t")?.nimisLookupOnly).toBeFalsy();
  upgraded["db"].close();
});

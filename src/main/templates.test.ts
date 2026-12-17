import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { exportRoleSettings, rolePrompt, type TemplateInput } from "@shared/templates";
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
      model: "custom", workspace: "local", permissionMode: "auto", effort: "high" }));
    expect(rolePrompt(role, "Compare")).toBe("Literal {{task}}\n\nCompare");
    expect(JSON.parse(exportRoleSettings(role))).toEqual({ kind: "role", workspace: "local", model: null, effort: "high" });
    expect(() => t.backend.updateTemplate(role.id, { kind: "template" })).toThrow(/separate/);
    for (const key of ["tools", "memory", "delegation", "privacy", "credentials"]) {
      expect(() => t.backend.createTemplate({ ...role, [key]: [] })).toThrow(/Unsupported/);
    }
    const caller = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "hello" });
    expect(t.backend.workerRoles(caller.id, t.project.id)).toEqual([role]);
    for (const privacy of ["private", "incognito", "unknown"]) {
      const read = t.store.getThread.bind(t.store);
      const spy = vi.spyOn(t.store, "getThread").mockImplementation(id => ({ ...read(id)!, privacy }));
      expect(t.backend.workerRoles(caller.id, t.project.id)).toEqual([]);
      spy.mockRestore();
    }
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

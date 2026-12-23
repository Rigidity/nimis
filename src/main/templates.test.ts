import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { editedNames } from "@shared/plainNames";
import { duplicateRole, exportRoleSettings, rolePrompt, type TemplateInput } from "@shared/templates";
import { makeProject, makeRepo, tempDir, waitFor } from "../test/helpers";
import { FakeRunner, readFakeTranscript } from "../sandbox/fakeRunner";
import { nimisMcp } from "./mcp";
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
  it("keeps names in existing roles as plain text across the upgrade", () => {
    const file = join(tempDir(), "nimis.db");
    const old = new Store(file, MIGRATIONS.slice(0, MIGRATIONS.findIndex(m => m.includes("ADD COLUMN plain_names"))));
    old["db"].exec("INSERT INTO templates (id, kind, name, text, created_at, updated_at) VALUES ('r', 'role', 'Read', 'See $docs', 1, 1)");
    old["db"].close();
    const store = new Store(file);
    const role = store.getTemplate("r")!;
    expect(role.text).toBe("See $docs");
    expect(role.plainNames).toEqual([4]);
    store["db"].close();
  });

  it("saves a role's edited text and the corresponding names together", async () => {
    const t = await makeProject();
    const role = t.backend.createTemplate(input({ kind: "role", text: "$docs", plainNames: [0] }));
    const text = "$docs\n$docs";
    const both = t.backend.updateTemplate(role.id, { text, plainNames: editedNames(role, text, text.length) });
    expect(both.plainNames).toEqual([0]);
    t.backend.updateTemplate(role.id, { text: "$docs", plainNames: editedNames(both, "$docs", 0) });
    expect(t.backend.listTemplates()[0].plainNames).toBeUndefined();
  });

  it("keeps roles separate and exports only portable settings", async () => {
    const t = await makeProject();
    const role = t.backend.createTemplate(input({ kind: "role", name: "Private name", text: "Literal {{task}}",
      model: "custom", workspace: "local", permissionMode: "auto", effort: "high" }));
    expect(rolePrompt(role, "  Compare\n")).toBe("Literal {{task}}\n\n  Compare\n");
    expect(JSON.parse(exportRoleSettings(role))).toEqual({ kind: "role", workspace: "local", model: null, effort: "high" });
    const copy = t.backend.createTemplate(duplicateRole(role));
    expect(copy).toMatchObject({ text: role.text, name: "Private name copy", permissionMode: null });
    expect(copy.id).not.toBe(role.id);
    expect(() => t.backend.updateTemplate(role.id, { kind: "template" })).toThrow(/separate/);
    for (const key of ["tools", "memory", "delegation", "privacy", "credentials"]) {
      expect(() => t.backend.createTemplate({ ...role, [key]: [] })).toThrow(/Unsupported/);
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

    const made = t.backend.createTemplate(input({ projectId: t.project.id, name: "  Review a PR  ", workspace: "local", permissionMode: "auto", model: "claude-haiku-5-5", effort: "high" }));
    expect(made).toMatchObject({ name: "Review a PR", projectId: t.project.id, workspace: "local", permissionMode: "auto", model: "claude-haiku-5-5", effort: "high" });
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
    expect(() => t.backend.createTemplate(input({ permissionMode: "yolo" as "auto" }))).toThrow(/permission mode/);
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

it("rechecks user-selected role instructions without replacing the chosen provider mode", async () => {
  const t = await makeProject();
  const role = t.backend.createTemplate(input({ kind: "role", permissionMode: "bypassPermissions", text: "Compare" }));
  const request = { projectId: t.project.id, workspace: "local", fromUser: true, permissionMode: "plan", prompt: "    docs  ",
    workerRole: { id: role.id, updatedAt: role.updatedAt } } as const;
  const { id } = await t.backend.createThread(request);
  expect(t.store.getThread(id)?.permissionMode).toBe("plan");
  expect(t.backend.getEvents(id).find(({ event }) => event.kind === "user")?.event).toMatchObject({ text: "Compare\n\n    docs" });
  const changed = t.backend.updateTemplate(role.id, { text: "/compact" });
  await expect(t.backend.createThread(request)).rejects.toThrow(/changed/);
  await expect(t.backend.createThread({ ...request, workerRole: changed })).rejects.toThrow(/before compacting/);
  t.backend.deleteTemplate(role.id);
  await expect(t.backend.createThread(request)).rejects.toThrow(/unavailable/);
  await t.backend.shutdown();
});

it("starts each role launch fresh and continues only the worker explicitly addressed", async () => {
  const t = await makeProject();
  const { backend, project } = t;
  const sent = vi.spyOn(FakeRunner.prototype, "send");
  onTestFinished(async () => { sent.mockRestore(); await backend.shutdown(); });
  const assistant = await backend.createAssistant({ permissionMode: "auto" });
  const memory = backend.getAssistantMemory(assistant.projectId);
  backend.changeAssistantMemory(memory.version, { action: "save", id: null,
    note: { category: "Holds", text: "Assistant-only marker", projectId: null, threadId: null, when: "", why: "" },
  }, assistant.projectId);
  backend.sendUserMessage(assistant.id, "Hello");
  await waitFor(() => t.results(assistant.id).length === 1, "assistant ready");
  expect(sent.mock.calls[0][0].preferences).toContain("Assistant-only marker");
  sent.mockClear();

  const role = backend.createTemplate(input({ kind: "role", text: "Compare sources.", workspace: "local", effort: "high" }));
  const mcp = nimisMcp(backend, assistant.id);
  const call = async (name: "current_thread" | "create_thread", args: Record<string, unknown>) => {
    const result = await mcp.call(name, args);
    const part = result.content[0];
    if (result.isError || part.type !== "text") throw new Error(JSON.stringify(result));
    return JSON.parse(part.text);
  };
  const preview = await call("current_thread", { roleProject: project.id });
  expect(preview.access).toContain("Assistant memory is not included automatically");
  const launch = async (prompt: string) => {
    const worker = await call("create_thread", { roleId: role.id, project: project.id, prompt, watch: [] });
    const { roleId, provider, model, workspace, effort, permissionMode } = preview.roles[0];
    expect(worker).toMatchObject({ roleId, provider, model, workspace, effort, permissionMode, access: preview.access });
    await waitFor(() => t.results(worker.id).length === 1, "worker response");
    return t.thread(worker.id)!;
  };
  const first = await launch("Caller context Alpha");
  const second = await launch("Caller context Beta");
  expect(first.id).not.toBe(second.id);
  expect(first.sessionId).not.toBe(second.sessionId);
  backend.sendUserMessage(first.id, "Continue Alpha");
  await waitFor(() => t.results(first.id).length === 2, "follow-up");
  expect(sent.mock.calls).toHaveLength(3);
  const [[a, one], [b, two], [follow, three]] = sent.mock.calls;
  expect(a.text).toContain("Compare sources.\n\nCaller context Alpha");
  expect(b.text).toContain("Compare sources.\n\nCaller context Beta");
  expect(JSON.stringify([a, follow])).not.toMatch(/Beta|Assistant-only marker/);
  expect(JSON.stringify(b)).not.toMatch(/Alpha|Assistant-only marker/);
  expect((await readFakeTranscript(t.thread(first.id)!)).received).toEqual(new Set([one, three]));
  expect((await readFakeTranscript(t.thread(second.id)!)).received).toEqual(new Set([two]));
});

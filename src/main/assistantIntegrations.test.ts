import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeBackend, makeProject } from "../test/helpers";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import { createHandlers } from "./api";
import type { ApproveIntegration } from "./assistantIntegrations";

const approve: ApproveIntegration = async () => true;
const endpoint = "https://fixture.invalid/mcp";
const token = "fixture-secret";
const read = { name: "events", operation: "read", description: "Read events", shape: {} } as const;
const write = { ...read, name: "edit", operation: "write" } as const;

async function setup() {
  const t = await makeProject();
  const primary = await t.backend.createAssistant({ permissionMode: "default" });
  const { projectId: home, id } = primary;
  const service = t.backend.integrations;
  const account = { primaryId: id, assistantId: home, service: "calendar", accountId: "one", serverId: "local" };
  const register = () => service.accounts.register(account, endpoint, token, [read, write]);
  register();
  const get = () => service.getAssistantIntegrationAccess(home, id);
  const set = (revision: number, grants: string[], confirm: ApproveIntegration = approve) =>
    service.setAssistantIntegrationGrants(home, id, revision, grants, confirm);
  const [events, edit] = get().available;
  const caller = () => t.store.getThread(id);
  return { ...t, primary, home, id, service, account, register, get, set, eventsChoice: events, edit, caller };
}

afterEach(() => vi.unstubAllGlobals());

it("takes only live choices through a local approval and stores opaque IDs", async () => {
  const { backend, account, service, get, home, id, project, eventsChoice, edit, store } = await setup();
  const confirm = vi.fn(approve);
  const handlers = createHandlers(backend, {
    approveIntegration: confirm, pickDirectory: async () => null, openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}),
  });
  const save = (...grants: string[]) => handlers.setAssistantIntegrationGrants(home, id, 0, grants);
  expect(get()).toMatchObject({ revision: 0, grants: [], unavailable: 0, inheritedTools: "unrestricted" });
  expect(() => service.getAssistantIntegrationAccess(project.id, id)).toThrow();
  expect(() => service.getAssistantIntegrationAccess(home, "stale")).toThrow();
  await expect(save(edit.id, edit.id)).rejects.toThrow();
  await expect(save(crypto.randomUUID())).rejects.toThrow();
  await expect(save({ ...eventsChoice, operation: "write" } as never)).rejects.toThrow();
  await expect(service.setAssistantIntegrationGrants(home, id, 0, [edit.id])).rejects.toThrow();
  expect(confirm).not.toHaveBeenCalled();
  confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(save(eventsChoice.id, edit.id)).rejects.toThrow(/approved/);
  expect(get().grants).toEqual([]);
  await save(eventsChoice.id);
  expect(confirm).toHaveBeenLastCalledWith(home, id, eventsChoice);
  await expect(save(edit.id)).rejects.toThrow();
  expect(get().grants).toEqual([eventsChoice.id]);
  expect(store.getValue("integrationGrants:" + JSON.stringify([home, id]))).toEqual({ revision: 1, grants: [eventsChoice.id] });
  expect(JSON.stringify(get())).not.toContain(token);
  expect(JSON.stringify(get())).not.toContain(endpoint);
  expect(() => service.accounts.register({ ...account, accountId: token }, endpoint, token, [read])).toThrow();
  backend.shutdown();
});

it("invalidates pending approval and cached calls across reconnect with another valid account", async () => {
  const { service, account, register, get, set, eventsChoice, edit, backend, caller, project } = await setup();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  service.accounts.register({ ...account, accountId: "two" }, endpoint, "fixture-other", [read]);
  await set(0, [eventsChoice.id]);
  const worker = service.prepareWorker(caller, project.id);
  const [cached] = worker.tools(account);
  expect(worker.preview().effective).toEqual([eventsChoice]);
  expect(worker.dispatch().effective).toEqual([eventsChoice]);
  expect(worker.tools({ ...account, accountId: "two" })).toEqual([]);
  await expect(set(1, [edit.id], async () => {
    service.accounts.revoke(account);
    register();
    return true;
  })).rejects.toThrow();
  expect(get()).toMatchObject({ revision: 1, grants: [], unavailable: 1 });
  expect(worker.dispatch).toThrow();
  expect(await cached.run({})).toMatchObject({ isError: true });
  expect(fetch).not.toHaveBeenCalled();
  backend.shutdown();
});

it("rejects a stale approval, revoked and widened grants, caller changes and unsupported providers", async () => {
  const { service, account, set, eventsChoice, edit, backend, caller, project, primary } = await setup();
  let active = true;
  const context = () => active ? caller() : undefined;
  const worker = service.prepareWorker(context, project.id);
  expect(worker.preview().effective).toEqual([]);
  await expect(set(0, [edit.id], async () => {
    await set(0, [eventsChoice.id]);
    return true;
  })).rejects.toThrow();
  expect(worker.dispatch).toThrow();
  const restricted = service.prepareWorker(context, project.id, undefined, "restricted");
  expect(restricted.preview().blockedReason).toMatch(/cannot restrict/);
  expect(restricted.dispatch).toThrow(/inherited/);
  expect(() => restricted.tools(account)).toThrow();
  const allowed = service.prepareWorker(context, project.id);
  const [cached] = allowed.tools(account);
  active = false;
  expect(allowed.preview).toThrow();
  expect(allowed.dispatch).toThrow();
  expect(() => service.prepareWorker(() => ({ ...primary, assistant: false }), project.id)).toThrow();
  active = true;
  await set(1, []);
  await set(2, [eventsChoice.id]);
  expect(allowed.dispatch).toThrow();
  expect(await cached.run({})).toMatchObject({ isError: true });
  backend.shutdown();
});

it("caps plan roles, denies managed tools for lookup-only roles and rechecks the selected version", async () => {
  const { service, account, set, eventsChoice, edit, backend, caller, project } = await setup();
  await set(0, [eventsChoice.id, edit.id]);
  const role = backend.createTemplate({ kind: "role", name: "Research", projectId: project.id, text: "Read", workspace: null, permissionMode: "plan", model: null, effort: null });
  const worker = service.prepareWorker(caller, project.id, role);
  expect(worker.dispatch().effective).toEqual([eventsChoice]);
  const [cached] = worker.tools(account);
  const saved = backend.createTemplate({ ...role, name: "Lookup", nimisLookupOnly: true });
  const persisted = service.prepareWorker(caller, project.id, saved);
  expect(persisted.preview()).toMatchObject({ lookupOnly: true, effective: [] });
  expect(persisted.dispatch()).toEqual({ lookupOnly: true, effective: [] });
  expect(persisted.tools(account)).toEqual([]);
  backend.updateTemplate(saved.id, { nimisLookupOnly: false });
  expect(persisted.dispatch).toThrow();
  expect(() => service.prepareWorker(caller, project.id, saved)).toThrow();
  const roles = vi.spyOn(backend, "workerRoles");
  const lookup = { ...role, nimisLookupOnly: true };
  roles.mockReturnValue([lookup]);
  const limited = service.prepareWorker(caller, project.id, role);
  expect(limited.preview()).toMatchObject({ lookupOnly: true, effective: [] });
  expect(limited.tools(account)).toEqual([]);
  roles.mockReturnValue([role]);
  expect(limited.dispatch).toThrow();
  roles.mockReturnValue([{ ...role, updatedAt: role.updatedAt + 1 }]);
  expect(worker.dispatch).toThrow();
  expect(await cached.run({})).toMatchObject({ isError: true });
  backend.shutdown();
});

it("requires fresh approval after restart or primary replacement", async () => {
  const { dir, home, id, account, set, eventsChoice, backend } = await setup();
  await set(0, [eventsChoice.id]);
  backend.shutdown();
  const next = await makeBackend(dir);
  const access = next.backend.integrations;
  access.accounts.register(account, endpoint, token, [read]);
  expect(access.getAssistantIntegrationAccess(home, id)).toMatchObject({ grants: [], unavailable: 1 });
  await next.backend.manageAssistant(id, "delete");
  const replacement = await next.backend.createAssistant({});
  expect(access.getAssistantIntegrationAccess(home, replacement.id)).toMatchObject({ available: [], grants: [] });
  expect(() => access.getAssistantIntegrationAccess(home, id)).toThrow();
  expect(() => access.accounts.register(account, endpoint, token, [read])).toThrow();
  access.accounts.register({ ...account, primaryId: replacement.id }, endpoint, token, [read]);
  const fresh = access.getAssistantIntegrationAccess(home, replacement.id);
  expect(fresh.grants).toEqual([]);
  expect(fresh.available[0].id).not.toBe(eventsChoice.id);
  expect((await access.setAssistantIntegrationGrants(home, replacement.id, 0, [fresh.available[0].id], approve)).grants).toEqual([fresh.available[0].id]);
  next.backend.shutdown();
});

it("caps a plan caller without a role and invalidates cached writes before transport", async () => {
  const { backend, id, service, caller, project, account, set, eventsChoice, edit } = await setup();
  await set(0, [eventsChoice.id, edit.id]);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const before = service.prepareWorker(caller, project.id);
  const cached = before.tools(account).find(t => t.name === write.name)!;
  await backend.setPermissionMode(id, "plan");
  expect(before.dispatch).toThrow();
  expect(await cached.run({})).toMatchObject({ isError: true });
  expect(fetch).not.toHaveBeenCalled();
  const plan = service.prepareWorker(caller, project.id);
  expect(plan.preview().effective).toEqual([eventsChoice]);
  expect(plan.dispatch().effective).toEqual([eventsChoice]);
  expect(plan.tools(account).map(t => t.name)).toEqual([read.name]);
  await backend.setPermissionMode(id, "default");
  expect(before.dispatch).toThrow();
  expect(await cached.run({})).toMatchObject({ isError: true });
  expect(fetch).not.toHaveBeenCalled();
  expect(service.prepareWorker(caller, project.id).dispatch().effective).toHaveLength(2);
  backend.shutdown();
});

it.each([{ nimisLookupOnly: true }, { privacy: "private" }, { privacy: "incognito" }, { privacy: "unknown" }])(
  "denies an authenticated caller becoming restricted %j despite an ordinary stored primary", async restriction => {
    const { backend, service, primary, project, account, set, eventsChoice } = await setup();
    await set(0, [eventsChoice.id]);
    let current = primary;
    const prepare = () => service.prepareWorker(() => current, project.id);
    const worker = prepare();
    const [cached] = worker.tools(account);
    current = { ...primary, ...restriction } as typeof primary;
    expect(prepare).toThrow();
    expect(worker.preview).toThrow();
    expect(worker.dispatch).toThrow();
    expect(await cached.run({})).toMatchObject({ isError: true });
    backend.shutdown();
  },
);

it("rechecks the primary and permission mode after local confirmation", async () => {
  const { backend, id, set, get, eventsChoice } = await setup();
  await expect(set(0, [eventsChoice.id], async () => {
    await backend.setPermissionMode(id, "plan");
    await backend.setPermissionMode(id, "default");
    return true;
  })).rejects.toThrow(/unavailable/);
  expect(get().grants).toEqual([]);
  await expect(set(0, [eventsChoice.id], async () => {
    await backend.manageAssistant(id, "delete");
    await backend.createAssistant({});
    return true;
  })).rejects.toThrow(/unavailable/);
  backend.shutdown();
});

it("rejects unknown permission modes in either the selected role or the stored caller", async () => {
  const { backend, service, project, caller, store, id, set, edit } = await setup();
  await set(0, [edit.id]);
  const role = backend.createTemplate({ kind: "role", name: "Check", projectId: project.id, text: "Check", workspace: null, permissionMode: null, model: null, effort: null });
  vi.spyOn(backend, "workerRoles").mockReturnValue([{ ...role, permissionMode: "unknown" as never }]);
  expect(() => service.prepareWorker(caller, project.id, role)).toThrow();
  const worker = service.prepareWorker(caller, project.id);
  store.updateThread(id, { permissionMode: "unknown" as never });
  expect(worker.dispatch).toThrow();
  expect(() => service.prepareWorker(caller, project.id)).toThrow();
  backend.shutdown();
});

it("keeps a private home and its primary out of grants, registration and worker previews", async () => {
  const { backend, store, dir, service, caller, account, primary, get, eventsChoice } = await setup();
  const home = store.insertProject({
    id: "hidden", name: "Hidden", path: join(dir, "hidden"), assistant: true, setupScript: "", createdAt: 1,
  });
  const local = store.insertThread({ ...primary, id: "local", projectId: home.id, cwd: home.path, privacy: "private" });
  expect(store.isPrivateHome(home.id)).toBe(true);
  expect(store.isLocalOnly(local.id)).toBe(true);
  expect(() => service.getAssistantIntegrationAccess(home.id, local.id)).toThrow(/unavailable/);
  await expect(service.setAssistantIntegrationGrants(home.id, local.id, 0, [eventsChoice.id], approve)).rejects.toThrow(/unavailable/);
  expect(() => service.accounts.register({ ...account, assistantId: home.id, primaryId: local.id }, endpoint, token, [read])).toThrow();
  expect(() => service.prepareWorker(() => local, home.id)).toThrow();
  expect(service.prepareWorker(caller, home.id).preview).toThrow();
  expect(get().grants).toEqual([]);
  backend.shutdown();
});

it("invalidates pending access on pause and allows revocation without prompting while disabled", async () => {
  const { backend, id, service, caller, project, account, set, get, eventsChoice, edit } = await setup();
  await set(0, [eventsChoice.id]);
  const worker = service.prepareWorker(caller, project.id);
  const [cached] = worker.tools(account);
  await expect(set(1, [eventsChoice.id, edit.id], async () => {
    await backend.manageAssistant(id, "disable");
    await backend.manageAssistant(id, "enable");
    return true;
  })).rejects.toThrow(/unavailable/);
  expect(worker.dispatch).toThrow();
  expect(await cached.run({})).toMatchObject({ isError: true });
  expect(get().grants).toEqual([eventsChoice.id]);
  await backend.manageAssistant(id, "disable");
  const confirm = vi.fn(approve);
  await expect(set(1, [edit.id], confirm)).rejects.toThrow(/unavailable/);
  expect((await set(1, [], confirm)).grants).toEqual([]);
  expect(confirm).not.toHaveBeenCalled();
  backend.shutdown();
});

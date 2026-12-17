import { afterEach, expect, it, vi } from "vitest";
import { makeBackend, makeProject } from "../test/helpers";
import { createHandlers } from "./api";
import { FakeSpeech } from "../sandbox/fakeSpeech";
import type { ApproveCalendar } from "./assistantIntegrations";

const input = { server: "calendar.invalid", accountId: "work", token: "fixture-private" };
const endpoint = "https://calendar.invalid/mcp";
const args = { start: "2026-12-01T12:00:00Z", end: "2026-12-01T13:00:00Z" };

async function setup() {
  const t = await makeProject();
  const primary = await t.backend.createAssistant({});
  const { projectId: home, id } = primary;
  const service = t.backend.integrations;
  const account = { assistantId: home, service: "calendar", serverId: input.server, accountId: input.accountId };
  const approved = vi.fn<ApproveCalendar>(async () => true);
  const api = createHandlers(t.backend, {
    approveCalendar: approved, approveIntegration: async () => true, pickDirectory: vi.fn(), openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}),
  });
  const get = () => service.getAssistantIntegrationAccess(home, id);
  const connect = (data = input, attempt = crypto.randomUUID()) =>
    service.connectCalendar(home, id, get().revision, attempt, data, approved);
  const set = (...ids: string[]) => service.setAssistantIntegrationGrants(home, id, get().revision, ids, async () => true);
  const worker = () => service.prepareWorker(() => t.store.getThread(id), t.project.id);
  const hooks = { service: "calendar", changed: false, next: [] as string[], listed: ["free_busy", "events", "create_event", "other"], before: (_name: string) => {} };
  const calls: string[] = [];
  const http = vi.fn(async (url: string, init: RequestInit) => {
    const { method, id, params } = JSON.parse(String(init.body));
    const name = method === "tools/call" ? params.name : method;
    calls.push(name);
    hooks.before(name);
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    const other = new Headers(init.headers).get("Authorization") === "Bearer fixture-other";
    const accountId = other || hooks.changed ? "other" : "work";
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} } }
      : method === "tools/list"
        ? { nextCursor: hooks.next.length && !params.cursor ? "next" : undefined,
            tools: (params.cursor === "next" ? hooks.next : hooks.listed).map(name => ({ name, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } })) }
        : { content: [{ type: "text", text: "Example title" }], structuredContent: name === "account_info"
          ? { service: hooks.service, accountId } : { busy: [{ ...args, title: "Example title" }] } };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  vi.stubGlobal("fetch", http);
  return { ...t, home, id, account, approved, service, api, get, connect, set, worker, hooks, calls, http };
}

afterEach(() => vi.unstubAllGlobals());

it("binds local confirmation to one destination and checks the reported identity before every operation", async () => {
  const t = await setup();
  await t.api.connectAssistantCalendar(t.home, t.id, 0, crypto.randomUUID(), { ...input, server: input.server + ":443" });
  expect(t.approved).toHaveBeenCalledWith(t.home, t.id, endpoint, input.accountId, "calendar");
  expect(t.calls).toEqual(["initialize", "notifications/initialized", "account_info", "tools/list"]);
  expect(t.get().available.map(c => c.operation)).toEqual(["availability", "read", "write"]);
  expect(JSON.stringify(t.get())).not.toContain(input.token);
  expect(t.worker().tools(t.account)).toEqual([]);
  const [free, read, write] = t.get().available;
  for (const choice of [free, read, write]) {
    await t.set(choice.id);
    const tools = t.worker().tools(t.account);
    expect(tools.map(tool => tool.name)).toEqual([choice.tool]);
    expect(tools[0].readOnly).toBe(choice !== write);
    const result = await tools[0].run(choice === write ? { ...args, title: "Demo" } : args);
    expect(result.isError).toBeFalsy();
    expect(t.calls.slice(-2)).toEqual(["account_info", choice.tool]);
    expect(JSON.stringify(result).includes("Example title")).toBe(choice !== free);
  }
  expect(JSON.stringify(t.store.getValue("integrationGrants:" + JSON.stringify([t.home, t.id])))).not.toContain(input.token);
  const [cached] = t.worker().tools(t.account);
  t.hooks.changed = true;
  expect(await cached.run({ ...args, title: "Do not write" })).toMatchObject({ isError: true });
  expect(t.calls.at(-1)).toBe("account_info");
  expect(t.calls.filter(name => name === "create_event")).toHaveLength(1);
  for (const [url, init] of t.http.mock.calls) {
    expect(url).toBe(endpoint);
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + input.token);
    expect(init.body).not.toContain(input.token);
  }
  t.backend.shutdown();
});

it("disconnects only the selected registration and rejects stale disconnect after reconnect", async () => {
  const t = await setup();
  const [first] = (await t.connect()).available;
  const second = (await t.connect({ ...input, accountId: "other", token: "fixture-other" })).available[3];
  const saved = await t.set(first.id, second.id);
  const [cached] = t.worker().tools(t.account);
  await t.api.disconnectAssistantCalendar(t.home, t.id, saved.revision, first.id);
  expect(t.get().grants).toEqual([second.id]);
  const count = t.calls.length;
  expect(await cached.run(args)).toMatchObject({ isError: true });
  expect(t.worker().tools(t.account)).toEqual([]);
  expect(t.calls).toHaveLength(count);
  expect(t.worker().tools({ ...t.account, accountId: "other" })).toHaveLength(1);
  await t.connect();
  expect(t.get().grants).toEqual([second.id]);
  expect(() => t.service.disconnectCalendar(t.home, t.id, t.get().revision, first.id)).toThrow();
  expect(t.get().available).toHaveLength(6);
  t.backend.shutdown();
});

it("sends nothing for unsafe destinations, missing local authority or stale approval", async () => {
  const t = await setup();
  for (const server of ["http://server.invalid", "server.invalid/path", "a@b", "host?key", "host#user", input.token, "host:99999"]) {
    await expect(t.connect({ ...input, server })).rejects.toThrow();
  }
  await expect(t.connect({ ...input, server: "UPPER-SECRET.invalid", token: "UPPER-SECRET" })).rejects.toThrow();
  await expect(t.service.connectCalendar(t.home, t.id, 0, crypto.randomUUID(), input)).rejects.toThrow();
  await expect(t.service.connectCalendar(t.home, "wrong", 0, crypto.randomUUID(), input, t.approved)).rejects.toThrow();
  expect(t.approved).not.toHaveBeenCalled();
  t.approved.mockResolvedValueOnce(false);
  await expect(t.connect()).rejects.toThrow();
  t.approved.mockImplementationOnce(async () => { await t.set(); return true; });
  await expect(t.connect()).rejects.toThrow();
  t.approved.mockImplementationOnce(async () => {
    await t.backend.manageAssistant(t.id, "disable");
    await t.backend.manageAssistant(t.id, "enable");
    return true;
  });
  await expect(t.connect()).rejects.toThrow();
  expect(t.http).not.toHaveBeenCalled();
  t.backend.shutdown();
});

it("refuses redirects, wrong accounts, unsupported tools and transport errors without returning diagnostics", async () => {
  const t = await setup();
  t.http.mockResolvedValueOnce(Response.redirect("https://elsewhere.invalid/"));
  await expect(t.connect()).rejects.toThrow(/failed/);
  expect(t.http).toHaveBeenCalledOnce();
  t.http.mockRejectedValueOnce(new Error(input.token));
  await expect(t.connect()).rejects.toThrow(/^Managed connection failed or was cancelled\. Check the account, token and server compatibility\.$/);
  t.hooks.changed = true;
  await expect(t.connect()).rejects.toThrow();
  expect(t.calls.at(-1)).toBe("account_info");
  t.hooks.changed = false;
  t.hooks.listed = ["unknown"];
  await expect(t.connect()).rejects.toThrow();
  expect(t.get().available).toEqual([]);
  t.backend.shutdown();
});

it("cancels a profile switch before sending a token or accepting an in-flight result", async () => {
  const t = await setup();
  const attempt = crypto.randomUUID();
  t.approved.mockImplementationOnce(async () => {
    await t.api.cancelAssistantCalendarConnection(t.id, attempt);
    return true;
  });
  await expect(t.connect(input, attempt)).rejects.toThrow();
  expect(t.http).not.toHaveBeenCalled();
  const next = crypto.randomUUID();
  t.hooks.before = name => {
    if (name === "account_info") t.service.cancelCalendarConnection(t.id, next);
  };
  await expect(t.connect(input, next)).rejects.toThrow();
  expect(t.calls.at(-1)).toBe("account_info");
  expect(t.get().available).toEqual([]);
  t.backend.shutdown();
});

it("checks later tool pages and excludes duplicate operations across pages", async () => {
  const t = await setup();
  t.hooks.listed = ["unrelated", "create_event"];
  t.hooks.next = ["create_event", "free_busy"];
  const access = await t.connect();
  expect(t.calls.slice(-2)).toEqual(["tools/list", "tools/list"]);
  expect(access.available.map(c => c.tool)).toEqual(["free_busy"]);
  t.backend.shutdown();
});

it("never dispatches a write revoked during the identity check", async () => {
  const t = await setup();
  const choice = (await t.connect()).available.find(c => c.operation === "write")!;
  const { revision } = await t.set(choice.id);
  const [cached] = t.worker().tools(t.account);
  t.hooks.before = name => {
    if (name === "account_info") t.service.disconnectCalendar(t.home, t.id, revision, choice.id);
  };
  expect(await cached.run({ ...args, title: "Revoked" })).toMatchObject({ isError: true });
  expect(t.calls.at(-1)).toBe("account_info");
  expect(t.get().available).toEqual([]);
  t.backend.shutdown();
});

it("keeps two selected assistant profiles separate on the same calendar server", async () => {
  const t = await setup();
  const other = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" } });
  const [first] = (await t.connect()).available;
  await t.set(first.id);
  const second = await t.service.connectCalendar(other.projectId, other.id, 0, crypto.randomUUID(),
    { ...input, accountId: "other", token: "fixture-other" }, t.approved);
  expect(second.available.every(c => c.accountId === "other")).toBe(true);
  expect(second.grants).toEqual([]);
  await expect(t.service.setAssistantIntegrationGrants(other.projectId, other.id, second.revision, [first.id], async () => true)).rejects.toThrow();
  expect(() => t.service.disconnectCalendar(other.projectId, t.id, second.revision, first.id)).toThrow();
  t.service.disconnectCalendar(other.projectId, other.id, second.revision, second.available[0].id);
  expect(t.get().grants).toEqual([first.id]);
  expect(t.worker().tools(t.account)).toHaveLength(1);
  t.backend.shutdown();
});

it("denies private storage homes without consulting a calendar server or changing ordinary settings", async () => {
  const t = await setup();
  const hidden = t.store.createPrivateAssistant("Private", "claude", "claude-haiku-5-5");
  const before = t.get();
  const home = hidden.projectId;
  expect(() => t.service.getAssistantIntegrationAccess(home, hidden.id)).toThrow();
  await expect(t.service.connectCalendar(home, hidden.id, 0, crypto.randomUUID(), input, t.approved)).rejects.toThrow();
  await expect(t.service.setAssistantIntegrationGrants(home, hidden.id, 0, [], async () => true)).rejects.toThrow();
  expect(() => t.service.disconnectCalendar(home, hidden.id, 0, "missing")).toThrow();
  expect(() => t.backend.getAssistantBrowserProfile(home, hidden.id)).toThrow();
  await expect(t.backend.setAssistantBrowserProfile(home, hidden.id, 0, "alternate")).rejects.toThrow();
  expect(t.approved).not.toHaveBeenCalled();
  expect(t.http).not.toHaveBeenCalled();
  expect(t.get()).toEqual(before);
  await t.backend.shutdown();
});

it("clears expired grants after restart without reconnecting or reviving old schedules", async () => {
  const t = await setup();
  const owner = t.store.getThread(t.id)!;
  const task = {
    projectId: t.project.id, name: "Example", prompt: "Example", threadId: null, workspace: "local",
    when: { kind: "once", at: Date.now() + 3_600_000 },
    model: "claude-haiku-5-5", permissionMode: owner.permissionMode, effort: "low",
    route: { assistantId: t.home, primaryId: t.id, provider: owner.provider, targetMode: null, delivery: "assistant", condition: "ready" },
  } as const;
  const old = t.backend.createSchedule(task);
  const connected = await t.connect();
  expect(() => t.backend.updateSchedule(old.id, task)).toThrow(/access changed/);
  const saved = await t.set(connected.available[0].id);
  await t.backend.shutdown();
  t.http.mockClear();
  const { backend } = await makeBackend(t.dir, { backend: { scheduleTimer: false } });
  const access = backend.integrations.getAssistantIntegrationAccess(t.home, t.id);
  expect(access).toMatchObject({ grants: [], unavailable: 1, revision: saved.revision });
  expect(() => backend.createSchedule(task)).toThrow(/integration access/);
  const approve = vi.fn(async () => true);
  const cleared = await backend.integrations.setAssistantIntegrationGrants(t.home, t.id, access.revision, access.grants, approve);
  expect(cleared).toMatchObject({ grants: [], unavailable: 0, revision: access.revision + 1 });
  expect(() => backend.updateSchedule(old.id, task)).toThrow(/access changed/);
  expect(backend.createSchedule(task).id).not.toBe(old.id);
  expect(approve).not.toHaveBeenCalled();
  expect(t.http).not.toHaveBeenCalled();
  await backend.shutdown();
});

it("keeps custom tools write-only in policy regardless of hints, names or calendar grants", async () => {
  const t = await setup();
  const [events] = (await t.connect()).available.filter(c => c.tool === "events");
  await t.set(events.id);
  t.hooks.service = "custom";
  t.hooks.listed = ["events", "read_document", "unselected"];
  const connect = () => t.api.connectAssistantCalendar(t.home, t.id, t.get().revision, crypto.randomUUID(),
    { ...input, customTools: ["events", "read_document"] });
  const access = await connect() as ReturnType<typeof t.get>;
  expect(t.approved).toHaveBeenLastCalledWith(t.home, t.id, endpoint, input.accountId, "custom");
  const choices = access.available.filter(c => c.service === "custom");
  expect(choices.map(c => [c.tool, c.operation])).toEqual([["events", "write"], ["read_document", "write"]]);
  expect(access.workerChoices).toEqual([events.id]);
  const account = { ...t.account, service: "custom" };
  expect(t.worker().tools(account)).toEqual([]);
  const granted = await t.api.setAssistantIntegrationGrants(t.home, t.id, access.revision, [choices[1].id]) as ReturnType<typeof t.get>;
  expect(granted.workerChoices).toEqual([choices[1].id]);
  expect(t.worker().tools(t.account)).toEqual([]);
  expect(t.worker().tools({ ...account, accountId: "other" })).toEqual([]);
  const [cached] = t.worker().tools(account);
  expect(cached.readOnly).toBe(false);
  t.http.mockClear();
  expect(await cached.run({ input: 42 })).toMatchObject({ isError: true });
  expect(await cached.run({ input: "example", accountId: "other" })).toMatchObject({ isError: true });
  expect(t.http).not.toHaveBeenCalled();
  expect((await cached.run({ input: "example" })).isError).toBeFalsy();
  expect(JSON.parse(String(t.http.mock.calls.at(-1)![1].body)).params.arguments).toEqual({ input: "example" });
  expect(t.calls.slice(-2)).toEqual(["account_info", "read_document"]);
  t.hooks.service = "documents";
  expect(await cached.run({ input: "example" })).toMatchObject({ isError: true });
  expect(t.calls.at(-1)).toBe("account_info");
  t.hooks.service = "custom";
  await t.backend.setPermissionMode(t.id, "plan");
  expect(t.service.settingsAccess(t.home, t.id).workerChoices).toEqual([]);
  expect(t.worker().tools(account)).toEqual([]);
  await t.backend.setPermissionMode(t.id, "default");
  const [beforeDisconnect] = t.worker().tools(account);
  await t.api.disconnectAssistantCalendar(t.home, t.id, granted.revision, choices[1].id);
  const next = await connect() as ReturnType<typeof t.get>;
  expect(next.workerChoices).toEqual([]);
  expect(next.available.some(c => c.id === choices[1].id)).toBe(false);
  t.http.mockClear();
  expect(await beforeDisconnect.run({ input: "example" })).toMatchObject({ isError: true });
  expect(t.http).not.toHaveBeenCalled();
  await t.backend.shutdown();
});

it("rejects ambiguous, missing or unsafe custom tools without partially registering", async () => {
  const t = await setup();
  const connect = (customTools: string[]) => t.api.connectAssistantCalendar(t.home, t.id, 0, crypto.randomUUID(),
    { ...input, customTools });
  for (const names of [[], ["account_info"], ["events", "events"], ["a.b"], [input.token]]) {
    await expect(connect(names)).rejects.toThrow();
  }
  expect(t.approved).not.toHaveBeenCalled();
  expect(t.http).not.toHaveBeenCalled();
  await expect(connect(["events"])).rejects.toThrow();
  t.hooks.service = "custom";
  await expect(connect(["events", "missing"])).rejects.toThrow();
  t.hooks.next = ["events"];
  await expect(connect(["events"])).rejects.toThrow();
  expect(t.get().available).toEqual([]);
  await t.backend.shutdown();
});

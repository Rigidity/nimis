import { z } from "zod";
import { afterEach, expect, it, vi } from "vitest";
import { makeBackend, makeProject, waitFor, legacyPrivateAssistant } from "../test/helpers";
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
    pickDirectory: vi.fn(), openPath: vi.fn(), launch: vi.fn(), speech: new FakeSpeech(() => {}),
  });
  const get = () => service.settingsAccess(home, id);
  const connect = (data = input, attempt = crypto.randomUUID()) =>
    service.connectCalendar(home, id, get().revision, attempt, data, approved);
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
  return { ...t, home, id, account, approved, service, api, get, connect, hooks, calls, http };
}

afterEach(() => vi.unstubAllGlobals());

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
  t.approved.mockImplementationOnce(async () => {
    await t.backend.manageAssistant(t.id, "disable");
    await t.backend.manageAssistant(t.id, "enable");
    return true;
  });
  await expect(t.connect()).rejects.toThrow();
  t.approved.mockImplementationOnce(async () => {
    const { permissionMode } = t.store.getThread(t.id)!;
    await t.backend.setPermissionMode(t.id, permissionMode === "plan" ? "auto" : "plan");
    await t.backend.setPermissionMode(t.id, permissionMode);
    return true;
  });
  await expect(t.connect()).rejects.toThrow();
  expect(t.http).not.toHaveBeenCalled();
  t.backend.shutdown();
});

it("refuses redirects, wrong accounts and transport errors without returning diagnostics", async () => {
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
  expect(t.get().available).toEqual([]);
  t.backend.shutdown();
});

it("connects through the API only after the user confirms it in Nimis", async () => {
  const t = await setup();
  await expect(t.api.connectAssistantCalendar(t.home, t.id, t.get().revision, crypto.randomUUID(), input)).rejects.toThrow();
  for (const confirmed of [false, "true", 1, null]) {
    await expect(t.api.connectAssistantCalendar(t.home, t.id, t.get().revision, crypto.randomUUID(), { ...input, confirmed } as unknown as typeof input)).rejects.toThrow();
  }
  expect(t.http).not.toHaveBeenCalled();
  const { available } = await t.api.connectAssistantCalendar(t.home, t.id, t.get().revision, crypto.randomUUID(), { ...input, confirmed: true }) as { available: unknown[] };
  expect(available).toMatchObject([{ service: "calendar", accountId: input.accountId, serverId: input.server }]);
  expect(JSON.stringify(t.get())).not.toContain(input.token);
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

it("denies private storage homes without consulting a calendar server or changing ordinary settings", async () => {
  const t = await setup();
  const hidden = legacyPrivateAssistant(t.store, "Private");
  const before = t.get();
  const home = hidden.projectId;
  expect(() => t.service.settingsAccess(home, hidden.id)).toThrow();
  await expect(t.service.connectCalendar(home, hidden.id, 0, crypto.randomUUID(), input, t.approved)).rejects.toThrow();
  expect(() => t.service.disconnectCalendar(home, hidden.id, 0, "missing")).toThrow();
  expect(() => t.backend.getAssistantBrowserProfile(home, hidden.id)).toThrow();
  await expect(t.backend.setAssistantBrowserProfile(home, hidden.id, 0, "alternate")).rejects.toThrow();
  expect(t.approved).not.toHaveBeenCalled();
  expect(t.http).not.toHaveBeenCalled();
  expect(t.get()).toEqual(before);
  await t.backend.shutdown();
});

it.each(["claude", "codex"] as const)("provides exact live destinations to direct and delegated %s sessions", async provider => {
  const t = await setup();
  await t.backend.updateSettings({ providers: ["claude", "codex"] });
  const other = await t.backend.createAssistant({ profile: { name: "Second", instructions: "" }, provider });
  const [first] = (await t.connect()).available;
  const [second] = (await t.service.connectCalendar(other.projectId, other.id, 0, crypto.randomUUID(),
    { ...input, accountId: "other", token: "fixture-other" }, t.approved)).available;
  expect(() => t.service.disconnectCalendar(other.projectId, other.id, 1, first.id)).toThrow();
  const settings = [t.get(), t.service.settingsAccess(other.projectId, other.id)];
  expect(settings).toEqual([{ revision: 1, available: [first] }, { revision: 1, available: [second] }]);
  for (const token of [input.token, "fixture-other"]) expect(JSON.stringify(settings)).not.toContain(token);
  expect(t.approved).toHaveBeenCalledWith(t.home, t.id, endpoint, input.accountId, "calendar");
  t.backend.sendUserMessage(other.id, "Check a calendar");
  await waitFor(() => t.runners.length > 0 && t.statusOf(other.id) === "idle", "primary");
  const direct = t.runners.at(-1)!["hooks"].linked!;
  const worker = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "Check a calendar", provider }, other.id);
  await waitFor(() => t.runners.length > 1 && t.statusOf(worker.id) === "idle", "worker");
  const delegated = t.runners.at(-1)!["hooks"].linked!;
  const ordinary = await t.backend.createThread({ projectId: t.project.id, workspace: "local", prompt: "Check a calendar", provider });
  await waitFor(() => t.runners.length > 2 && t.statusOf(ordinary.id) === "idle", "ordinary");
  const standalone = t.runners.at(-1)!["hooks"].linked!;
  const catalog = (session: typeof direct) => session.tools.map(({ shape, run, ...metadata }) => ({
    ...metadata, schema: z.toJSONSchema(z.object(shape)),
  }));
  expect(catalog(delegated)).toEqual(catalog(direct));
  expect(delegated.instructions).toBe(direct.instructions);
  expect(catalog(standalone)).toEqual(catalog(direct));
  for (const session of [direct, delegated, standalone]) {
    expect(session.tools.map(tool => tool.name)).toEqual(["list_accounts", "list_tools", "call_tool"]);
    const [accounts, list, call] = session.tools;
    const result = await accounts.run({});
    expect(result.isError).toBeFalsy();
    const destinations = JSON.parse((result.content[0] as {text: string}).text);
    expect(destinations).toEqual([{ ...first, identity: "server reported", home: t.home, fromOrigin: false }, { ...second, identity: "server reported", home: other.projectId, fromOrigin: session !== standalone }]);
    expect(JSON.stringify(result)).not.toContain(input.token);
    t.hooks.next = ["arbitrary.new_tool"];
    // Both of the server's pages, read in one session after checking whose it is.
    const listed = JSON.stringify(await list.run({ connection: first.id }));
    for (const name of [...t.hooks.listed, "arbitrary.new_tool"]) expect(listed).toContain(name);
    expect(t.calls.slice(-3)).toEqual(["account_info", "tools/list", "tools/list"]);
    // The server's own cursor, which Nimis never hands out.
    const sent = t.calls.length;
    expect(await list.run({ connection: first.id, cursor: "next" })).toMatchObject({ isError: true });
    expect(t.calls).toHaveLength(sent);
    for (const [connection, token] of [[second.id, "fixture-other"], [first.id, input.token]]) {
      const args = { nested: { value: [1, "text"] } };
      expect((await call.run({ connection, tool: "arbitrary.new_tool", arguments: JSON.stringify(args) })).isError).toBeFalsy();
      const [url, init] = t.http.mock.calls.at(-1)!;
      expect(url).toBe(endpoint);
      expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + token);
      expect(JSON.parse(String(init.body)).params).toEqual({ name: "arbitrary.new_tool", arguments: args });
      expect(t.calls.slice(-2)).toEqual(["account_info", "arbitrary.new_tool"]);
    }
  }
  const call = delegated.tools[2];
  const request = { connection: first.id, tool: "create_event", arguments: "{}" };
  t.hooks.changed = true;
  expect((await call.run(request)).isError).toBe(true);
  expect(t.calls.at(-1)).toBe("account_info");
  t.hooks.changed = false;
  t.hooks.before = name => {
    if (name === "account_info") t.service.disconnectCalendar(t.home, t.id, t.get().revision, first.id);
  };
  expect((await call.run(request)).isError).toBe(true);
  expect(t.calls.at(-1)).toBe("account_info");
  t.hooks.before = () => {};
  const [replacement] = (await t.connect()).available;
  expect(replacement.id).not.toBe(first.id);
  expect(() => t.service.disconnectCalendar(t.home, t.id, t.get().revision, first.id)).toThrow();
  t.http.mockClear();
  expect((await call.run(request)).isError).toBe(true);
  expect(t.http).not.toHaveBeenCalled();
  await t.backend.manageAssistant(t.id, "delete");
  await t.backend.createAssistant({});
  expect((await call.run({ ...request, connection: replacement.id })).isError).toBe(true);
  expect(t.http).not.toHaveBeenCalled();
  expect((await call.run({ ...request, connection: second.id })).isError).toBeFalsy();
  await t.backend.shutdown();
});

it("supports a dedicated authenticated server without account_info and forgets credentials on restart", async () => {
  const t = await setup();
  const [account] = (await t.service.connectCalendar(t.home, t.id, 0, crypto.randomUUID(),
    { ...input, tokenScoped: true }, t.approved)).available;
  const call = t.service.server(t.id, () => true)!.tools[2];
  expect((await call.run({ connection: account.id, tool: "read_document", arguments: "{}" })).isError).toBeFalsy();
  expect(t.calls).not.toContain("account_info");
  expect(t.calls).toContain("tools/list");
  expect(t.calls).toContain("read_document");
  expect(t.approved).toHaveBeenCalledWith(t.home, t.id, endpoint, input.accountId, "custom");
  await t.backend.shutdown();
  const { backend } = await makeBackend(t.dir);
  expect(backend.integrations.settingsAccess(t.home, t.id).available).toEqual([]);
  await backend.shutdown();
});

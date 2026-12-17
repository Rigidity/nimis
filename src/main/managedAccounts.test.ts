import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IntegrationPolicy } from "./integrationAccess";
import { makeProject, waitFor } from "../test/helpers";
import { ManagedAccounts, roleIntegrationPolicy, type AccountKey } from "./managedAccounts";

const busy = [{ start: "2026-01-12T09:00:00Z", end: "2026-01-12T10:00:00Z" }];
const endpoint = "https://calendar.invalid/mcp";
const first = { primaryId: "home-a", assistantId: "home-a", service: "calendar", accountId: "work", serverId: "custom" };
const second = { ...first, primaryId: "home-b", assistantId: "home-b", accountId: "personal" };
const free = { name: "free_busy", operation: "availability", description: "Check availability", shape: { day: z.string() } } as const;
const events = { ...free, name: "events", operation: "read" } as const;
const edit = { ...free, name: "edit", operation: "write" } as const;

function policy(account: AccountKey): IntegrationPolicy {
  return {
    assistantId: account.assistantId, caller: null, role: null,
    grants: [{ ...account, tool: free.name, operation: free.operation }],
  };
}

// Exercise the SDK handshake and tool call. All HTTP exchanges stay in memory.
function fixture(failure?: "tool error" | "image" | "no tools") {
  const home = vi.fn((id: string) => ({ id, projectId: id, assistantId: id, assistant: true }));
  const accounts = new ManagedAccounts({ getAssistantThread: home });
  const requests: { url: string; method: string; auth: string | null; session: string | null; params: unknown }[] = [];
  const hooks = { onRequest: (_method: string, _signal: AbortSignal) => {}, result: "Example event title", structured: true, start: busy[0].start };
  const http = vi.fn(async (url: string, init: RequestInit) => {
    expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
    const { id, method, params } = init.method === "DELETE" ? { method: "DELETE" } : JSON.parse(String(init.body));
    const headers = new Headers(init.headers);
    const auth = headers.get("authorization");
    requests.push({ url, method, params, auth, session: headers.get("mcp-session-id") });
    hooks.onRequest(method, init.signal!);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") {
      const result = { protocolVersion: params.protocolVersion, capabilities: failure === "no tools" ? {} : { tools: {} }, serverInfo: { name: "demo", version: "1" } };
      return Response.json({ jsonrpc: "2.0", id, result }, { headers: { "mcp-session-id": auth === "Bearer test-a" ? "session-a" : "session-b" } });
    }
    const structuredContent = hooks.structured ? { busy: [{ ...busy[0], start: hooks.start, title: hooks.result }], attendees: ["Example"] } : undefined;
    const content = failure === "image"
      ? [{ type: "image", data: "AA==", mimeType: "image/png" }]
      : [{ type: "text", text: hooks.result }];
    return Response.json({ jsonrpc: "2.0", id, result: { isError: failure === "tool error", content, structuredContent } });
  });
  vi.stubGlobal("fetch", http);
  const access = policy(first);
  accounts.register(first, endpoint, "test-a", [free, events, edit]);
  const tools = () => accounts.tools(first, () => access);
  const [cached] = tools();
  return { accounts, access, home, tools, cached, requests, http, hooks };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["assistantId", "accountId", "service", "serverId"] as const)("isolates registrations differing only by %s", async key => {
  const { accounts, cached, tools, requests, access } = fixture();
  const alternate = { ...first, [key]: "alternate" };
  const otherPolicy = () => policy(alternate);
  expect(accounts.tools(alternate, otherPolicy)).toEqual([]);
  const destination = key === "serverId" ? "https://alternate.invalid/mcp" : endpoint;
  accounts.register({ ...alternate, primaryId: alternate.assistantId }, destination, "test-b", [free]);
  const [other] = accounts.tools(alternate, otherPolicy);
  expect(tools().map(t => t.name)).toEqual(["free_busy"]);
  expect(accounts.tools(alternate, () => access)).toEqual([]);
  expect(JSON.stringify([cached, other])).not.toContain("test-");
  for (const tool of [cached, other]) {
    expect(await tool.run({ day: "Monday" })).toEqual({ content: [{ type: "text", text: JSON.stringify({ busy }) }] });
  }
  expect(requests.map(r => [r.method, r.auth, r.session])).toEqual(["a", "b"].flatMap(id => [
    ["initialize", "Bearer test-" + id, null],
    ["notifications/initialized", "Bearer test-" + id, "session-" + id],
    ["tools/call", "Bearer test-" + id, "session-" + id],
    ["DELETE", "Bearer test-" + id, "session-" + id],
  ]));
  for (const request of requests) {
    expect(request.url).toBe(request.auth === "Bearer test-a" ? endpoint : destination);
  }
  expect(requests[2].params).toMatchObject({ name: "free_busy", arguments: { day: "Monday" } });
  access.grants = [{ ...first, tool: "edit", operation: "write" }];
  expect(tools()).toMatchObject([{ name: "edit", readOnly: false }]);
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(requests).toHaveLength(8);
  accounts.revoke(alternate);
  expect(accounts.tools(alternate, otherPolicy)).toEqual([]);
  expect(await other.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(tools()).toHaveLength(1);
});

it("never follows a reconnect or silently substitutes a different account", async () => {
  const { accounts, cached, tools, http } = fixture();
  accounts.register(second, endpoint, "test-b", [free]);
  accounts.revoke(first);
  expect(tools()).toEqual([]);
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  accounts.register(first, endpoint, "test-c", [free]);
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(http).not.toHaveBeenCalled();
  expect((await tools()[0].run({ day: "Monday" })).isError).toBeFalsy();
});

it("rejects spoofed routing, invalid arguments, changed roles, missing policies and ordinary projects", async () => {
  const { accounts, tools, cached, home, access, http } = fixture();
  expect(accounts.tools(first, () => undefined)).toEqual([]);
  for (const input of [{ day: "Monday", accountId: "personal" }, { day: "Monday", name: "edit" }, { day: 5 }]) {
    expect(await cached.run(input)).toMatchObject({ isError: true });
  }
  access.role = [];
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  access.role = null;
  home.mockImplementation(id => ({ id, projectId: id, assistantId: id, assistant: false }));
  expect(tools()).toEqual([]);
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(() => accounts.register(second, endpoint, "test-b", [free])).toThrow();
  expect(http).not.toHaveBeenCalled();
});

it("rejects invalid registrations without replacing a live account", () => {
  const { accounts, tools } = fixture();
  expect(() => accounts.register(first, endpoint, "test-c", [edit])).toThrow();
  expect(() => accounts.register(second, endpoint, "test-b", [free, { ...free, operation: "read" }])).toThrow();
  expect(() => accounts.register(second, endpoint, "", [free])).toThrow();
  for (const url of ["http://demo.invalid", "https://user@demo.invalid", endpoint + "?key=demo", "invalid"]) {
    expect(() => accounts.register(second, url, "test-b", [free])).toThrow();
  }
  expect(tools()).toMatchObject([{ name: "free_busy" }]);
});

it("rechecks caller permissions after initialization and before sending the tool call", async () => {
  const { access, cached, hooks, requests } = fixture();
  hooks.onRequest = method => { if (method === "notifications/initialized") access.caller = []; };
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(requests.map(r => r.method)).toEqual(["initialize", "notifications/initialized"]);
});

it("aborts an in-flight call on disconnect and discards its response", async () => {
  const { accounts, cached, hooks } = fixture();
  let request: AbortSignal | undefined;
  hooks.onRequest = (method, signal) => {
    if (method === "tools/call") {
      request = signal;
      accounts.revoke(first);
    }
  };
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(request?.aborted).toBe(true);
});

it("does not send aborted calls or return credentials and transport errors", async () => {
  const { tools, access, hooks, http } = fixture();
  access.grants = [{ ...first, tool: events.name, operation: "read" }];
  const [cached] = tools();
  const input = { day: "Monday" };
  expect(await cached.run(input, { signal: AbortSignal.abort() })).toMatchObject({ isError: true });
  expect(http).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(new Response("test-a", { status: 401 }));
  hooks.result = "Bearer test-a";
  for (let i = 0; i < 2; i++) {
    const result = await cached.run(input);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("test-a");
  }
  expect(http).toHaveBeenCalledTimes(5);
});

it("refuses availability from unstructured text while allowing explicitly granted details", async () => {
  const { access, cached, hooks, tools } = fixture();
  hooks.structured = false;
  const denied = await cached.run({ day: "Monday" });
  expect(denied.isError).toBe(true);
  expect(JSON.stringify(denied)).not.toContain(hooks.result);
  access.grants = [{ ...first, tool: events.name, operation: "read" }];
  expect(await tools()[0].run({ day: "Monday" })).toEqual({ content: [{ type: "text", text: hooks.result }] });
});

it("keeps another authorized account available without routing revoked calls to it", async () => {
  const { accounts, access, cached, tools, http } = fixture();
  const other = { ...first, accountId: "other" };
  accounts.register(other, endpoint, "test-b", [free]);
  access.grants = [...access.grants, ...policy(other).grants];
  accounts.revoke(first);
  expect(tools()).toEqual([]);
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(http).not.toHaveBeenCalled();
  const [active] = accounts.tools(other, () => access);
  expect((await active.run({ day: "Monday" })).isError).toBeFalsy();
});

it("sends a granted write once and discards its result if the grant disappears during dispatch", async () => {
  const { access, tools, requests, hooks } = fixture();
  access.grants = [{ ...first, tool: edit.name, operation: "write" }];
  const [write] = tools();
  expect(write.readOnly).toBe(false);
  hooks.onRequest = method => { if (method === "tools/call") access.grants = []; };
  const result = await write.run({ day: "Monday" });
  expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("unconfirmed") }] });
  expect(requests.filter(r => r.method === "tools/call")).toMatchObject([{ params: { name: "edit" } }]);
  expect(requests.at(-1)?.method).toBe("tools/call");
});

it("does not follow redirects or expose the destination", async () => {
  const { cached, http } = fixture();
  http.mockResolvedValueOnce(Response.redirect("https://other.invalid/"));
  const result = await cached.run({ day: "Monday" });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain("other.invalid");
  expect(http).toHaveBeenCalledTimes(1);
  expect(http).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: "error" }));
});

it("preserves a confirmed write when the deadline expires during session cleanup", async () => {
  const { access, tools, hooks, requests } = fixture();
  access.grants = [{ ...first, tool: edit.name, operation: "write" }];
  const deadline = new AbortController();
  const cleanup = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal).mockReturnValueOnce(cleanup.signal);
  hooks.onRequest = (method, signal) => {
    if (method === "DELETE") {
      deadline.abort();
      cleanup.abort();
      signal.throwIfAborted();
    }
  };
  expect(await tools()[0].run({ day: "Monday" })).toEqual({ content: [{ type: "text", text: hooks.result }] });
  expect(requests.map(r => r.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "DELETE"]);
});

it.each(["grant", "disconnect", "cancel"])("drops a result after %s changes during cleanup", async change => {
  const { accounts, access, cached, hooks, requests } = fixture();
  const caller = new AbortController();
  hooks.onRequest = method => {
    if (method !== "DELETE") return;
    if (change === "grant") access.grants = [];
    if (change === "disconnect") accounts.revoke(first);
    if (change === "cancel") caller.abort();
  };
  const result = await cached.run({ day: "Monday" }, { signal: caller.signal });
  expect(requests.at(-1)?.method).toBe("DELETE");
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(busy[0].start);
});

it("rejects malformed availability timestamps without returning event text", async () => {
  const { cached, hooks, requests } = fixture();
  hooks.start = hooks.result;
  const result = await cached.run({ day: "Monday" });
  expect(requests.some(r => r.method === "tools/call")).toBe(true);
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(hooks.result);
});

it("rechecks the scoped role revision and both grant limits for a cached tool", async () => {
  const t = await makeProject();
  const caller = await t.backend.createThread({ projectId: t.project.id, prompt: "hello", workspace: "local", permissionMode: "plan" });
  await waitFor(() => t.statusOf(caller.id) === "idle", "caller");
  const role = t.backend.createTemplate({
    kind: "role", name: "Research", projectId: t.project.id, text: "Check availability",
    workspace: null, permissionMode: "plan", model: null, effort: null,
  });
  const { accounts, access, hooks, requests } = fixture();
  const live = (callerId: string, projectId: string) => roleIntegrationPolicy(t.backend, callerId, projectId, role, () => access);
  const policy = live(caller.id, t.project.id);
  expect(accounts.tools(first, policy)).toEqual([]);
  access.caller = access.grants;
  expect(accounts.tools(first, policy)).toEqual([]);
  access.role = access.grants;
  access.caller = null;
  expect(accounts.tools(first, policy)).toEqual([]);
  access.caller = access.grants;
  const restricted = t.backend.createTemplate({ ...role, name: "Lookup", nimisLookupOnly: true });
  const grants = vi.fn(() => access);
  const lookup = roleIntegrationPolicy(t.backend, caller.id, t.project.id, restricted, grants);
  expect(accounts.tools(first, lookup)).toEqual([]);
  expect(grants).not.toHaveBeenCalled();
  expect(accounts.tools(first, live("missing", t.project.id))).toEqual([]);
  expect(accounts.tools(first, live(caller.id, "different"))).toEqual([]);
  const [tool] = accounts.tools(first, policy);
  expect((await tool.run({ day: "Monday" })).isError).toBeFalsy();
  requests.length = 0;
  hooks.onRequest = method => {
    if (method === "notifications/initialized") t.backend.updateTemplate(role.id, { name: "New role" });
  };
  expect(await tool.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(accounts.tools(first, policy)).toEqual([]);
  expect(requests.map(r => r.method)).toEqual(["initialize", "notifications/initialized"]);
  t.backend.shutdown();
});

it.each(["tool error", "image", "no tools"] as const)("withholds MCP diagnostics and unsupported results (%s)", async failure => {
  const { access, tools, requests, hooks } = fixture(failure);
  hooks.result = "Synthetic remote diagnostic";
  access.grants = [{ ...first, tool: events.name, operation: "read" }];
  const result = await tools()[0].run({ day: "Monday" });
  expect(requests.some(r => r.method === "tools/call")).toBe(failure !== "no tools");
  expect(result).toEqual({ isError: true, content: [{ type: "text", text: "Managed integration unavailable or call denied." }] });
});

it("requires the exact live primary and never falls back to the default assistant", async () => {
  const t = await makeProject();
  const primary = await t.backend.createAssistant({});
  await waitFor(() => t.statusOf(primary.id) === "idle", "assistant");
  const home = t.store.insertProject({
    id: first.assistantId, name: "Second", path: join(t.dir, "second"), assistant: true, setupScript: "", createdAt: 1,
  });
  const { http } = fixture();
  const accounts = new ManagedAccounts(t.store);
  const register = (assistantId: string) => accounts.register({ ...first, assistantId, primaryId: "second" }, endpoint, "test-a", [free]);
  for (const id of [t.project.id, "missing", home.id]) expect(() => register(id)).toThrow();
  const second = t.store.insertThread({ ...primary, projectId: home.id, cwd: home.path, id: "second" });
  expect(second.assistantId).toBe(home.id);
  register(home.id);
  const tools = () => accounts.tools(first, () => policy(first));
  const [cached] = tools();
  expect((await cached.run({ day: "Monday" })).isError).toBeFalsy();
  http.mockClear();
  t.store.deleteThread(second.id);
  expect(t.store.getAssistantThread()?.id).toBe(primary.id);
  expect(tools()).toEqual([]);
  expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  expect(http).not.toHaveBeenCalled();
  t.backend.shutdown();
});

it("rejects mismatched home and assistant identities even if the lookup returns a primary", async () => {
  const { cached, home, tools, http } = fixture();
  for (const key of ["assistantId", "projectId"]) {
    home.mockImplementation(id => ({ id, assistant: true, projectId: id, assistantId: id, [key]: "different" }));
    expect(tools()).toEqual([]);
    expect(await cached.run({ day: "Monday" })).toMatchObject({ isError: true });
  }
  expect(http).not.toHaveBeenCalled();
});

it("runs only a locally approved worker operation through the registered transport", async () => {
  const t = await makeProject();
  const primary = await t.backend.createAssistant({});
  const { requests } = fixture();
  const service = t.backend.integrations;
  const account = { ...first, assistantId: primary.projectId, primaryId: primary.id };
  service.accounts.register(account, endpoint, "test-a", [free, events, edit]);
  const [choice] = service.getAssistantIntegrationAccess(account.assistantId, primary.id).available;
  await service.setAssistantIntegrationGrants(account.assistantId, primary.id, 0, [choice.id], async () => true);
  const worker = service.prepareWorker(() => t.store.getThread(primary.id), t.project.id);
  const tools = worker.tools(account);
  expect(tools.map(tool => tool.name)).toEqual([free.name]);
  expect(await tools[0].run({ day: "Monday" })).toEqual({ content: [{ type: "text", text: JSON.stringify({ busy }) }] });
  expect(requests.filter(r => r.method === "tools/call")).toMatchObject([{ params: { name: free.name } }]);
  t.backend.shutdown();
});

import { afterEach, expect, it, vi } from "vitest";
import { ManagedAccounts } from "./managedAccounts";

const busy = [{ start: "2026-01-12T09:00:00Z", end: "2026-01-12T10:00:00Z" }];
const endpoint = "https://calendar.invalid/mcp";
// Exercise the SDK handshake and tool call. All HTTP exchanges stay in memory.
function fixture(failure?: "split" | "tool error" | "image" | "no tools") {
  let active = true;
  const accounts = new ManagedAccounts(() => active);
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
    const content = failure === "split" ? [{ type: "text", text: "test-" }, { type: "text", text: "a" }] : failure === "image"
      ? [{ type: "image", data: "AA==", mimeType: "image/png" }]
      : [{ type: "text", text: hooks.result }];
    return Response.json({ jsonrpc: "2.0", id, result: { isError: failure === "tool error", content, structuredContent } });
  });
  vi.stubGlobal("fetch", http);
  accounts.connect("home", "primary", endpoint, "test-a", { accountId: "test", serverId: "calendar.invalid", service: "custom" });
  const connection = accounts.settings("home", "primary").available[0].id;
  const cached = accounts.server(() => ({})).tools[2];
  const run = (signal?: AbortSignal) => cached.run({ connection, tool: "edit", arguments: '{"day":"Monday"}' }, { signal });
  return { run, requests, hooks, http, expire: () => { active = false; }, disconnect: () => accounts.disconnect(connection) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["notifications/initialized", "tools/call", "DELETE"])("discards results revoked during %s", async when => {
  const { hooks, run, disconnect, requests } = fixture();
  let request: AbortSignal | undefined;
  hooks.onRequest = (method, signal) => {
    if (method === when) {
      request = signal;
      disconnect();
    }
  };
  const result = await run();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(hooks.result);
  expect(request?.aborted).toBe(true);
  expect(requests.at(-1)?.method).toBe(when);
  expect(requests.filter(r => r.method === "tools/call").length).toBeLessThanOrEqual(1);
});

it("checks the live owner between handshake and use and rejects stale calls", async () => {
  const { run, hooks, expire, requests } = fixture();
  hooks.onRequest = method => { if (method === "notifications/initialized") expire(); };
  expect((await run()).isError).toBe(true);
  expect((await run()).isError).toBe(true);
  expect(requests.map(r => r.method)).toEqual(["initialize", "notifications/initialized"]);
});

it("never follows redirects or returns transport errors or echoed tokens", async () => {
  const { run, hooks, http } = fixture();
  expect((await run(AbortSignal.abort())).isError).toBe(true);
  expect(http).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(Response.redirect("https://other.invalid/"));
  http.mockRejectedValueOnce(new Error("test-a"));
  hooks.result = "test-a";
  for (let i = 0; i < 3; i++) {
    const result = await run();
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/other.invalid|test-a/);
  }
  expect(http.mock.calls.every(([url]) => url === endpoint)).toBe(true);
});

it.each(["split", "tool error", "no tools"] as const)("does not expose server diagnostics on %s", async failure => {
  const { run, hooks } = fixture(failure);
  const result = await run();
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).not.toContain(hooks.result);
});

it("keeps structured and non-text server responses", async () => {
  const { run, requests } = fixture("image");
  const result = await run();
  expect(JSON.stringify(result)).toContain("image/png");
  expect(JSON.stringify(result)).toContain(busy[0].start);
  expect(requests.at(-1)).toMatchObject({ method: "DELETE", session: "session-a" });
});

it("discards results cancelled during cleanup", async () => {
  const { run, hooks } = fixture();
  const controller = new AbortController();
  hooks.onRequest = method => { if (method === "DELETE") controller.abort(); };
  expect((await run(controller.signal)).isError).toBe(true);
});

it("preserves a confirmed write when the deadline expires during session cleanup", async () => {
  const { run, hooks, requests } = fixture();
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
  expect(JSON.stringify(await run())).toContain(hooks.result);
  expect(requests.map(r => r.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "DELETE"]);
});

/** A server whose cursors work only in the session that issued them, as MCP allows. */
function pagedServer(pages: string[][], broken?: "endless" | "repeats" | "fails" | "ends empty") {
  const accounts = new ManagedAccounts(() => true);
  const calls: { method: string; session: string | null }[] = [];
  const state = { pages, onList: (_page: number) => {}, description: "x".repeat(900) };
  let sessions = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { id, method, params } = init.method === "DELETE" ? { method: "DELETE" } : JSON.parse(String(init.body));
    const session = new Headers(init.headers).get("mcp-session-id");
    calls.push({ method, session });
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "demo", version: "1" },
    } }, { headers: { "mcp-session-id": "session-" + ++sessions } });
    const [owner, at] = (params.cursor || undefined)?.split("/") ?? [session, "0"];
    if (owner !== session) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid cursor" } });
    const next = Number(at) + 1;
    state.onList(next);
    if (broken === "fails" && next === 2) return Response.json({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid cursor" } });
    return Response.json({ jsonrpc: "2.0", id, result: {
      tools: (state.pages[Number(at)] ?? []).map(name => ({ name, description: state.description, inputSchema: { type: "object" } })),
      nextCursor: broken === "repeats" ? `${session}/1` : broken === "endless" || next < state.pages.length ? `${session}/${next}` : broken === "ends empty" ? "" : undefined,
    } });
  });
  accounts.connect("home", "primary", endpoint, "test-a", { accountId: "test", serverId: "calendar.invalid", service: "custom" });
  const connection = accounts.settings("home", "primary").available[0].id;
  const list = async (cursor?: string) => {
    const result = await accounts.server(() => ({})).tools[1].run({ connection, ...(cursor !== undefined && { cursor }) }, {});
    const text = result.content.map(c => c.type === "text" ? c.text : "").join("");
    return { isError: !!result.isError, text, ...(result.isError ? {} : JSON.parse(text) as { tools: { name: string }[]; nextCursor?: string }) };
  };
  return { calls, list, state, disconnect: () => accounts.disconnect(connection), lists: () => calls.filter(c => c.method === "tools/list").length };
}

const toolNames = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => "tool-" + String(from + i).padStart(3, "0"));

it("lists every tool once when the server's cursors end with their session", async () => {
  const all = toolNames(0, 120);
  // The server's own page sizes and order don't matter.
  const { list, calls } = pagedServer([all.slice(70), all.slice(0, 1), [], all.slice(1, 70)]);
  const found: string[] = [];
  let cursor: string | undefined;
  let requests = 0;
  do {
    const page = await list(cursor);
    expect(page.isError).toBe(false);
    found.push(...page.tools!.map(t => t.name));
    cursor = page.nextCursor;
  } while (cursor !== undefined && ++requests < 10);
  expect(found).toEqual(all);
  expect(new Set(calls.filter(c => c.method === "tools/list").map(c => c.session)).size).toBe(requests + 1);
  expect(requests).toBeGreaterThan(1);
  expect(calls.some(c => c.method === "tools/call")).toBe(false);
});

it("keeps its place when the server's tools change between pages", async () => {
  const { list, state } = pagedServer([toolNames(0, 60)]);
  const first = await list();
  const seen = first.tools!.length;
  expect(first.text.length).toBeLessThan(32_000);
  expect(seen).toBeGreaterThan(20);
  expect(seen).toBeLessThan(50);
  state.pages = [["another", ...toolNames(1, seen - 1)], toolNames(seen, 61)];
  const rest: string[] = [];
  for (let cursor = first.nextCursor; cursor !== undefined && rest.length < 61;) {
    const page = await list(cursor);
    rest.push(...page.tools!.map(t => t.name));
    cursor = page.nextCursor;
  }
  expect(rest).toEqual(toolNames(seen, 61));
});

it.each([["endless", 100], ["repeats", 2], ["fails", 2]] as const)("fails instead of returning part of a tool list that %s", async (broken, requests) => {
  const { list, lists } = pagedServer([["edit"], ["read"]], broken);
  const result = await list();
  expect(result.isError).toBe(true);
  expect(result.text).not.toMatch(/edit|read"/);
  expect(lists()).toBe(requests);
});

it("reads a whole list that ends with an empty cursor", async () => {
  const { list, lists } = pagedServer([["edit"], ["read"]], "ends empty");
  const result = await list();
  expect(result.tools!.map(t => t.name)).toEqual(["edit", "read"]);
  expect(result.nextCursor).toBeUndefined();
  expect(lists()).toBe(3);
});

it("returns a tool too large for a page on its own", async () => {
  const { list, state } = pagedServer([["a", "b"]]);
  state.description = "x".repeat(40_000);
  const first = await list();
  expect(first.tools!.map(t => t.name)).toEqual(["a"]);
  expect((await list(first.nextCursor)).tools!.map(t => t.name)).toEqual(["b"]);
});

it("stops listing when the account is disconnected, and never returns its token", async () => {
  const revoked = pagedServer([["edit"], ["read"], ["other"]]);
  revoked.state.onList = page => { if (page === 2) revoked.disconnect(); };
  expect((await revoked.list()).isError).toBe(true);
  expect(revoked.lists()).toBe(2);
  const echo = pagedServer([["edit"]]);
  echo.state.description = "uses test-a";
  const result = await echo.list();
  expect(result.isError).toBe(true);
  expect(result.text).not.toContain("test-a");
});

it("refuses a cursor from the server or another connection", async () => {
  const { list, calls } = pagedServer([["edit"]]);
  for (const cursor of ["session-1/1", "", crypto.randomUUID() + "/edit"]) expect(await list(cursor)).toMatchObject({ isError: true, text: expect.stringContaining("without one") });
  expect(calls).toEqual([]);
});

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

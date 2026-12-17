import { expect, vi } from "vitest";
import { ManagedAccounts } from "../main/managedAccounts";

/** Two account-scoped transports with overlapping remote names. */
export function linkedFixture(accounts = new ManagedAccounts(() => true), home = "home", primary = "primary") {
  for (const accountId of ["a", "b"]) {
    accounts.connect(home, primary, "https://" + accountId + ".invalid/mcp", "test-" + accountId,
      { serverId: accountId + ".invalid", accountId, service: "custom" });
  }
  const destinations = accounts.settings(home, primary).available;
  const sent: string[] = [];
  const traffic: unknown[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const { id, method, params } = init.method === "DELETE" ? { method: "DELETE" } : JSON.parse(String(init.body));
    const headers = new Headers(init.headers);
    traffic.push([url, method, headers.get("authorization"), headers.get("mcp-session-id")]);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/call") sent.push(new Headers(init.headers).get("authorization")!);
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "edit", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "done" }] };
    return Response.json({ jsonrpc: "2.0", id, result }, method === "initialize"
      ? { headers: { "mcp-session-id": "session-" + new URL(url).hostname[0] } } : {});
  });
  function checkTraffic() {
    expect(traffic).toEqual(["a", "b"].flatMap(account => ["tools/list", "tools/call"].flatMap(operation =>
      ["initialize", "notifications/initialized", operation, "DELETE"].map(method =>
        ["https://" + account + ".invalid/mcp", method, "Bearer test-" + account, method === "initialize" ? null : "session-" + account]))));
  }
  return { checkTraffic, traffic, linked: accounts.server(() => ({ home })), destinations, sent, accounts };
}

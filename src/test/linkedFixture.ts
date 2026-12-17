import { vi } from "vitest";
import { ManagedAccounts } from "../main/managedAccounts";

/** Two account-scoped transports with overlapping remote names. */
export function linkedFixture() {
  const accounts = new ManagedAccounts(() => true);
  for (const accountId of ["a", "b"]) {
    accounts.connect("home", "primary", "https://example.invalid/mcp", "test-" + accountId,
      { serverId: "example.invalid", accountId, service: "custom" });
  }
  const destinations = accounts.settings("home", "primary").available;
  const sent: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === "notifications/initialized") return new Response(null, { status: 202 });
    if (method === "tools/call") sent.push(new Headers(init.headers).get("authorization")!);
    const result = method === "initialize"
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : method === "tools/list" ? { tools: [{ name: "edit", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "done" }] };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return { linked: accounts.server(() => ({ home: "home" })), destinations, sent, accounts };
}

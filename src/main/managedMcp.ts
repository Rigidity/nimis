import type { LinkedAccount } from "@shared/assistantIntegrations";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolResult } from "./runner";

export type LinkedRequest = { cursor?: string } | { tool: string; args: Record<string, unknown> };

async function session<T>(
  endpoint: string, token: string, allowed: () => boolean, signal: AbortSignal,
  run: (client: Client, deadline: AbortSignal) => Promise<T>,
): Promise<T> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
  function check(active: AbortSignal) {
    active.throwIfAborted();
    if (!allowed()) throw new Error("Access revoked");
  }

  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: async (url, init) => {
      // No standalone notification stream or reconnection. Only the negotiated
      // POST exchange and session cleanup on the configured endpoint are supported.
      if (init?.method === "GET") return new Response(null, { status: 405 });
      if (String(url) !== endpoint || (init?.method !== "POST" && init?.method !== "DELETE")) throw new Error("Unsupported MCP request");
      const headers = new Headers(init.headers);
      headers.set("Authorization", `Bearer ${token}`);
      const active = init.method === "DELETE" ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : deadline;
      check(active);
      const response = await fetch(endpoint, {
        ...init, headers, redirect: "error", credentials: "omit",
        signal: init.signal ? AbortSignal.any([active, init.signal]) : active,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error("Managed MCP request failed");
      }
      return response;
    },
  });
  const client = new Client({ name: "nimis", version: "1" });
  let output: T;
  try {
    check(deadline);
    await client.connect(transport, { signal: deadline });
    check(deadline);
    if (!client.getServerCapabilities()?.tools) throw new Error("Tools unsupported");
    output = await run(client, deadline);
    check(deadline);
  } finally {
    // Servers may not support explicit cleanup. Revocation also prevents further
    // authenticated requests. Never turn a completed write into a retry on cleanup failure.
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
  check(signal);
  return output;
}

/** Linked servers own their tool schemas, authorization and discovery. Never
 * compile a remote schema or put an account credential in a provider catalog. */
export async function linkedRequest(
  endpoint: string, token: string, service: LinkedAccount["service"], accountId: string,
  allowed: () => boolean, signal: AbortSignal,
  request?: LinkedRequest,
): Promise<AgentToolResult> {
  if (service !== "calendar" && service !== "custom") throw new Error("Unsupported connection.");
  return session(endpoint, token, allowed, signal, async (client, deadline) => {
    if (service === "calendar") {
      const identity = await client.request({ method: "tools/call", params: { name: "account_info", arguments: {} } }, CallToolResultSchema, { signal: deadline });
      if (identity.isError || identity.structuredContent?.service !== service || identity.structuredContent.accountId !== accountId) {
        throw new Error("Account unavailable.");
      }
    } else if (!request) {
      // Explicitly selected token-bound session. Never downgrade a failed identity check.
      await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema, { signal: deadline });
    }
    if (!request) return { content: [] };
    const result = "tool" in request
      ? await client.request({ method: "tools/call", params: { name: request.tool, arguments: request.args } }, CallToolResultSchema, { signal: deadline })
      : await client.request({ method: "tools/list", params: request }, ListToolsResultSchema, { signal: deadline });
    if (result.isError) throw new Error("Server rejected request.");
    const text = JSON.stringify("tool" in request
      ? { content: result.content, structuredContent: result.structuredContent }
      : { tools: result.tools, nextCursor: result.nextCursor });
    const joined = Array.isArray(result.content) && result.content.map(block => block.type === "text" ? block.text : "").join("");
    if (text.includes(token) || (joined && joined.includes(token))) throw new Error("Unsafe response.");
    return { content: [{ type: "text", text }] };
  });
}

import type { LinkedAccount } from "@shared/assistantIntegrations";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolResult } from "./runner";

/** A page of tools: those named after `after`, or the first. `prefix` starts the next page's cursor. */
type ListRequest = { prefix: string; after?: string };
export type LinkedRequest = ListRequest | { tool: string; args: Record<string, unknown> };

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

/** A page's size in characters, unless its first tool alone is larger. Kept modest because agents can cut long results short. */
const PAGE_CHARS = 30_000;
const MAX_SERVER_PAGES = 100;

/**
 * One page of the server's tools. A server's cursors can end with its session, and each request here
 * has a session of its own. So read every server page in this one, and page the result by tool name,
 * which stays valid across sessions. A list that can't be read to its end fails instead of looking complete.
 */
async function toolsPage(client: Client, { prefix, after }: ListRequest, signal: AbortSignal) {
  const tools = new Map<string, Tool>();
  const seen = new Set<string | undefined>();
  let cursor: string | undefined;
  do {
    if (seen.has(cursor) || seen.size >= MAX_SERVER_PAGES) throw new Error("Endless tool list.");
    seen.add(cursor);
    const before = tools.size;
    const page = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema, { signal });
    for (const tool of page.tools) tools.set(tool.name, tool);
    // Some servers end with an empty cursor, which only starts their list again.
    if (cursor === "" && tools.size === before) break;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  const rest = [...tools.values()].filter(t => after === undefined || t.name > after).sort((a, b) => (a.name < b.name ? -1 : 1));
  let size = 0;
  const end = rest.findIndex((tool, i) => (size += JSON.stringify(tool).length) > PAGE_CHARS && i > 0);
  return end < 0 ? { tools: rest } : { tools: rest.slice(0, end), nextCursor: prefix + rest[end - 1].name };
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
      : await toolsPage(client, request, deadline);
    if ("isError" in result && result.isError) throw new Error("Server rejected request.");
    const text = JSON.stringify("content" in result ? { content: result.content, structuredContent: result.structuredContent } : result);
    const joined = "content" in result && result.content.map(block => block.type === "text" ? block.text : "").join("");
    if (text.includes(token) || (joined && joined.includes(token))) throw new Error("Unsafe response.");
    return { content: [{ type: "text", text }] };
  });
}

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { IntegrationBinding } from "./integrationAccess";
import type { AgentToolResult } from "./runner";

// Supported availability adapters supply structured busy ranges. Drop all
// additional fields and every text block, even if the server also sent a summary.
const time = z.iso.datetime({ offset: true });
const availability = z.object({ busy: z.array(z.object({ start: time, end: time })) });

/** Only the built-in adapter defines operations, schemas and descriptions. */
const range = { start: time, end: time };
const calendarTools = [
  { name: "free_busy", operation: "availability", description: "Get busy time ranges", shape: range },
  { name: "events", operation: "read", description: "Read calendar events", shape: range },
  { name: "create_event", operation: "write", description: "Create a calendar event", shape: { ...range, title: z.string().min(1) } },
] as const;

async function verifyCalendar(client: Client, accountId: string, signal: AbortSignal) {
  const result = await client.request({ method: "tools/call", params: { name: "account_info", arguments: {} } }, CallToolResultSchema, { signal });
  if (result.isError || result.structuredContent?.service !== "calendar" || result.structuredContent.accountId !== accountId) {
    throw new Error("Calendar account unavailable.");
  }
}

export function checkCalendar(endpoint: string, token: string, accountId: string, allowed: () => boolean, connection: AbortSignal) {
  return session(endpoint, token, allowed, connection, async (client, signal) => {
    await verifyCalendar(client, accountId, signal);
    // Only count names. Do not compile remote schemas or trust operation hints.
    const counts = new Map<string, number>(calendarTools.map(tool => [tool.name, 0]));
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await client.request({ method: "tools/list", params: { cursor } }, ListToolsResultSchema, { signal });
      for (const { name } of result.tools) {
        const count = counts.get(name);
        if (count !== undefined) counts.set(name, count + 1);
      }
      if (result.nextCursor === undefined) return calendarTools.filter(tool => counts.get(tool.name) === 1);
      cursor = result.nextCursor;
    }
    throw new Error("Calendar tool list incomplete.");
  });
}

export function callManagedMcp(
  endpoint: string, token: string, binding: IntegrationBinding, args: Record<string, unknown>, allowed: () => boolean, signal: AbortSignal,
  verifyAccount: boolean,
): Promise<AgentToolResult> {
  return session(endpoint, token, allowed, signal, async (client, deadline) => {
    if (verifyAccount) await verifyCalendar(client, binding.accountId, deadline);
    const result = await client.request({ method: "tools/call", params: { name: binding.tool, arguments: args } }, CallToolResultSchema, { signal: deadline });
    if (result.isError) throw new Error("Tool failed");
    const content = binding.operation === "availability"
      ? [{ type: "text" as const, text: JSON.stringify(availability.parse(result.structuredContent)) }]
      : result.content.map(block => {
          if (block.type !== "text") throw new Error("Unsupported result");
          return { type: "text" as const, text: block.text };
        });
    if (!content.length || content.map(block => block.text).join("").includes(token)) throw new Error("Unsupported result");
    return { content };
  });
}

/** A fresh client per session. Only the fixed calendar adapter lists tools on connection. */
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

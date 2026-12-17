import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { IntegrationBinding } from "./integrationAccess";
import type { AgentToolResult } from "./runner";

// Supported availability adapters supply structured busy ranges. Drop all
// additional fields and every text block, even if the server also sent a summary.
const time = z.iso.datetime({ offset: true });
const availability = z.object({ busy: z.array(z.object({ start: time, end: time })) });

/** A fresh client per call keeps session IDs and server capabilities local to
 * this account. No provider configuration, discovery, redirects or ambient auth. */
export async function callManagedMcp(
  endpoint: string, token: string, binding: IntegrationBinding, args: Record<string, unknown>, allowed: () => boolean, signal: AbortSignal,
): Promise<AgentToolResult> {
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
  let output: AgentToolResult;
  try {
    check(deadline);
    await client.connect(transport, { signal: deadline });
    check(deadline);
    if (!client.getServerCapabilities()?.tools) throw new Error("Tools unsupported");
    const result = await client.request({ method: "tools/call", params: { name: binding.tool, arguments: args } }, CallToolResultSchema, { signal: deadline });
    check(deadline);
    if (result.isError) throw new Error("Tool failed");
    const content = binding.operation === "availability"
      ? [{ type: "text" as const, text: JSON.stringify(availability.parse(result.structuredContent)) }]
      : result.content.map(block => {
          if (block.type !== "text") throw new Error("Unsupported result");
          return { type: "text" as const, text: block.text };
        });
    if (!content.length || content.map(block => block.text).join("").includes(token)) throw new Error("Unsupported result");
    output = { content };
  } finally {
    // Servers may not support explicit cleanup. Revocation also prevents further
    // authenticated requests. Never turn a completed write into a retry on cleanup failure.
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
  check(signal);
  return output;
}

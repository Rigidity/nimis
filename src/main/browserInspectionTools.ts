import { z } from "zod";
import type { BrowserHost } from "./browser";
import type { AgentTool } from "./runner";

// Only use the existing page. In particular, don't open a panel just to check for messages.
function existingPage(action: (args: Record<string, unknown>) => Promise<string>): AgentTool["run"] {
  return async (args) => {
    try {
      return { content: [{ type: "text", text: await action(args) }] };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
    }
  };
}

const bounded = (value: string) => value.length > 4096 ? `${value.slice(0, 4096)}…` : value;

export function browserInspectionTools(threadId: string, checkedPartition: () => string, host: Pick<BrowserHost, "state" | "consoleMessages" | "clearConsole">): AgentTool[] {
  return [
    {
      name: "console_messages",
      description: "Read buffered logs and uncaught errors oldest first without clearing them.",
      // Keep the key so runners that strip unknown fields don't silently accept an old drain request.
      shape: { clear: z.boolean().optional().describe("Deprecated. Omit or pass false. True fails with directions to clear_console.") },
      readOnly: true,
      run: existingPage(async ({ clear }) => {
        if (clear !== undefined && clear !== false) throw new Error("Omit clear to read messages. Use clear_console separately to discard them.");
        const lines = await host.consoleMessages(threadId, checkedPartition());
        return lines.length ? lines.join("\n") : "No console messages.";
      }),
    },
    {
      name: "clear_console",
      description: "Discard all buffered page logs, including unread messages. Returns no logs.",
      shape: {},
      readOnly: false,
      destructive: true,
      run: existingPage(async () => {
        await host.clearConsole(threadId, checkedPartition());
        return "Console messages cleared.";
      }),
    },
    {
      name: "get_browser_state",
      description: "Return URL, title, load state, history flags and viewport, or null if closed. Long strings truncate.",
      shape: {},
      readOnly: true,
      run: existingPage(async () => {
        const state = await host.state(threadId, checkedPartition());
        if (!state) return "null";
        const { url, title, loading, error, canGoBack, canGoForward, viewport } = state;
        return JSON.stringify({ url: bounded(url), title: bounded(title), loading, error: error && bounded(error), canGoBack, canGoForward, viewport });
      }),
    },
  ];
}

import { localUrls } from "@shared/localUrls";
import { changeToolResults } from "@shared/toolResults";
import { isAgentTool } from "@shared/tools";
import { importedMessage, isAgentTask, type StoredEvent, type ToolResult } from "@shared/types";

/** How many of a thread's newest events keep all their tool output when it opens: about 150 tool calls. */
export const RECENT_EVENTS = 300;
/** Output up to this many characters isn't worth fetching later. */
const SHORT_OUTPUT = 1000;

/**
 * A thread's events without the output of its older tool calls, which is most of a long thread's size and
 * rarely looked at. Each is marked, and Backend.toolOutput has it.
 */
export function withoutOldOutput(events: StoredEvent[]): StoredEvent[] {
  const tools = new Map<string, string>();
  /** Calls that started a sub-agent, whatever the tool. */
  const agents = new Set<string>();
  for (const stored of events) {
    const event = importedMessage(stored.event);
    if (event.kind === "reply") for (const block of event.blocks) if (block.type === "tool") tools.set(block.id, block.name);
    if (event.kind === "task" && event.change === "started" && event.toolId && isAgentTask(event)) agents.add(event.toolId);
  }
  return events.map((stored, i) => i >= events.length - RECENT_EVENTS ? stored : changeToolResults(stored, (result) =>
    agents.has(result.toolId) || keepsOutput(result, tools.get(result.toolId)) ? result : { ...result, text: "", leftOut: true }));
}

/**
 * Whether to send a call's output however old it is: short output, a call that isn't among the events, and
 * what shows while the call's card is closed (a sub-agent's report, a link to the thread it started, or
 * one to a local page it printed).
 */
function keepsOutput({ text }: ToolResult, tool: string | undefined): boolean {
  return text.length <= SHORT_OUTPUT || tool === undefined || isAgentTool(tool) || tool === "mcp__nimis__create_thread"
    || tool === "mcp__nimis__ask_user" || tool === "AskUserQuestion"
    || (tool === "Bash" && localUrls(text).length > 0);
}

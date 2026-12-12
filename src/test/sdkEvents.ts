// Builds stored events from Claude Code messages, through the same conversion the live session and
// the migration use, so tests can describe what a session did the way Claude Code reports it.

import type { ThreadEvent } from "@shared/types";
import { claudeEvents, claudeRecord } from "../main/claude/events";
import type { AgentEvent } from "../main/runner";

/** The thread event a Claude Code message is stored as. Throws for one that isn't stored. */
export function fromSdk(message: Record<string, unknown>): ThreadEvent {
  const record = claudeRecord({ parent_tool_use_id: null, ...message });
  if (!record) throw new Error(`Claude Code message isn't stored: ${JSON.stringify(message)}`);
  return record;
}

/**
 * Hands a Claude Code message to a backend as its thread's session would report it, as if from the
 * session itself, for tests of messages the fake agent doesn't send on its own.
 */
export function feedSdk(backend: unknown, threadId: string, message: Record<string, unknown>): void {
  const target = backend as { onAgentEvent(id: string, event: AgentEvent): void };
  for (const event of claudeEvents(message)) target.onAgentEvent(threadId, event);
}

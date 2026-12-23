// How threads refer to each other: the note nimis adds to a message another thread's agent sent
// (written by the backend's MCP tools, read back by the renderer to link the sender), and which
// thread one of nimis's own tool calls was about.

const SENDER_NOTE = /\n\n\(Sent by another [Nn]imis thread, id ([^\s)]+)\.\)$/;

/** How Backend.steerDesktopWorker prefixes the paired desktop lead's steering (pinned in mcpQueue.test.ts). */
export const PEER_PREFIX = "From the lead on the paired desktop (agent input): ";

// How Nimis names another thread in text it adds. DesktopView finds a hidden thread by these.
export const FORKED_FROM = "Forked from “";
export const FOLLOW_UP_FOR = "Scheduled follow-up for ";
// @prompt Watcher answer and denial openings
export const WATCHER_ANSWER = "Answer from watching thread ";
export const WATCHER_DENIAL = "Denied by the thread watching this one (";
// @endprompt

/** The message as another thread's agent sent it: its text, then a note naming the sender's id. */
export function withSenderNote(text: string, senderId: string): string {
  return `${text}\n\n(Sent by another Nimis thread, id ${senderId}.)`;
}

/** A message's text without the note withSenderNote added, and the sender's id; null if it has no such note. */
export function parseSenderNote(text: string): { text: string; senderId: string } | null {
  const m = SENDER_NOTE.exec(text);
  return m ? { text: text.slice(0, m.index), senderId: m[1] } : null;
}

/**
 * The thread a call to one of nimis's own MCP tools was about: the one it read, messaged, stopped,
 * settled or changed (named by its `threadId` input), or the one create_thread started (from its
 * result). Null for any other tool, for calls on the caller's own thread (no `threadId`), and for
 * calls that failed or were denied, which may name a thread that never existed.
 */
export function toolThreadId(name: string, input: unknown, resultText: string | undefined, isError = false): string | null {
  const short = /^mcp__nimis__(\w+)$/.exec(name)?.[1];
  if (!short || isError) return null;
  if (short === "create_thread") {
    if (resultText === undefined) return null;
    try {
      const id = (JSON.parse(resultText) as { id?: unknown }).id;
      return typeof id === "string" ? id : null;
    } catch {
      return null;
    }
  }
  const id = (input as { threadId?: unknown } | null)?.threadId;
  return typeof id === "string" && id ? id : null;
}

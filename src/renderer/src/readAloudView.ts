// What Read aloud offers to read, and each device's choices for it. Kept free of React so it can be
// unit tested.

import { DEFAULT_READ_ALOUD_VOICE, isReadAloudVoice, type ReadAloudVoice, replyText, type StoredEvent } from "@shared/types";

/** The reply that ends a turn: the agent's last words in it, which Read aloud offers to read. */
export interface TurnReply {
  /** The reply's seq. */
  seq: number;
  /** Its text (all its text blocks), as markdown. */
  text: string;
  /**
   * Whether auto-read may read it: its turn finished on its own (not stopped, failed or cut off), and
   * quiet hours don't hold it.
   */
  ok: boolean;
}

/**
 * Each finished turn's last reply with text of the agent's own (not a sub-agent's), oldest first. A
 * turn that ends with a tool call (a question, say) still has the words before it. A turn still
 * running, or cut off by a restart, has none yet.
 */
export function turnReplies(events: readonly StoredEvent[]): TurnReply[] {
  const replies: TurnReply[] = [];
  let reply: { seq: number; text: string } | null = null;
  let stopped = false;
  for (const { seq, event } of events) {
    switch (event.kind) {
      case "user":
      case "resumed":
        reply = null;
        stopped = false;
        break;
      case "reply": {
        if (event.agent) break;
        const text = replyText(event, "\n\n").trim();
        if (text) reply = { seq, text };
        break;
      }
      case "interrupted":
        stopped = true;
        break;
      case "error":
        if (event.during === "setup") break;
        if (reply) replies.push({ ...reply, ok: false });
        reply = null;
        break;
      case "turn-end":
        if (event.agent) break;
        if (reply) replies.push({ ...reply, ok: event.ok && !stopped && !event.quiet });
        reply = null;
        stopped = false;
        break;
      case "session":
      case "tool-results":
      case "compacted":
      case "task":
      case "setup":
      case "denied":
      case "auto-answered":
      case "usage":
      case "linked":
      case "auto-settled":
      case "worktree-removed":
      case "new-session":
      case "provider-switched":
      case "rolled-back":
      case "handoff":
      case "imported":
      case "import-end":
        break;
      case "user-answer":
        break;
      default: {
        const unhandled: never = event;
        return unhandled;
      }
    }
  }
  return replies;
}

/** The replies auto-read has already seen in a thread: those there when it was opened, and since. */
export type SeenReplies = { threadId: string; seqs: ReadonlySet<number> } | null;

/**
 * What auto-read reads after the open thread's replies changed from `before` to `replies`: each
 * new one from a turn that finished on its own. None when the thread was just opened (or another
 * opened): the replies already there were read, or not, before.
 */
export function repliesToRead(before: SeenReplies, threadId: string, replies: readonly TurnReply[]): TurnReply[] {
  if (before?.threadId !== threadId) return [];
  return replies.filter((r) => r.ok && !before.seqs.has(r.seq));
}

/** The speeds the player offers, as playback rates. */
export const READ_ALOUD_RATES = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** This device's choices for Read aloud, kept in its localStorage: each device has its own. */
export interface ReadAloudPrefs {
  voice: ReadAloudVoice;
  rate: number;
  /** Read each reply that ends a turn in the open thread as it arrives. */
  autoRead: boolean;
  briefFirst: boolean;
}

export const DEFAULT_READ_ALOUD_PREFS: ReadAloudPrefs = { voice: DEFAULT_READ_ALOUD_VOICE, rate: 1, autoRead: false, briefFirst: true };

export const PREFS_KEY = "nimis.readAloud";

/** This device's choices, from `storage`; any that's missing or unreadable is the default. */
export function loadReadAloudPrefs(storage: Pick<Storage, "getItem"> | undefined): ReadAloudPrefs {
  let stored: Partial<Record<keyof ReadAloudPrefs, unknown>> = {};
  try {
    const parsed: unknown = JSON.parse(storage?.getItem(PREFS_KEY) ?? "{}");
    if (parsed && typeof parsed === "object") stored = parsed;
  } catch {
    // Unreadable: the defaults.
  }
  return {
    voice: isReadAloudVoice(stored.voice) ? stored.voice : DEFAULT_READ_ALOUD_PREFS.voice,
    rate: READ_ALOUD_RATES.includes(stored.rate as never) ? (stored.rate as number) : DEFAULT_READ_ALOUD_PREFS.rate,
    briefFirst: stored.briefFirst !== false,
    autoRead: typeof stored.autoRead === "boolean" ? stored.autoRead : DEFAULT_READ_ALOUD_PREFS.autoRead,
  };
}

export function saveReadAloudPrefs(storage: Pick<Storage, "setItem"> | undefined, prefs: ReadAloudPrefs): boolean {
  try {
    if (!storage) return false;
    storage.setItem(PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

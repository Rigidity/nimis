// What a thread's stored events say about its conversation's context: how big it is, and whether
// Claude Code's prompt cache for it has expired. Kept free of React so it can be unit tested.

import type { ProviderId } from "@shared/providers";
import { liveEvents } from "@shared/rollback";
import { importedMessage, type StoredEvent } from "@shared/types";

/**
 * How long Claude Code's prompt cache lasts: it writes its cache entries with the one-hour TTL.
 * After this long without a request, the next message re-reads the whole context uncached.
 */
export const CACHE_TTL_MS = 60 * 60 * 1000;

/** Contexts at least this big are worth compacting before going on once their cache has expired. */
export const LARGE_CONTEXT_TOKENS = 100_000;

/** The cache expiry estimate applies to Claude. A cold Codex session may instead
 * hand off to current tools, leaving any paid compaction behind. */
export function showIdleCompactNotice(provider: ProviderId, assistant: boolean, rotationPercent: number | null | undefined): boolean {
  return provider === "claude" && (!assistant || rotationPercent === null);
}

export type ContextSize = {
  /** The context's size in tokens, as the last request (or compaction) left it; null if unknown. */
  tokens: number | null;
  /** When the thread's own session last made a request, which refreshes the cache; null if never. */
  lastRequestAt: number | null;
};

/**
 * The thread's context as its stored events leave it: the size of the context the last reply's request
 * sent (see the reply event's contextTokens). Sub-agents' requests are left out: their contexts are
 * their own. So are replies a provider makes up when a request fails, which send nothing. A compaction
 * replaces the context with its summary.
 */
export function contextSize(events: StoredEvent[]): ContextSize {
  let tokens: number | null = null;
  let lastRequestAt: number | null = null;
  for (const { at, event: stored } of liveEvents(events)) {
    const event = importedMessage(stored);
    if ((event.kind === "session" && event.toolsRefreshed) || event.kind === "handoff" || event.kind === "provider-switched") {
      tokens = null;
      lastRequestAt = null;
    } else if (event.kind === "reply" && !event.agent && event.contextTokens) {
      tokens = event.contextTokens;
      lastRequestAt = at;
    } else if (event.kind === "compacted" && !event.agent) {
      tokens = event.postTokens;
      // The summary isn't cached until the next request sends it, but it's small.
      lastRequestAt = at;
    }
  }
  return { tokens, lastRequestAt };
}

/**
 * Whether to suggest compacting before the next message: the context is large and its cache has
 * expired, so the next message would re-read all of it at full price. Null when not; otherwise the
 * context's size and how long the thread has been idle. `dismissedFor` is the request the user last
 * turned the suggestion down for: it stays away until a later request goes stale too.
 */
export function staleContext(size: ContextSize, now: number, dismissedFor?: number): { tokens: number; idleMs: number } | null {
  if (size.tokens === null || size.lastRequestAt === null || size.tokens < LARGE_CONTEXT_TOKENS) return null;
  if (dismissedFor === size.lastRequestAt) return null;
  const idleMs = now - size.lastRequestAt;
  return idleMs >= CACHE_TTL_MS ? { tokens: size.tokens, idleMs } : null;
}

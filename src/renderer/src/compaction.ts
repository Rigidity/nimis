// What a thread's stored events say about its conversation's context: how big it is, and whether
// Claude Code's prompt cache for it has expired. Kept free of React so it can be unit tested.

import type { StoredEvent } from "@shared/types";

/**
 * How long Claude Code's prompt cache lasts: it writes its cache entries with the one-hour TTL.
 * After this long without a request, the next message re-reads the whole context uncached.
 */
export const CACHE_TTL_MS = 60 * 60 * 1000;

/** Contexts at least this big are worth compacting before going on once their cache has expired. */
export const LARGE_CONTEXT_TOKENS = 100_000;

/** The message that has Claude Code compact the conversation, as typing it in the terminal would. */
export const COMPACT_COMMAND = "/compact";

export type ContextSize = {
  /** The context's size in tokens, as the last request (or compaction) left it; null if unknown. */
  tokens: number | null;
  /** When the thread's own session last made a request, which refreshes the cache; null if never. */
  lastRequestAt: number | null;
};

type Usage = { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
type Message = { type?: string; subtype?: string; parent_tool_use_id?: unknown; error?: unknown; message?: { usage?: Usage }; compact_metadata?: { post_tokens?: number } };

/**
 * The thread's context as its stored events leave it. A request's context is everything it sent,
 * cached or not, so it's the sum of its input token counts. Sub-agents' requests are left out: their
 * contexts are their own. So are the messages Claude Code makes up when a request fails, which send
 * nothing. A compaction replaces the context with its summary.
 */
export function contextSize(events: StoredEvent[]): ContextSize {
  let tokens: number | null = null;
  let lastRequestAt: number | null = null;
  for (const { at, event } of events) {
    if (event.kind !== "sdk") continue;
    const m = event.message as Message;
    if (m.parent_tool_use_id) continue;
    if (m.type === "assistant" && m.message?.usage && !m.error) {
      const u = m.message.usage;
      const sent = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (!sent) continue;
      tokens = sent;
      lastRequestAt = at;
    } else if (m.type === "system" && m.subtype === "compact_boundary") {
      tokens = m.compact_metadata?.post_tokens ?? null;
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

/** A token count, compactly: "850", "6.3k", "142k", "1.2M". */
export function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  // Below 999.5k, which would round up to "1000k".
  if (tokens < 999_500) return `${(tokens / 1000).toFixed(tokens < 10_000 ? 1 : 0)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

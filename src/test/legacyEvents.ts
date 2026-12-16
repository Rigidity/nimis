import type { ThreadEvent } from "@shared/types";
import type { Store } from "../main/db";

/** Seed events before threads.headline existed, without appendEvent's update to that column. */
export function insertLegacyEvent(store: Store, threadId: string, event: ThreadEvent) {
  store["db"].prepare(`
    INSERT INTO events (thread_id, seq, at, json)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ? FROM events WHERE thread_id = ?
  `).run(threadId, Date.now(), JSON.stringify(event), threadId);
}

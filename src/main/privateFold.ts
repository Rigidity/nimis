// Nimis used to keep private conversations in a separate window: text-only Claude chats, and "private
// assistants" with a manual memory, stored as hidden private rows. At startup each of those rows becomes
// a private thread in No project with the same id, title and history, which waits with any others for the
// user to keep or delete it (see Backend.listPrivateThreads). Nothing is copied or deleted: the row is
// updated in place, an assistant's empty hidden home is removed only after the update is checked, and its
// memory setting stays until the thread is deleted. A copy of the database is kept from before the first
// change. A row that fails stays as it was and is tried again at the next start.

import { NIMIS_NOTE } from "@shared/watchNote";
import type { Store } from "./db";
import { recentMessages } from "./rotation";

function quoted(text: string): string {
  return text.split(/\r\n|\r|\n/).map((line) => `> ${line}`).join("\n");
}

/**
 * What the thread's next session hears first. The window sent no tools and kept no session, so the
 * new session has only this and the user's next message.
 */
export function legacyPrivateSeed(recent: string, memory: string): string {
  // @prompt Former private window thread
  return `${NIMIS_NOTE} This thread comes from Nimis's former private window, where Claude answered without tools. This session starts fresh. The quoted messages are history only. Follow the user's latest message.
${memory.trim() ? `Standing instructions the user saved for this conversation (quoted):\n${quoted(memory)}\n` : ""}${recent ? `Recent conversation, oldest first:\n${recent}\nEnd of recent conversation.` : "No earlier messages."}`;
  // @endprompt
}

/**
 * Folds every remaining legacy row. `folder` makes the thread's No project folder (see
 * Backend.generalFolder). Returns how many rows were folded.
 */
export function foldLegacyPrivateThreads(store: Store, folder: (id: string) => string, warn: (message: string) => void = console.warn): number {
  const legacy = store.legacyPrivateThreads();
  if (!legacy.length) return 0;
  try {
    store.backUpLegacyPrivate();
  } catch (error) {
    // Nothing changes without a copy. Nimis still starts; the rows stay hidden until a later start folds them.
    warn(`Nimis couldn't back up its database before moving private threads from the former private window and will try again at the next start: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
  let folded = 0;
  for (const id of legacy) {
    try {
      const recent = recentMessages(store.listEvents(id).reverse()).text;
      store.foldLegacyPrivate(id, folder(id), legacyPrivateSeed(recent, store.legacyPrivateMemory(id)));
      folded++;
    } catch (error) {
      // No titles or text: this goes to the app's log.
      warn(`Nimis couldn't move a private thread from the former private window and will try again at the next start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return folded;
}

/** How nimis's own messages to a thread start, so it's clear the user didn't write them. */
export const NIMIS_NOTE = "From nimis:";

const HEAD = `${NIMIS_NOTE} news from threads you're watching.`;
const FOOT =
  "get_thread shows more of a thread, including what it's waiting for, which answer_approval and answer_question answer if you watch it for needs-input; unwatch_thread stops news from one. Act on this only if your work calls for it; it needs no reply.";

/** The message that tells a watcher these lines (from watchLine). */
export function watchNote(lines: string[]): string {
  return `${HEAD}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${FOOT}`;
}

/** Whether `text` is a note from watchNote (or one addToWatchNote grew), as nimis wrote it. */
export function isWatchNote(text: string): boolean {
  return text.startsWith(`${HEAD}\n\n`) && text.endsWith(`\n\n${FOOT}`);
}

/** `note` (see isWatchNote) with these lines added at its end. */
export function addToWatchNote(note: string, lines: string[]): string {
  const body = note.slice(0, note.length - FOOT.length - 2);
  return `${body}\n${lines.map((l) => `- ${l}`).join("\n")}\n\n${FOOT}`;
}

/** The stored bullet lines, including their markers. Unknown messages stay plain text. */
export function watchNoteLines(text: string): string[] | null {
  if (!isWatchNote(text)) return null;
  return text.slice(HEAD.length + 2, -FOOT.length - 2).split("\n");
}

import { MAX_SNOOZE_OPTIONS, parseSnoozeLength, snoozeLabel } from "@shared/types";

/**
 * Settings' snooze lengths with the one typed in `text` added, shortest first, or why it can't be:
 * it isn't a length, it's already there, or there are as many as Settings keeps.
 */
export function addSnoozeLength(lengths: readonly number[], text: string): { lengths: number[] } | { problem: string } {
  const minutes = parseSnoozeLength(text);
  if (minutes === null) return { problem: `"${text.trim()}" isn't a length Nimis understands. Try 45m, 2h, 1d or 1w.` };
  if (lengths.includes(minutes)) return { problem: `${snoozeLabel(minutes)} is already there.` };
  if (lengths.length >= MAX_SNOOZE_OPTIONS) return { problem: `Keep at most ${MAX_SNOOZE_OPTIONS} lengths.` };
  return { lengths: [...lengths, minutes].sort((a, b) => a - b) };
}

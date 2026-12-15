type View = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

export type ScrollPosition = { top: number; following: boolean; restore?: boolean };

/** Scroll events can arrive after a resize, including ones from our own writes.
 * Compare with the last actual position so a pending upward scroll always wins. */
export function updateScroll(view: View, previous: ScrollPosition): ScrollPosition {
  // Chat stays mounted behind the Browser and Changes tabs. Its scroll
  // dimensions are all zero while hidden, even when restoring a thread.
  if (!view.clientHeight) return { ...previous, restore: true };
  if (previous.restore) view.scrollTop = previous.following ? view.scrollHeight : previous.top;

  const end = view.scrollHeight - view.clientHeight;
  // Heights are rounded to CSS pixels but scrollTop can be fractional.
  const following = end - view.scrollTop < 1 || (previous.following && view.scrollTop >= previous.top);
  if (following && view.scrollTop < end) view.scrollTop = view.scrollHeight;
  return { top: view.scrollTop, following };
}

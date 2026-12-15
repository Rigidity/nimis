type View = Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">;

/** Scroll events can arrive after a resize, including ones from our own writes.
 * Compare with the last actual position so a pending upward scroll always wins. */
export function updateScroll(view: View, previous: { top: number; following: boolean }) {
  const end = view.scrollHeight - view.clientHeight;
  // Heights are rounded to CSS pixels but scrollTop can be fractional.
  const following = end - view.scrollTop < 1 || (previous.following && view.scrollTop >= previous.top);
  if (following && view.scrollTop < end) view.scrollTop = view.scrollHeight;
  return { top: view.scrollTop, following };
}

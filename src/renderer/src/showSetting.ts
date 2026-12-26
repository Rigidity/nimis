import { scrollToStart } from "./scrollToStart";

/**
 * Brings the setting called `row` to the top of `list` and puts the focus on it, which marks it. Cards load
 * and grow after the page opens, so it's looked for and kept in place until the user does something.
 * `content` is what grows in the list. Returns what stops it.
 */
export function showSetting(list: Element, content: Element, row: string): () => void {
  let shown: HTMLElement | null = null;
  const place = () => {
    const found = list.querySelector<HTMLElement>(`[data-setting="${CSS.escape(row)}"]`);
    if (!found) return;
    if (found !== shown) {
      shown = found;
      // Only for now: with a tab stop of its own, every click on it would mark it.
      found.tabIndex = -1;
      found.addEventListener("blur", () => {
        // Still the focused one when only the window lost the focus.
        if (document.activeElement !== found) found.removeAttribute("tabindex");
      });
      found.focus({ preventScroll: true });
    }
    scrollToStart(list, found);
  };
  // Called once at the start too.
  const observer = new ResizeObserver(place);
  observer.observe(content);
  const events = ["wheel", "touchstart", "pointerdown", "keydown"];
  const stop = () => {
    observer.disconnect();
    for (const event of events) window.removeEventListener(event, stop, true);
  };
  for (const event of events) window.addEventListener(event, stop, true);
  return stop;
}

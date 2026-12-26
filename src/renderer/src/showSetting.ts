import { scrollToStart } from "./scrollToStart";

/** Puts the focus on `element`, which can take it only until it goes elsewhere, unless it always could. */
function focusFor(element: HTMLElement, onBlur?: () => void) {
  const lent = !element.hasAttribute("tabindex");
  // With a tab stop of its own for good, every click on it would focus it.
  if (lent) element.tabIndex = -1;
  const blurred = () => {
    // Still the focused one when only the window lost the focus.
    if (document.activeElement === element) return;
    element.removeEventListener("blur", blurred);
    if (lent) element.removeAttribute("tabindex");
    onBlur?.();
  };
  element.addEventListener("blur", blurred);
  element.focus({ preventScroll: true });
}

/**
 * Brings the setting called `row` to the top of `list`, marks it and puts the focus on it. Cards load and
 * grow after the page opens, so it's looked for and kept in place until the user does something. Until it's
 * there, and without a `row`, the page's heading gets the focus. `page` is what grows in the list. Returns
 * what stops it.
 */
export function showSetting(list: Element, page: Element, row?: string): () => void {
  let shown: HTMLElement | null = null;
  const place = () => {
    const setting = row === undefined ? null : page.querySelector<HTMLElement>(`[data-setting="${CSS.escape(row)}"]`);
    const found = setting ?? page.querySelector("h2");
    if (!found) return;
    if (found !== shown) {
      shown = found;
      if (setting) {
        setting.dataset.shown = "";
        setting.role = "group";
        setting.ariaLabel = row!;
      }
      focusFor(found, () => delete found.dataset.shown);
    }
    scrollToStart(list, found);
  };
  // Called once at the start too.
  const observer = new ResizeObserver(place);
  observer.observe(page);
  const events = ["wheel", "touchstart", "pointerdown", "keydown"];
  const stop = () => {
    observer.disconnect();
    for (const event of events) window.removeEventListener(event, stop, true);
  };
  for (const event of events) window.addEventListener(event, stop, true);
  return stop;
}

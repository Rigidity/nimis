import { scrollToStart } from "./scrollToStart";

/** The setting called `row` on a page, if it's there. */
export const settingOn = (page: Element, row: string) => page.querySelector<HTMLElement>(`[data-setting="${CSS.escape(row)}"]`);

/** Marks and names a setting while it has the focus. */
function mark(setting: HTMLElement, name: string) {
  setting.dataset.shown = "";
  setting.setAttribute("role", "group");
  setting.setAttribute("aria-label", name);
  const blurred = () => {
    // Still the focused one when only the window lost the focus.
    if (document.activeElement === setting) return;
    setting.removeEventListener("blur", blurred);
    delete setting.dataset.shown;
    setting.removeAttribute("role");
    setting.removeAttribute("aria-label");
  };
  setting.addEventListener("blur", blurred);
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
    const setting = row === undefined ? null : settingOn(page, row);
    const found = setting ?? page.querySelector("h2");
    if (!found) return;
    if (found !== shown) {
      shown = found;
      // It stays able to take the focus, so a dialog opened from here can give it back.
      found.tabIndex = -1;
      if (setting) mark(setting, row!);
      found.focus({ preventScroll: true });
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

/** The parts of a keydown event that decide whether typing should go to the composer. */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing: boolean;
  /** Where focus is: the event's target. */
  target: { closest(selector: string): unknown; isContentEditable?: boolean } | null;
}

/** Fields that take typing themselves. */
const EDITABLE = "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

/** Open overlays that handle keys of their own: dialogs, and menus and lists with type-to-select. */
export const OVERLAY = "[role=dialog], [role=alertdialog], [role=menu], [role=menubar], [role=listbox], [role=tree], [role=grid]";

/** Whether focus is somewhere that takes keys itself: a text field, or an open dialog or menu. */
export function holdsKeys(target: KeyLike["target"]): boolean {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.isContentEditable || target.closest(EDITABLE) || target.closest(OVERLAY));
}

/**
 * Whether a key pressed with focus outside any text field should move focus to the composer, so the
 * character lands there: a single printable character without Ctrl or Cmd (those are shortcuts), typed
 * outside a text field, an open dialog and an open menu.
 *
 * Run it in the capture phase and, when it's true and a control has focus, stop the key there: a
 * focused control can act on letters too (a closed Radix Select picks the first option starting with
 * the typed letter), and the key should only go to the composer.
 */
export function shouldFocusComposer(e: KeyLike): boolean {
  if (e.isComposing) return false;
  // Option still counts: on macOS it types characters (on some layouts, ones like @).
  if (e.ctrlKey || e.metaKey) return false;
  // Named keys ("Enter", "ArrowUp", "Dead", "Process") are longer than one code point. Space is left
  // alone too: it activates a focused control or scrolls the timeline, and a message doesn't start with one.
  if (e.key === " " || [...e.key].length !== 1) return false;
  if ("jknp".includes(e.key) && e.target?.closest?.("[data-review-navigation]")) return false;
  return !holdsKeys(e.target);
}

/** Focuses a text field with the cursor after its text, where typing continues a draft. */
export function focusAtEnd(el: HTMLTextAreaElement) {
  el.focus({ preventScroll: true });
  el.setSelectionRange(el.value.length, el.value.length);
}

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
const OVERLAY = "[role=dialog], [role=alertdialog], [role=menu], [role=menubar], [role=listbox], [role=tree], [role=grid]";

/** Controls that Space activates, so a Space typed on one must stay with it. */
const SPACE_CONTROL =
  "button, a[href], summary, [role=button], [role=link], [role=checkbox], [role=switch], [role=radio], [role=tab], [role=option], [role=menuitem], [role=slider], [role=combobox]";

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
 * Run it in the capture phase and stop the key there when it's true: a focused control can act on
 * letters too (a closed Radix Select picks the first option starting with the typed letter), and the
 * key should only go to the composer.
 */
export function shouldFocusComposer(e: KeyLike): boolean {
  if (e.isComposing) return false;
  // Option is left alone: on macOS it types characters (and on some layouts, ones like @).
  if (e.ctrlKey || e.metaKey) return false;
  // Named keys ("Enter", "ArrowUp", "Dead", "Process") are longer than one code point.
  if ([...e.key].length !== 1) return false;
  if (holdsKeys(e.target)) return false;
  return !(e.key === " " && e.target?.closest(SPACE_CONTROL));
}

/** Focuses a text field with the cursor after its text, where typing continues a draft. */
export function focusAtEnd(el: HTMLTextAreaElement) {
  el.focus({ preventScroll: true });
  el.setSelectionRange(el.value.length, el.value.length);
}

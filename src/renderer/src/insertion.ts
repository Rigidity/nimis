/** The message boxes that have had the focus. Until then a box's caret is at the start, which nobody chose. */
const entered = new WeakSet<HTMLTextAreaElement>();

/** A message box got the focus. The first time, a caret still at the start goes after its restored draft. A click then puts it where it lands. */
export function boxEntered(box: HTMLTextAreaElement): void {
  if (entered.has(box)) return;
  entered.add(box);
  // Text being dropped into the box has already moved it.
  if (!box.selectionEnd) box.setSelectionRange(box.value.length, box.value.length);
}

/**
 * Where to put text into a message box holding `draft`: in place of its selection or at its caret, or at the
 * end if nobody has been in it. Also at the end while it's being sent, to tell it apart from what was sent.
 */
export function insertionRange(box: HTMLTextAreaElement | null, draft: string): [start: number, end: number] {
  return box && !box.readOnly && entered.has(box) ? [box.selectionStart, box.selectionEnd] : [draft.length, draft.length];
}

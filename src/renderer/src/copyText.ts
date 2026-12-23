/** Copies text. Browsers offer no clipboard over plain HTTP, as on a phone paired over Tailscale, so there it copies a selection. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard) return navigator.clipboard.writeText(text);
  const selection = window.getSelection();
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, i) => selection.getRangeAt(i)) : [];
  const holder = document.createElement("span");
  holder.textContent = text;
  // Off screen, but selectable and with its line breaks.
  holder.style.cssText = "position:fixed;top:0;left:-9999px;white-space:pre;user-select:text;-webkit-user-select:text";
  document.body.append(holder);
  try {
    selection?.selectAllChildren(holder);
    if (!document.execCommand("copy")) throw new Error("The browser didn't allow copying.");
  } finally {
    holder.remove();
    selection?.removeAllRanges();
    for (const range of ranges) selection?.addRange(range);
  }
}

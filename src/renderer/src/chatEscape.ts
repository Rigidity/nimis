import { holdsKeys } from "./typeToFocus";

/** Escape on its own, not yet handled, and not ending an IME composition. */
export function isPlainEscape(e: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing" | "keyCode" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">): boolean {
  return e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
}

/** Give voice, queue edits and overlays first chance at Escape before removing a reply quote. */
export function listenForEscape(chat: HTMLElement, composer: HTMLTextAreaElement, removeReply: () => boolean) {
  function onKeyDown(e: KeyboardEvent) {
    if (e.repeat || !isPlainEscape(e)) return;
    const target = e.target;
    if (!(target instanceof Element) || !chat.contains(target) || (target !== composer && holdsKeys(target))) return;
    if (document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [role=tooltip]")) return;
    if (!removeReply()) return;
    e.preventDefault();
    // The quote being removed may have had focus.
    composer.focus({ preventScroll: true });
  }
  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}

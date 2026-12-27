import { holdsKeys } from "./typeToFocus";

const CONFIRM_MS = 1500;

/** Escape on its own, not yet handled, and not ending an IME composition. */
export function isPlainEscape(e: Pick<KeyboardEvent, "key" | "defaultPrevented" | "isComposing" | "keyCode" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey">): boolean {
  return e.key === "Escape" && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
}

export function stopAction(e: Pick<KeyboardEvent, "key" | "repeat" | "defaultPrevented" | "isComposing" | "keyCode" | "shiftKey" | "metaKey" | "ctrlKey" | "altKey" | "timeStamp">, armedAt: number | null) {
  if (!isPlainEscape(e)) return "reset";
  if (e.repeat) return "ignore";
  return armedAt !== null && e.timeStamp - armedAt < CONFIRM_MS ? "stop" : "arm";
}

/**
 * Escape in the chat takes off the reply being written, if there is one, or else stops the running turn on a second press.
 * One listener does both, so a press that takes off a reply never counts towards stopping. `removeReply` returns whether
 * it took one off. `turn` is null when nothing is running. Listens in bubble phase so voice, queue edits and Radix
 * overlays get Escape first.
 */
export function listenForEscape(chat: HTMLElement, composer: HTMLTextAreaElement, removeReply: () => boolean,
  turn: { prompt: () => () => void; stop: () => void } | null) {
  let armedAt: number | null = null;
  let dismiss: (() => void) | undefined;
  let timer: number | undefined;
  function reset() {
    armedAt = null;
    window.clearTimeout(timer);
    dismiss?.();
    dismiss = undefined;
  }
  function onKeyDown(e: KeyboardEvent) {
    const action = stopAction(e, armedAt);
    const target = e.target;
    if (action === "reset" || !(target instanceof Element) || !chat.contains(target) ||
        (target !== composer && holdsKeys(target)) || document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [role=tooltip]")) {
      return reset();
    }
    // A held key does nothing more, whether its first press took off a reply, closed a menu or armed the stop.
    if (action === "ignore") return;
    if (removeReply()) {
      e.preventDefault();
      // Focus may be on the quote that's going away, which would leave the next Escape outside the chat.
      composer.focus({ preventScroll: true });
      return reset();
    }
    if (!turn) return;
    e.preventDefault();
    reset();
    if (action === "stop") return turn.stop();
    armedAt = e.timeStamp;
    dismiss = turn.prompt();
    timer = window.setTimeout(reset, CONFIRM_MS);
  }
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("pointerdown", reset, true);
  window.addEventListener("blur", reset, true);
  return () => {
    reset();
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("pointerdown", reset, true);
    window.removeEventListener("blur", reset, true);
  };
}

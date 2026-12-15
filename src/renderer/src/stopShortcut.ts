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

/** Listen in bubble phase so voice, queue edits and Radix overlays get Escape first. */
export function listenForStop(chat: HTMLElement, composer: HTMLTextAreaElement, prompt: () => () => void, stop: () => void) {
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
    if (action === "ignore") return;
    e.preventDefault();
    reset();
    if (action === "stop") return stop();
    armedAt = e.timeStamp;
    dismiss = prompt();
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

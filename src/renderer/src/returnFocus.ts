import { useRef } from "react";

/**
 * For the content of a dialog that's opened without a Radix trigger, which would otherwise leave the focus
 * nowhere when it closes: gives it back to what had it, such as the button that opened the dialog. If that
 * can't take it any more, as when confirming disables or removes the button, it goes to the nearest part of
 * the page around the button that can, such as a card with `tabIndex={-1}`, and then to `fallback`'s element,
 * for a dialog opened from a menu that's gone by then. Focus something else took stays there.
 */
export function useReturnFocus(fallback?: () => HTMLElement | null) {
  const from = useRef<HTMLElement[]>([]);
  return {
    onOpenAutoFocus: () => {
      from.current = [];
      // Not the body, which has the focus when nothing does, as after the command palette closes.
      for (let e = document.activeElement; e && e !== document.body; e = e.parentElement) {
        if (e instanceof HTMLElement && (e === document.activeElement || e.hasAttribute("tabindex"))) from.current.push(e);
      }
    },
    onCloseAutoFocus: (event: Event) => {
      event.preventDefault();
      if (document.activeElement !== document.body) return;
      for (const e of [...from.current, fallback?.()]) {
        if (!e) continue;
        e.focus({ preventScroll: true });
        if (document.activeElement === e) return;
      }
    },
  };
}

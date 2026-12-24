import { useRef } from "react";

/**
 * For the content of a dialog that's opened without a Radix trigger, which would otherwise leave the focus
 * nowhere when it closes: gives it back to what had it, such as the button that opened the dialog.
 */
export function useReturnFocus() {
  const from = useRef<Element | null>(null);
  return {
    onOpenAutoFocus: () => {
      from.current = document.activeElement;
    },
    onCloseAutoFocus: (e: Event) => {
      e.preventDefault();
      if (from.current instanceof HTMLElement) from.current.focus();
    },
  };
}

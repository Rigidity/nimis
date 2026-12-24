import { type RefObject, useLayoutEffect, useState, useSyncExternalStore } from "react";

/** Phone-sized: the sidebar and the open view take turns filling the screen. Tailwind's `md` breakpoint, so `max-md:` classes agree. */
const NARROW = "(max-width: 767px)";

function subscribe(onChange: () => void): () => void {
  const query = window.matchMedia(NARROW);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** Whether the window is phone-sized. */
export function useNarrow(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(NARROW).matches);
}

/** What the chat (360px) and the narrowest panel beside it (320px) need: see SidePanel. */
const BESIDE_WIDTH = 680;

/**
 * Whether the thread view has no room for a panel beside the chat: always on a phone, and next to the
 * sidebar in a small window. Null on the first render, before the view is measured.
 */
export function useNoRoomBeside(view: RefObject<HTMLElement | null>): boolean | null {
  const phone = useNarrow();
  const [tight, setTight] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    const measure = () => setTight(el.clientWidth < BESIDE_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view]);
  return phone || tight;
}

/** Whether the main pointer is a finger, so a focused text field brings up an on-screen keyboard. */
export function touchScreen(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

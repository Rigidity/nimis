import { useSyncExternalStore } from "react";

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

/** Whether the main pointer is a finger, so a focused text field brings up an on-screen keyboard. */
export function touchScreen(): boolean {
  return window.matchMedia("(pointer: coarse)").matches;
}

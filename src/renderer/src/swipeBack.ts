import { type RefObject, useEffect, useRef } from "react";
import { holdsKeys } from "./typeToFocus";

export interface Point {
  x: number;
  y: number;
}

/** How far right a finger has to travel to count as a swipe back. */
const MIN_DISTANCE = 80;

/** Whether a touch that went from `start` to `end` swipes back: far enough right, and more across than down. */
export function isBackSwipe(start: Point, end: Point): boolean {
  const dx = end.x - start.x;
  const dy = Math.abs(end.y - start.y);
  return dx >= MIN_DISTANCE && dy < dx / 2;
}

/**
 * Whether something between `target` and `container` is scrolled sideways, so a swipe right there
 * scrolls it back instead. At its left edge it can't scroll that way, so the swipe goes back.
 */
function inSidewaysScroller(target: Element | null, container: Element): boolean {
  for (let el = target; el && el !== container; el = el.parentElement) {
    if (el.scrollLeft > 0) return true;
  }
  return false;
}

/**
 * Calls `onBack` when a finger swipes right across `ref`'s element, as on a phone to leave a
 * thread for the list. One finger only, and not starting in a text field (where a drag moves the
 * cursor) or on something scrolled sideways (a code block, a wide table).
 */
export function useSwipeBack(ref: RefObject<HTMLElement | null>, enabled: boolean, onBack: () => void) {
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => {
    const el = ref.current;
    if (!enabled || !el) return;
    let start: Point | null = null;
    const onStart = (e: TouchEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      start = e.touches.length === 1 && !holdsKeys(target) && !inSidewaysScroller(target, el) ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    };
    const onEnd = (e: TouchEvent) => {
      const touch = e.changedTouches[0];
      if (start && touch && e.touches.length === 0 && isBackSwipe(start, { x: touch.clientX, y: touch.clientY })) back.current();
      start = null;
    };
    const onCancel = () => (start = null);
    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onCancel);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onCancel);
    };
  }, [ref, enabled]);
}

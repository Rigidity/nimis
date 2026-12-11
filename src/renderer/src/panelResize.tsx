import { type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/utils";

const MIN_WIDTH = 320;

/**
 * The width of a panel beside the chat, dragged from its left edge and kept in localStorage under
 * `key`. The panel's own max-width keeps the chat usable; the width kept is what it ends up at.
 */
export function usePanelWidth(key: string, initial: number) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(key)) || initial);
  const [dragging, setDragging] = useState(false);
  const panel = useRef<HTMLDivElement>(null);

  const startDrag = (e: PointerEvent<HTMLDivElement>) => {
    const el = panel.current;
    if (!el) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    const right = el.getBoundingClientRect().right;
    const move = (ev: globalThis.PointerEvent) => setWidth(Math.round(Math.max(right - ev.clientX, MIN_WIDTH)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDragging(false);
      const settled = Math.round(el.getBoundingClientRect().width);
      setWidth(settled);
      localStorage.setItem(key, String(settled));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return { width, dragging, panel, startDrag };
}

/** The drag handle on a side panel's left edge. */
export function PanelResizeHandle({ label, dragging, onPointerDown }: { label: string; dragging: boolean; onPointerDown: (e: PointerEvent<HTMLDivElement>) => void }) {
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      className={cn("absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-ring/30", dragging && "bg-ring/40")}
      onPointerDown={onPointerDown}
    />
  );
}

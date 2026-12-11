import { type PointerEvent, type ReactNode, useRef, useState } from "react";
import { cn } from "@/lib/utils";

const MIN_WIDTH = 320;

/**
 * The width of a panel beside the chat, dragged from its left edge and kept in localStorage under
 * `key`. The panel's own max-width keeps the chat usable; the width kept is what it ends up at.
 */
function usePanelWidth(key: string, initial: number, onDragging?: (dragging: boolean) => void) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(key)) || initial);
  const [dragging, setDraggingState] = useState(false);
  const setDragging = (value: boolean) => {
    setDraggingState(value);
    onDragging?.(value);
  };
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

/**
 * A panel beside the chat (the browser, the changes), resized by dragging its left edge; `onDragging`
 * says when a drag starts and ends. `label` names it for the drag handle ("Resize the browser").
 */
export function SidePanel({ widthKey, label, onDragging, children }: { widthKey: string; label: string; onDragging?: (dragging: boolean) => void; children: ReactNode }) {
  const { width, dragging, panel, startDrag } = usePanelWidth(widthKey, 560, onDragging);
  return (
    // Capped by ThreadView (an @container) so the chat keeps 360px.
    <div ref={panel} className="relative flex max-w-[calc(100cqw-360px)] min-w-80 shrink-0 flex-col border-l bg-background" style={{ width }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        className={cn("absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-ring/30", dragging && "bg-ring/40")}
        onPointerDown={startDrag}
      />
      {children}
    </div>
  );
}

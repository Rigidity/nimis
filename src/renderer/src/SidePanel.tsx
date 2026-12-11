import { type PointerEvent, type ReactNode, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const MIN_WIDTH = 320;
const DEFAULT_WIDTH = 560;

/**
 * The width of a panel beside the chat, dragged from its left edge and kept in localStorage under
 * `key`. The panel's own max-width keeps the chat usable; the width kept is what it ends up at.
 */
function usePanelWidth(key: string, onDragging?: (dragging: boolean) => void) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(key)) || DEFAULT_WIDTH);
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
  const { width, dragging, panel, startDrag } = usePanelWidth(widthKey, onDragging);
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

/** A button in a side panel's toolbar. */
export function PanelButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  // A native title, not a Radix tooltip: the tooltip would open under the browser's page in the desktop app.
  return (
    <Button variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      {children}
    </Button>
  );
}

/** A side panel's empty, loading or error state: an icon, a title and a few words. `className` places it. */
export function PanelNotice({ icon, title, className, children }: { icon: ReactNode; title: string; className?: string; children?: ReactNode }) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-1.5 text-center text-sm text-muted-foreground [&>svg]:mb-1 [&>svg]:size-6", className)}>
      {icon}
      <span className="font-medium text-foreground">{title}</span>
      {children}
    </div>
  );
}

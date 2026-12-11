import { type KeyboardEvent, type PointerEvent, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { clampSidebarWidth, loadSidebarWidth, SIDEBAR_WIDTH, saveSidebarWidth } from "./sidebarWidth";

/** The sidebar's width, read once at startup and saved whenever a resize finishes. */
export function useSidebarWidth() {
  const [width, setWidth] = useState(() => loadSidebarWidth(localStorage));
  return {
    width,
    /** Shows a width while dragging, without saving it. */
    preview: (w: number) => setWidth(clampSidebarWidth(w)),
    /** Shows and saves a width. */
    commit: (w: number) => {
      const next = clampSidebarWidth(w);
      setWidth(next);
      saveSidebarWidth(localStorage, next);
    },
  };
}

/** Step for the arrow keys, in pixels. */
const KEY_STEP = 16;

/**
 * The draggable right edge of the sidebar. It sits over the sidebar's border, shows a line on hover or while dragging,
 * resets to the default width on double-click, and takes the arrow keys when focused.
 */
export function SidebarResizeHandle({ sidebar }: { sidebar: ReturnType<typeof useSidebarWidth> }) {
  const { width, preview, commit } = sidebar;
  /** Where the drag began, and the width it last showed. A ref, so a release in the same task as a move sees that move. */
  const drag = useRef<{ x: number; startWidth: number; width: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, startWidth: width, width };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current.width = clampSidebarWidth(drag.current.startWidth + e.clientX - drag.current.x);
    preview(drag.current.width);
  };
  // A release ends the drag where the pointer is; a cancel or lost capture (which follows a release too) has no useful
  // position, so it keeps the width the last move showed.
  const finish = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    if (e.type === "pointerup") onPointerMove(e);
    commit(drag.current.width);
    drag.current = null;
    setDragging(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === "ArrowLeft" ? width - KEY_STEP
      : e.key === "ArrowRight" ? width + KEY_STEP
      : e.key === "Home" ? SIDEBAR_WIDTH.min
      : e.key === "End" ? SIDEBAR_WIDTH.max
      : e.key === "Enter" ? SIDEBAR_WIDTH.default
      : null;
    if (next === null) return;
    e.preventDefault();
    commit(next);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize sidebar"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_WIDTH.min}
      aria-valuemax={SIDEBAR_WIDTH.max}
      tabIndex={0}
      title="Drag to resize, double-click to reset"
      // Below the window's drag strip, and clickable inside the sidebar header's drag region (Electron).
      className="group/resize no-drag absolute top-8 -right-1.5 bottom-0 z-20 flex w-3 cursor-col-resize touch-none justify-center outline-none"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onLostPointerCapture={finish}
      onDoubleClick={() => commit(SIDEBAR_WIDTH.default)}
      onKeyDown={onKeyDown}
    >
      <div
        className={cn(
          "w-0.5 bg-primary/50 opacity-0 transition-opacity delay-100 group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100",
          dragging && "bg-primary opacity-100",
        )}
      />
    </div>
  );
}

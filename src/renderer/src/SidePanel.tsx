import { Maximize2, Minimize2, PanelRight, PanelRightClose } from "lucide-react";
import { type ComponentProps, type PointerEvent, type ReactNode, useRef, useState } from "react";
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
 * says when a drag starts and ends. `label` names it for the drag handle ("Resize the browser"). With
 * `tab`, it fills its own tab of the thread instead, and isn't resized.
 */
export function SidePanel({
  widthKey,
  label,
  onDragging,
  tab = false,
  children,
}: {
  widthKey: string;
  label: string;
  onDragging?: (dragging: boolean) => void;
  tab?: boolean;
  children: ReactNode;
}) {
  const { width, dragging, panel, startDrag } = usePanelWidth(widthKey, onDragging);
  // The same elements either way, so moving between beside the chat and a tab doesn't remount what's
  // inside (the browser's placeholder, which the page is placed over).
  return (
    // Capped by ThreadView (an @container) so the chat keeps 360px.
    <div
      ref={panel}
      className={cn("relative flex flex-col bg-background", tab ? "min-w-0 flex-1" : "max-w-[calc(100cqw-360px)] min-w-80 shrink-0 border-l")}
      style={tab ? undefined : { width }}
    >
      {!tab && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={label}
          className={cn("absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-ring/30", dragging && "bg-ring/40")}
          onPointerDown={startDrag}
        />
      )}
      {children}
    </div>
  );
}

/** A button in a side panel's toolbar. */
export function PanelButton({ label, children, ...props }: { label: string } & Omit<ComponentProps<typeof Button>, "aria-label" | "title">) {
  // A native title, not a Radix tooltip: the tooltip would open under the browser's page in the desktop app.
  return (
    <Button variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" aria-label={label} title={label} {...props}>
      {children}
    </Button>
  );
}

/** The buttons that move a panel between beside the chat and a tab of its own, and that hide it (closing its tab, in a tab). */
export function PlacementButtons({ tab, name, hide = "Hide", onPlacement, onHide }: { tab: boolean; name: string; hide?: string; onPlacement?: (tab: boolean) => void; onHide: () => void }) {
  return tab ? (
    <>
      {onPlacement && (
        <PanelButton label="Move beside the chat" onClick={() => onPlacement(false)}>
          <PanelRight />
        </PanelButton>
      )}
      <PanelButton label={`Close the ${name} tab`} onClick={onHide}>
        <Minimize2 />
      </PanelButton>
    </>
  ) : (
    <>
      {onPlacement && (
        <PanelButton label="Open in a tab" onClick={() => onPlacement(true)}>
          <Maximize2 />
        </PanelButton>
      )}
      <PanelButton label={`${hide} ${name}`} onClick={onHide}>
        <PanelRightClose />
      </PanelButton>
    </>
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

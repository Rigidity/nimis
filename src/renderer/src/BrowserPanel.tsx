// A thread's embedded browser: a URL bar and the live page, next to the chat. The agent drives the
// same page with its browser tools, so the user watches it work and can take over.
//
// In the desktop app the page is a native view that Electron draws over the placeholder below, so
// the panel reports where the placeholder is (placeBrowser) and hides the page whenever something of
// the app's would be under it (a dialog, a menu, a drag). In the browser sandbox the panel shows the
// page in an iframe itself.

import { ArrowLeft, ArrowRight, Globe, Loader2, PanelRightClose, RotateCw, TriangleAlert, X } from "lucide-react";
import { type FormEvent, type PointerEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type BrowserState, normalizeUrl } from "@shared/types";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

/**
 * Whether the user opened (true) or hid (false) each thread's panel, kept while the app runs so
 * switching threads doesn't lose it. A thread with no choice shows its panel while it has a page, so
 * a page the agent opened in a thread you weren't looking at is there when you go to it.
 */
const panelChoice = new Map<string, boolean>();
const WIDTH_KEY = "nimis.browserPanelWidth";
const MIN_WIDTH = 320;

/** The thread's browser page as the backend reports it, and whether its panel is open. */
export function useBrowserPanel(threadId: string) {
  const [state, setState] = useState<BrowserState | null>(null);
  const [choice, setChoice] = useState(() => panelChoice.get(threadId));
  const setOpen = (value: boolean) => {
    panelChoice.set(threadId, value);
    setChoice(value);
  };

  useEffect(() => {
    let live = false;
    let loaded = false;
    let hadPage = false;
    const off = window.nimis.onEvent((e) => {
      if (e.type !== "browser-updated" || e.threadId !== threadId) return;
      live = true;
      // Hiding the panel lasts as long as the page: a new one (the agent's, say) shows itself. Until
      // the first answer arrives there's no telling whether a page is new, so a hide stands.
      if (e.state && loaded && !hadPage && panelChoice.get(threadId) === false) {
        panelChoice.delete(threadId);
        setChoice(undefined);
      }
      hadPage = e.state !== null;
      setState(e.state);
    });
    void window.nimis.getBrowser(threadId).then((s) => {
      loaded = true;
      // An event that arrived while this loaded is newer.
      if (live) return;
      hadPage = s !== null;
      setState(s);
    });
    return off;
  }, [threadId]);

  return { state, open: choice ?? state !== null, setOpen };
}

/** Elements of the app's own that float over the page: dialogs, menus, popovers, toasts (not tooltips). */
function overlaysCovering(rect: DOMRect): boolean {
  const floating = document.querySelectorAll<HTMLElement>("[role=dialog], [role=alertdialog], [data-radix-popper-content-wrapper], [data-sonner-toast]");
  for (const el of floating) {
    if (el.querySelector("[data-slot=tooltip-content]")) continue;
    const r = el.getBoundingClientRect();
    // A modal dialog's overlay covers the whole window anyway; any overlap counts.
    if (r.right > rect.left && r.left < rect.right && r.bottom > rect.top && r.top < rect.bottom) return true;
  }
  // Modal overlays (the dimmed backdrop) are siblings of the dialog content.
  return document.querySelector("[data-slot=alert-dialog-overlay], [data-slot=dialog-overlay]") !== null;
}

function ToolbarButton({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  // A native title, not a Radix tooltip: the tooltip would open under the page in the desktop app.
  return (
    <Button variant="ghost" size="icon-sm" className="size-7 text-muted-foreground" aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      {children}
    </Button>
  );
}

export function BrowserPanel({
  threadId,
  state,
  onHide,
  onError,
}: {
  threadId: string;
  state: BrowserState | null;
  onHide: () => void;
  onError: (err: unknown) => void;
}) {
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH_KEY)) || 560);
  const [dragging, setDragging] = useState(false);
  const [covered, setCovered] = useState(false);
  const [draft, setDraft] = useState(state?.url ?? "");
  const [editing, setEditing] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const placeholder = useRef<HTMLDivElement>(null);

  const url = state && state.url !== "about:blank" ? state.url : "";
  useEffect(() => {
    if (!editing) setDraft(url);
  }, [url, editing]);

  const navigate = (navigation: Parameters<typeof window.nimis.navigateBrowser>[1]) =>
    window.nimis.navigateBrowser(threadId, navigation).catch(onError);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const target = normalizeUrl(draft);
    if (!target) {
      onError(new Error(`"${draft.trim()}" isn't a URL.`));
      return;
    }
    setEditing(false);
    (document.activeElement as HTMLElement | null)?.blur();
    void navigate({ kind: "url", url: target });
  };

  // The native page can't sit under the app's dialogs and menus, so hide it while one overlaps it.
  useEffect(() => {
    if (state?.display !== "native") return;
    const check = () => {
      const r = placeholder.current?.getBoundingClientRect();
      setCovered(!!r && overlaysCovering(r));
    };
    check();
    // Radix portals its dialogs and menus straight into <body>, so its children are all that matter;
    // watching the whole tree would measure on every streamed token. A menu is placed a frame or two
    // after it's added, so check again once it has been.
    let frame = 0;
    const observer = new MutationObserver(() => {
      check();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => (frame = requestAnimationFrame(check)));
    });
    observer.observe(document.body, { childList: true });
    // Toasts render in place, in sonner's own list, and often say why something in the panel failed.
    const toasts = document.querySelector("section[aria-label^=Notifications]");
    if (toasts) observer.observe(toasts, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [state?.display]);

  // Tell the host where to draw the native page, following every resize; hide it when it can't show.
  // A blank page would cover the "No page open" notice.
  const showNative = state?.display === "native" && !state.error && url !== "" && !dragging && !covered;
  useLayoutEffect(() => {
    if (!showNative || !placeholder.current) return;
    const el = placeholder.current;
    let frame = 0;
    let last = "";
    const report = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const r = el.getBoundingClientRect();
        const rect = { x: r.left, y: r.top, width: r.width, height: r.height };
        const key = JSON.stringify(rect);
        if (key === last) return;
        last = key;
        void window.nimis.placeBrowser(threadId, rect);
      });
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    // The panel can move without changing size (the sidebar resizing, say).
    window.addEventListener("resize", report);
    const poll = setInterval(report, 500);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", report);
      clearInterval(poll);
      void window.nimis.placeBrowser(threadId, null);
    };
  }, [threadId, showNative]);

  const startDrag = (e: PointerEvent<HTMLDivElement>) => {
    const el = panel.current;
    if (!el) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
    const right = el.getBoundingClientRect().right;
    // The panel's max-width keeps the chat usable; the width kept is what it ends up at.
    const move = (ev: globalThis.PointerEvent) => setWidth(Math.round(Math.max(right - ev.clientX, MIN_WIDTH)));
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDragging(false);
      const settled = Math.round(el.getBoundingClientRect().width);
      setWidth(settled);
      localStorage.setItem(WIDTH_KEY, String(settled));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    // Capped by ThreadView (an @container) so the chat keeps 360px.
    <div ref={panel} className="relative flex max-w-[calc(100cqw-360px)] min-w-80 shrink-0 flex-col border-l bg-background" style={{ width }}>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the browser"
        className={cn("absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize hover:bg-ring/30", dragging && "bg-ring/40")}
        onPointerDown={startDrag}
      />
      <div className="flex items-center gap-0.5 border-b px-2 py-1.5">
        <ToolbarButton label="Back" onClick={() => void navigate({ kind: "back" })} disabled={!state?.canGoBack}>
          <ArrowLeft />
        </ToolbarButton>
        <ToolbarButton label="Forward" onClick={() => void navigate({ kind: "forward" })} disabled={!state?.canGoForward}>
          <ArrowRight />
        </ToolbarButton>
        <ToolbarButton label="Reload" onClick={() => void navigate({ kind: "reload" })} disabled={!state}>
          {state?.loading ? <Loader2 className="animate-spin" /> : <RotateCw />}
        </ToolbarButton>
        <form className="mx-1 min-w-0 flex-1" onSubmit={submit}>
          <Input
            className="h-7 rounded-full bg-muted/50 px-3 font-mono text-xs"
            aria-label="Address"
            placeholder="Enter a URL, like localhost:5173"
            spellCheck={false}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onFocus={(e) => {
              setEditing(true);
              e.target.select();
            }}
            onBlur={() => setEditing(false)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setDraft(url);
                e.currentTarget.blur();
              }
            }}
          />
        </form>
        {state && (
          <ToolbarButton label="Close page" onClick={() => void window.nimis.closeBrowser(threadId).catch(onError)}>
            <X />
          </ToolbarButton>
        )}
        <ToolbarButton label="Hide browser" onClick={onHide}>
          <PanelRightClose />
        </ToolbarButton>
      </div>
      <div ref={placeholder} className="relative min-h-0 flex-1 bg-muted/30">
        {state?.display === "frame" && !state.error && url && (
          // No allow-same-origin: the page mustn't reach the app it's embedded in (here, the same origin).
          <iframe
            key={url}
            title={state.title || url}
            src={url}
            sandbox="allow-scripts allow-forms allow-popups"
            className={cn("size-full border-0 bg-white", dragging && "pointer-events-none")}
          />
        )}
        {state?.error ? (
          <Notice icon={<TriangleAlert className="text-warning" />} title="The page didn't load">
            <span className="break-all">{state.error}</span>
            <Button size="sm" variant="outline" className="mt-2" onClick={() => void navigate({ kind: "reload" })}>
              Try again
            </Button>
          </Notice>
        ) : !state || !url ? (
          <Notice icon={<Globe />} title="No page open">
            Enter a URL above. Claude can use this browser too, and it opens here when it does.
          </Notice>
        ) : (
          state.display === "native" &&
          !showNative && (
            <Notice icon={<Globe />} title={state.title || url}>
              {dragging ? "Resizing…" : "Hidden while a dialog, menu or notification is over it."}
            </Notice>
          )
        )}
      </div>
    </div>
  );
}

function Notice({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) {
  return (
    <div className="absolute inset-0 m-auto flex max-w-80 flex-col items-center justify-center gap-1.5 p-6 text-center text-sm text-muted-foreground [&>svg]:mb-1 [&>svg]:size-6">
      {icon}
      <span className="font-medium text-foreground">{title}</span>
      {children}
    </div>
  );
}

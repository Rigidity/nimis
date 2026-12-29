// A thread's embedded browser: a URL bar and the live page, next to the chat. The agent drives the
// same page with its browser tools, so the user watches it work and can take over.
//
// In the desktop app the page is a native view that Electron draws over the placeholder below, so
// the panel reports where the placeholder is (placeBrowser) and hides the page whenever something of
// the app's would be under it (a dialog, a menu, a drag). In the browser sandbox the panel shows the
// page in an iframe itself.

import { ArrowLeft, ArrowRight, Globe, Loader2, Monitor, MoveHorizontal, RotateCw, Smartphone, Tablet, TriangleAlert, X } from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { type BrowserState, type BrowserViewport, DESKTOP_VIEWPORT_WIDTH, normalizeUrl, viewportLayout } from "@shared/types";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { PanelButton, PanelNotice, PlacementButtons, SidePanel } from "./SidePanel";
import { useLocked } from "./decisionOwner";
import { type Missing, useFirstLoad } from "./firstLoad";
import { viaHttp } from "./httpBridge";
import { machineOf } from "./pairedApi";
import { LoadFailure } from "./LoadFailure";
import { Lockable } from "./Lockable";

/**
 * Whether the user opened (true) or hid (false) each thread's panel, kept while the app runs so
 * switching threads doesn't lose it. A thread with no choice shows its panel while it has a page, so
 * a page the agent opened in a thread you weren't looking at is there when you go to it.
 */
const panelChoice = new Map<string, boolean>();
const WIDTH_KEY = "nimis.browserPanelWidth";
/** Where the panel's notices sit: over the page's spot, centred. */
const NOTICE = "absolute inset-0 m-auto max-w-80 p-6";

/** The thread's browser page as the backend reports it, and whether its panel is open. */
export function useBrowserPanel(threadId: string) {
  const [state, setState] = useState<BrowserState | null>(null);
  /** Whether the backend has said whether the thread has a page yet. */
  const [known, setKnown] = useState(false);
  const { missing, first } = useFirstLoad();
  const [choice, setChoice] = useState(() => panelChoice.get(threadId));
  const setOpen = (value: boolean) => {
    panelChoice.set(threadId, value);
    setChoice(value);
  };

  useEffect(() => {
    let live = false;
    let loaded = false;
    /** Whether it's known if there's a page, from a load or an event. */
    let had = false;
    let hadPage = false;
    let loads = 0;
    const load = () => {
      const mine = ++loads;
      live = false;
      void window.nimis.getBrowser(threadId).then((s) => {
        if (mine !== loads) return;
        loaded = true;
        had = true;
        // An event that arrived while this loaded is newer.
        if (live) return;
        hadPage = s !== null;
        setState(s);
        setKnown(true);
        first.clear();
      }, (err) => {
        // Once something is known, a later update brings what this missed.
        if (mine === loads && !had) first.failed(err);
      });
    };
    first.load = load;
    const off = window.nimis.onEvent((e) => {
      // Events may have been missed while a paired device was disconnected.
      if (e.type === "resync") return load();
      if (e.type !== "browser-updated" || e.threadId !== threadId) return;
      live = true;
      // Hiding the panel lasts as long as the page: a new one (the agent's, say) shows itself. Until
      // the first answer arrives there's no telling whether a page is new, so a hide stands.
      if (e.state && loaded && !hadPage && panelChoice.get(threadId) === false) {
        panelChoice.delete(threadId);
        setChoice(undefined);
      }
      hadPage = e.state !== null;
      had = true;
      setState(e.state);
      setKnown(true);
      first.clear();
    });
    load();
    return () => {
      loads++;
      off();
    };
  }, [threadId]);

  return { state, known, missing, open: choice ?? state !== null, setOpen };
}

/** The viewports the panel offers; the agent can set any width. */
const VIEWPORTS: { viewport: BrowserViewport; label: string; detail: string; icon: ReactNode }[] = [
  { viewport: "desktop", label: "Desktop", detail: `${DESKTOP_VIEWPORT_WIDTH} px or wider`, icon: <Monitor /> },
  { viewport: 768, label: "Tablet", detail: "768 px", icon: <Tablet /> },
  { viewport: 390, label: "Phone", detail: "390 px", icon: <Smartphone /> },
  { viewport: "fit", label: "Fit the panel", detail: "Full size", icon: <MoveHorizontal /> },
];

/** Picks how wide the page lays out; the panel scales it to fit. */
function ViewportMenu({ viewport, onChange }: { viewport: BrowserViewport; onChange: (viewport: BrowserViewport) => void }) {
  const preset = VIEWPORTS.find((v) => v.viewport === viewport);
  const label = `Page width: ${preset ? preset.label : `${viewport} px`}`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <PanelButton label={label}>{preset?.icon ?? <Smartphone />}</PanelButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Lay the page out at</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={String(viewport)} onValueChange={(v) => onChange(v === "desktop" || v === "fit" ? v : Number(v))}>
          {VIEWPORTS.map((v) => (
            <DropdownMenuRadioItem key={v.viewport} value={String(v.viewport)}>
              {v.label}
              <span className="ml-auto text-xs text-muted-foreground">{v.detail}</span>
            </DropdownMenuRadioItem>
          ))}
          {!preset && (
            <DropdownMenuRadioItem value={String(viewport)}>
              Custom
              <span className="ml-auto text-xs text-muted-foreground">{viewport} px</span>
            </DropdownMenuRadioItem>
          )}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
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

/**
 * The sandbox's page, laid out at its viewport's size and scaled to fit the panel, as the desktop
 * app's host does with the native page (see viewportLayout).
 */
function ScaledFrame({
  url,
  title,
  viewport,
  size,
  dragging,
}: {
  url: string;
  title: string;
  viewport: BrowserViewport;
  size: { width: number; height: number };
  dragging: boolean;
}) {
  const fit = viewportLayout(size.width, size.height, viewport);
  return (
    // No allow-same-origin: the page mustn't reach the app it's embedded in (here, the same origin).
    <iframe
      key={url}
      title={title}
      src={url}
      sandbox="allow-scripts allow-forms allow-popups"
      className={cn("absolute top-0 origin-top-left border-0 bg-white", dragging && "pointer-events-none")}
      style={{ left: fit.x, width: fit.width / fit.zoom, height: fit.height / fit.zoom, transform: `scale(${fit.zoom})` }}
    />
  );
}

export function BrowserPanel({
  threadId,
  state,
  missing,
  tab,
  onPlacement,
  onHide,
  onError,
}: {
  threadId: string;
  state: BrowserState | null;
  /** Why it isn't known whether the thread has a page. */
  missing: Missing | null;
  /** Whether it fills a tab of its own rather than sitting beside the chat. */
  tab: boolean;
  /** Moves it beside the chat or into a tab; absent where it can only be a tab (a phone). */
  onPlacement?: (tab: boolean) => void;
  onHide: () => void;
  onError: (err: unknown) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const [covered, setCovered] = useState(false);
  const [draft, setDraft] = useState(state?.url ?? "");
  const [editing, setEditing] = useState(false);
  const placeholder = useRef<HTMLDivElement>(null);
  /** The placeholder's size, for scaling the sandbox's iframe to the page's viewport. */
  const [frameSize, setFrameSize] = useState<{ width: number; height: number } | null>(null);
  const framed = state?.display === "frame";
  useLayoutEffect(() => {
    const el = placeholder.current;
    if (!framed || !el) return;
    const measure = () => setFrameSize({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [framed]);

  const url = state && state.url !== "about:blank" ? state.url : "";
  useEffect(() => {
    if (!editing) setDraft(url);
  }, [url, editing]);

  const held = useLocked();
  const navigate = (navigation: Parameters<typeof window.nimis.navigateBrowser>[1]) =>
    window.nimis.navigateBrowser(threadId, navigation).catch(onError);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    // What was typed stays for when it can be opened.
    if (held) return;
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
  // A page drawn natively is drawn in the desktop app's window; a paired device (over HTTP) can't show it.
  // Nor can this one show a linked computer's page, whose localhost is its own.
  const machine = machineOf(threadId);
  const elsewhere = !!state && (machine !== null || (state.display === "native" && viaHttp()));
  const showNative = state?.display === "native" && !elsewhere && !state.error && url !== "" && !dragging && !covered;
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

  return (
    <SidePanel widthKey={WIDTH_KEY} label="Resize the browser" onDragging={setDragging} tab={tab}>
      <div className="flex items-center gap-0.5 border-b px-2 py-1.5">
        <PanelButton label="Back" onClick={() => void navigate({ kind: "back" })} disabled={held || !state?.canGoBack}>
          <ArrowLeft />
        </PanelButton>
        <PanelButton label="Forward" onClick={() => void navigate({ kind: "forward" })} disabled={held || !state?.canGoForward}>
          <ArrowRight />
        </PanelButton>
        <PanelButton label="Reload" onClick={() => void navigate({ kind: "reload" })} disabled={held || !state}>
          {state?.loading ? <Loader2 className="animate-spin" /> : <RotateCw />}
        </PanelButton>
        <form className="mx-1 min-w-0 flex-1" onSubmit={submit}>
          <Input
            className="h-7 rounded-full bg-muted/50 px-3 font-mono text-xs placeholder-shown:text-ellipsis"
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
        <Lockable locked={held}>
        {state && <ViewportMenu viewport={state.viewport} onChange={(v) => void window.nimis.setBrowserViewport(threadId, v).catch(onError)} />}
        {state && (
          <PanelButton label="Close page" onClick={() => void window.nimis.closeBrowser(threadId).catch(onError)}>
            <X />
          </PanelButton>
        )}
        </Lockable>
        <PlacementButtons tab={tab} name="browser" onPlacement={onPlacement} onHide={onHide} />
      </div>
      <div ref={placeholder} className="relative min-h-0 flex-1 bg-muted/30">
        {state?.display === "frame" && !elsewhere && !state.error && url && frameSize && (
          <ScaledFrame url={url} title={state.title || url} viewport={state.viewport} size={frameSize} dragging={dragging} />
        )}
        {state?.error ? (
          <PanelNotice className={NOTICE} icon={<TriangleAlert className="text-warning" />} title="The page didn't load">
            <span className="break-all">{state.error}</span>
            <Button size="sm" variant="outline" className="mt-2" disabled={held} onClick={() => void navigate({ kind: "reload" })}>
              Try again
            </Button>
          </PanelNotice>
        ) : missing ? (
          <PanelNotice className={NOTICE} icon={<TriangleAlert className="text-warning" />} title="Couldn't load this thread's page">
            <LoadFailure text={missing.reason} retry={missing.retry} />
          </PanelNotice>
        ) : !state || !url ? (
          <PanelNotice className={NOTICE} icon={<Globe />} title="No page open">
            {machine ? `Enter a URL above to open it on ${machine}’s screen, where pages opened by the agent show too. You can see the address, change it and close the page from here.`
              : "When browsing is enabled, enter a URL above. Pages opened by the agent also appear here."}
          </PanelNotice>
        ) : (
          (elsewhere || state.display === "native") &&
          !showNative && (
            <PanelNotice className={NOTICE} icon={<Globe />} title={state.title || url}>
              {elsewhere ? `This page shows on ${machine ?? "the computer running Nimis"}.` : dragging ? "Resizing…" : "Hidden while a dialog, menu or notification is over it."}
            </PanelNotice>
          )
        )}
      </div>
    </SidePanel>
  );
}

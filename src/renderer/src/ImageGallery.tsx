import { ArrowLeft, ChevronLeft, ChevronRight, Globe, ImageOff, Images, MessageSquare, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CardItem } from "./cardAnswer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { type Capture, captureLabel, capturePosition, galleryIndex, PAGE, pageStart, provenance, selectedSource, type Source } from "./gallery";
import { type LocalImage, watchLocalImage, watchSavedImage } from "./localImages";
import { LoadFailure } from "./LoadFailure";
import { timeOfDay, timeOnDay } from "./time";
import type { Timeline } from "./timelineItems";
import { sizeChatImage } from "./ToolImages";
import { useNearby } from "./useNearby";

function Preview({ capture, threadId, large = false }: { capture: Capture; threadId: string; large?: boolean }) {
  const { image, title } = capture;
  const [loaded, setLoaded] = useState<LocalImage>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState<number>();
  const img = useRef<HTMLImageElement>(null);
  const pan = useRef<HTMLDivElement>(null);
  const revision = capture.sources.at(-1)?.key;
  const local = image.kind === "local" ? image.path : undefined;
  const file = image.kind === "file" ? image.name : undefined;
  useEffect(() => {
    if (file) return watchSavedImage(threadId, file, setLoaded);
    // Always check a mutable path afresh when opening it, even if chat still shows an old copy.
    if (local) return watchLocalImage(threadId, local, setLoaded, large ? "viewer" : "gallery:" + revision);
  }, [threadId, local, file, large, attempt, revision]);
  if (image.kind === "remote" && !attempt) {
    const host = new URL(image.url).host;
    return large
      ? <Button variant="outline" className="h-auto max-h-full max-w-full overflow-y-auto py-2 whitespace-normal" onClick={() => setAttempt(1)}><Globe /><span className="wrap-anywhere">Load from {host}</span></Button>
      : <span className="flex min-w-0 items-center gap-2 text-xs"><Globe className="size-4 shrink-0" /><span className="truncate">{host}</span></span>;
  }
  const url = "url" in image ? image.url : loaded?.url;
  if (failed || loaded?.problem) return (
    <span className="flex flex-col items-center gap-2 text-center text-xs">
      <ImageOff className="size-5" />
      {large ? loaded?.problem ?? "The image couldn't be displayed." : "Unavailable"}
      {large && <Button variant="outline" size="sm" onClick={() => {
        setLoaded(undefined);
        setFailed(false);
        setAttempt(n => n + 1);
      }}>Try again</Button>}
    </span>
  );
  if (!url) return <span className="animate-pulse text-xs">Loading…</span>;
  const picture = <img key={attempt} ref={img} src={url} alt={title} referrerPolicy="no-referrer" decoding="async" onError={() => setFailed(true)}
    onLoad={e => sizeChatImage(e.currentTarget, large ? 512 : 192)} style={{ width: zoom }}
    className={zoom ? "max-w-none" : "max-h-full max-w-full object-contain"} />;
  if (!large) return picture;
  const toggle = () => {
    const el = img.current;
    if (el) setZoom(zoom ? undefined : Math.max(el.naturalWidth, el.clientWidth * 2));
    if (!zoom) requestAnimationFrame(() => pan.current?.focus({ preventScroll: true }));
  };
  const label = zoom ? "Fit image" : "Zoom in";
  return <div className="relative size-full">
    <div ref={pan} tabIndex={zoom ? 0 : -1} className="flex size-full overflow-auto overscroll-contain"
      onKeyDown={e => { if (zoom && e.key.startsWith("Arrow")) e.stopPropagation(); }}>
      <button type="button" tabIndex={-1} aria-label={label + " · " + title} onClick={toggle}
        className={zoom ? "m-auto shrink-0 cursor-zoom-out" : "m-auto flex size-full cursor-zoom-in items-center justify-center"}>
        {picture}
      </button>
    </div>
    <Button size="icon-lg" variant="outline" className="absolute right-1 bottom-1" onClick={toggle} title={label} aria-label={label}>
      {zoom ? <ZoomOut /> : <ZoomIn />}
    </Button>
  </div>;
}

function Tile({ capture, threadId, open }: { capture: Capture; threadId: string; open: () => void }) {
  const { ref, near } = useNearby<HTMLButtonElement>();
  const { sources } = capture;
  const title = captureLabel(capture);
  return (
    <button ref={ref} type="button" className="group min-w-0 rounded-lg text-left outline-offset-4" onClick={open} data-capture={capture.id} title={title}
      aria-label={`${title}, ${provenance(capture)}${sources.length > 1 ? ", " + sources.length + " sources" : ""}`}>
      <span className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-lg border bg-muted/50 p-1 text-muted-foreground group-hover:border-ring">
        {near && <Preview key={sources.at(-1)?.key} capture={capture} threadId={threadId} />}
      </span>
      <span className="mt-1.5 block truncate text-sm font-medium">{title}</span>
      <span className="flex items-center justify-between gap-1 text-xs text-muted-foreground">
        {provenance(capture)}
        {sources.length > 1 && <span className="rounded bg-muted px-1.5" aria-label={`${sources.length} sources`}>×{sources.length}</span>}
      </span>
    </button>
  );
}

function sourceName(source: Source) {
  return source.label + (source.at ? " · " + timeOfDay(source.at) : "");
}

function Sources({ capture, initial, jump }: { capture: Capture; initial?: string; jump: (source: Source) => void }) {
  const [chosen, choose] = useState(initial);
  const { sources } = capture;
  const source = selectedSource(capture, chosen);
  return <div className="flex items-center justify-between gap-2 border-t p-3 text-xs">
    {sources.length === 1 ? <span className="truncate text-muted-foreground">{sourceName(source)}</span> :
      <select aria-label="Source in chat" className="min-w-0 truncate rounded-md border bg-background p-2" value={source.occurrence} onChange={e => choose(e.target.value)}>
        {sources.map((s, i) => <option key={s.occurrence} value={s.occurrence}>{i + 1} of {sources.length} · {sourceName(s)}</option>)}
      </select>}
    <Button variant="secondary" onClick={() => jump(source)}><MessageSquare />Show in chat</Button>
  </div>;
}

/** Mounted only while open, on the running computer and its phone. */
export function ImageGallery({ threadId, timeline, running, shown, problem, retry, close, jump }: {
  threadId: string; timeline: Timeline; shown?: ReadonlyMap<string, CardItem>; running: boolean; problem?: string; retry?: () => void;
  close: () => void; jump: (source: Source) => void;
}) {
  const index = useMemo(galleryIndex, [threadId]);
  const runs = useMemo(() => index(timeline, threadId, running, shown), [index, timeline, threadId, running, shown]);
  const all = useMemo(() => runs.flatMap(run => run.images), [runs]);
  const [selected, select] = useState<string>();
  const [offset, setStart] = useState(0);
  const start = pageStart(offset, all.length);
  const position = capturePosition(all, selected);
  const current = all[position];
  const heading = current && (runs.find(run => run.images.includes(current))?.prompt || "Continued work");
  const grid = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const step = (delta: number) => {
    if (all[position + delta]) select(all[position + delta].id);
  };
  function showGrid() {
    setStart(pageStart(position, all.length));
    select(undefined);
    requestAnimationFrame(() => grid.current?.querySelector<HTMLButtonElement>(`[data-capture="${current.id}"]`)?.focus());
  }
  const groups = useMemo(() => {
    const page = new Set(all.slice(start, start + PAGE));
    return runs.map(run => ({ ...run, images: run.images.filter(c => page.has(c)) })).filter(run => run.images.length);
  }, [runs, all, start]);
  return (
    <Dialog open onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="flex h-[92dvh] max-w-[96vw] flex-col gap-0 overflow-hidden p-0 max-sm:h-dvh max-sm:max-w-full max-sm:rounded-none sm:max-w-[min(96vw,72rem)]
        pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)]
        [&>[data-slot=dialog-close]]:top-[calc(1rem+env(safe-area-inset-top))] [&>[data-slot=dialog-close]]:right-[calc(1rem+env(safe-area-inset-right))]"
        onEscapeKeyDown={e => { if (current) { e.preventDefault(); showGrid(); } }}
        onKeyDown={e => {
          if (!current || e.target instanceof HTMLSelectElement || e.altKey || e.ctrlKey || e.metaKey) return;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            step(e.key === "ArrowLeft" ? -1 : 1);
          }
        }}>
        <div className="flex min-h-14 shrink-0 items-center gap-3 border-b px-4 pr-12">
          {current ? <Button variant="ghost" size="sm" ref={back} onClick={showGrid}><ArrowLeft />Images</Button> : <Images className="size-5" />}
          <DialogTitle className="min-w-0 text-base" aria-live="polite">
            <span className="block truncate">{current ? captureLabel(current) : "Thread images"}</span>
            {heading && <span className="block truncate text-xs font-normal text-muted-foreground" title={heading}>{heading}</span>}
          </DialogTitle>
          {!current && <span className="text-sm text-muted-foreground">{all.length}</span>}
        </div>
        {current && <>
          <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/40 p-2 text-muted-foreground">
            <Preview key={selected} capture={current} threadId={threadId} large />
          </div>
          <div className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
            <span className="min-w-0 text-muted-foreground">{provenance(current)}{current.image.kind === "local" && " · May have changed"}</span>
            <div className="flex shrink-0 items-center gap-2">
              <Button size="icon-lg" variant="outline" aria-label="Previous image" disabled={!position} onClick={() => step(-1)}><ChevronLeft /></Button>
              <span aria-live="polite" className="tabular-nums">{position + 1} / {all.length}</span>
              <Button size="icon-lg" variant="outline" aria-label="Next image" disabled={position === all.length - 1} onClick={() => step(1)}><ChevronRight /></Button>
            </div>
          </div>
          <Sources key={selected} initial={selected} capture={current} jump={jump} />
        </>}
        <div ref={grid} hidden={!!current} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-6">
          {problem && <LoadFailure text={problem} retry={retry} />}
          {!all.length && !problem && <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
            <Images className="size-8 text-muted-foreground" />
            <p className="font-medium">No images yet</p>
            <p className="text-sm text-muted-foreground">Attachments, images in replies and tool captures will appear here.</p>
          </div>}
          {groups.map(run => <section key={run.key} className="border-b py-5 last:border-0">
              <div className="mb-3 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h3 className="line-clamp-2 min-w-0 flex-auto text-sm font-semibold wrap-anywhere" title={run.prompt}>{run.prompt || "Continued work"}</h3>
                <span className="text-xs text-muted-foreground">{run.live && <span className="mr-2 font-medium text-info">Live</span>}{run.at && timeOnDay(run.at)}</span>
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
                {run.images.map(c => <Tile key={c.id} capture={c} threadId={threadId} open={() => {
                  select(c.id);
                  requestAnimationFrame(() => back.current?.focus());
                }} />)}
              </div>
            </section>)}
        </div>
        {!current && all.length > PAGE && <div className="flex items-center justify-between border-t p-2 text-xs">
          <Button variant="ghost" disabled={!start} onClick={() => { setStart(start - PAGE); grid.current?.scrollTo(0, 0); }}><ChevronLeft />Previous</Button>
          {start + 1}–{Math.min(start + PAGE, all.length)} of {all.length}
          <Button variant="ghost" disabled={start + PAGE >= all.length} onClick={() => { setStart(start + PAGE); grid.current?.scrollTo(0, 0); }}>Next<ChevronRight /></Button>
        </div>}
      </DialogContent>
    </Dialog>
  );
}

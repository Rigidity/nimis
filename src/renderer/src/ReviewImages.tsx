import { ZoomIn } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import type { ReviewFile } from "@shared/types";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { sizeChatImage } from "./ToolImages";

const checkerboard = {
  backgroundImage: "conic-gradient(color-mix(in srgb, var(--foreground) 15%, transparent) 25%, transparent 0 50%, color-mix(in srgb, var(--foreground) 15%, transparent) 0 75%, transparent 0)",
  backgroundSize: "16px 16px",
};

// Unlike chat thumbnails, an inline comparison may already fill a phone's
// width. Keep the dialog controls in view while inspecting the image at 2×.
function ImageDetail({ url, alt }: { url: string; alt: string }) {
  const [zoom, setZoom] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = viewport.current;
    if (box) box.scrollTo((box.scrollWidth - box.clientWidth) / 2, (box.scrollHeight - box.clientHeight) / 2);
  }, [zoom]);
  return (
    <DialogContent className="h-[90dvh] w-[96vw] max-w-6xl grid-cols-1 grid-rows-[auto_1fr] gap-2 p-2 sm:max-w-6xl">
      <div className="flex items-center gap-2 pr-10 pl-2">
        <DialogTitle className="flex-1 truncate text-sm">{alt}</DialogTitle>
        <button type="button" className="rounded-md bg-muted px-3 py-2 text-sm hover:bg-accent" onClick={() => setZoom(!zoom)}>
          {zoom ? "Fit" : "Zoom 2×"}
        </button>
      </div>
      <div ref={viewport} className="min-h-0 overflow-auto overscroll-contain rounded" style={checkerboard}>
        <img
          alt={alt}
          src={url}
          onLoad={e => sizeChatImage(e.currentTarget, 512)}
          className={zoom ? "h-[200%] w-[200%] max-w-none object-contain" : "size-full object-contain"}
        />
      </div>
    </DialogContent>
  );
}

function ImageSide({ value, label, path }: { value: string; label: string; path: string }) {
  const [open, enlarge] = useState(false);
  const [dimensions, setDimensions] = useState("");
  const [failed, fail] = useState(false);
  const alt = `${label} · ${path}`;
  const image = /^data:image\/(png|jpeg|gif|webp);base64,/.test(value);
  return (
    <figure className="flex min-w-0 flex-col gap-1.5">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums text-muted-foreground">{dimensions}</span>
      </figcaption>
      {image && !failed ? (
        <Dialog onOpenChange={enlarge}>
          <DialogTrigger asChild>
            <button
              type="button"
              className="relative flex min-h-24 flex-1 cursor-zoom-in items-center justify-center rounded-md border p-2 hover:border-ring"
              style={checkerboard}
              aria-label={`Enlarge ${alt}`}
            >
              <img
                loading="lazy"
                alt={alt}
                src={value}
                className="max-h-[38vh] min-w-0 max-w-full object-contain"
                onLoad={({ currentTarget: img }) => {
                  sizeChatImage(img, 144);
                  setDimensions(`${img.naturalWidth} × ${img.naturalHeight}`);
                }}
                onError={() => fail(true)}
              />
              <ZoomIn aria-hidden className="absolute right-1.5 bottom-1.5 size-5 rounded bg-background/90 p-0.5" />
            </button>
          </DialogTrigger>
          {open && <ImageDetail url={value} alt={alt} />}
        </Dialog>
      ) : (
        <p className="rounded-md bg-muted p-3 text-muted-foreground">{failed ? "Couldn’t decode image." : value}</p>
      )}
    </figure>
  );
}

export function ReviewImages({ before, after, path, oldPath }: Pick<ReviewFile, "before" | "after"> & { path: string; oldPath: string | null }) {
  const same = before === after && before.startsWith("data:");
  return (
    <div data-hunk className="grid scroll-mt-10 grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3 p-3">
      {before && !same && <ImageSide key={"before:" + before} value={before} label="Before" path={oldPath ?? path} />}
      {after && <ImageSide key={"after:" + after} value={after} label={same ? "Before and after · Unchanged" : "After"} path={path} />}
    </div>
  );
}
